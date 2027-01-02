// zcode-expert extension main module.
// Runs in the ZCode extension host (Node). Registers:
//   - command "expert-select": opens the experts panel (triggered by the composer.status chip)
//   - view "experts": the panel UI + its local tools (fs access happens here, not in the sandboxed page)
//   - composer.status slot updates: shows the active expert for every visible session
import {
  listExperts,
  findExpertExact,
  resolveExpert,
  followProject,
  setSessionExpert,
  setSessionExperts,
  clearSessionExpert,
  deleteExpert,
  getSettings,
  listLibrarySkills,
  listMcpServers,
  addSkillRoot,
  removeSkillRoot,
  syncSkillRootToZcodeConfig,
  expandHome,
  defaultDataDir,
  listSessionAssignments,
} from "../scripts/expert-store.mjs";
import {
  readSessionTitles,
  listRecentSessions,
  projectNameFromPath,
  listProjects,
  sessionProjectPath,
} from "../scripts/expert-sessions.mjs";
import { listCustomSkillNames, listCustomMcpSources } from "../scripts/expert-sources.mjs";
import { createPolicy, listKnownTools } from "../scripts/expert-policy.mjs";
import { bindingValue, commitEdit } from "../scripts/expert-editor.mjs";
import { rememberChoice, preferences, forgetChoice, listDrafts } from "../scripts/expert-preferences.mjs";
import { purgeMemories } from "../scripts/expert-features.mjs";
import { panelTools } from "../scripts/expert-panel.mjs";
import { loadedIds } from "../scripts/expert-team.mjs";

const SLOT_ID = "expert-status";

export function activate(ctx) {
  const pluginRoot = ctx.extension?.path || process.cwd();
  const dataRoot = ctx.extension?.dataPath || defaultDataDir();
  // ctx.slots.update 的 id 是本地 slot id（宿主内部会拼成 <pluginId>/<id> 匹配声明）。
  // ctx.views.open 的 id 同理是本地 view id。
  const log = ctx.log || { info() {}, warn() {}, error() {} };
  const disposers = [];

  // ---------- composer.status chip ----------

  function resolve(sessionId, projectPath) {
    return resolveExpert(pluginRoot, dataRoot, sessionId, { projectPath, projectPathLookup: sessionProjectPath });
  }

  function chipTextFor(sessionId, projectPath) {
    const { expert, experts, mode, explicit, missingIds } = resolve(sessionId, projectPath);
    if (mode === "team") {
      const names = experts.map(e => e.name).join("、");
      return {
        text: missingIds?.length ? "专家组：成员缺失" : `专家组：${experts.length} 位`,
        tooltip: truncate(`${explicit ? "手动绑定" : "跟随项目"} · 按需加载 · ${names}（点击管理）`, 200),
      };
    }
    const name = expert?.name || (mode === "off" ? "已关闭" : mode === "manual" ? "指定专家不可用" : "未选择");
    const source = mode === "auto" ? "跟随项目" : mode === "manual" ? "指定专家" : "关闭专家";
    return { text: truncate(`专家：${name}`, 40), tooltip: truncate(`${source} · ${name}（点击切换）`, 200) };
  }

  function truncate(value, max) {
    const s = String(value ?? "");
    return s.length > max ? `${s.slice(0, max - 1)}…` : s;
  }

  async function refreshChip(sessionId, workspace) {
    const workspacePath =
      typeof workspace === "string"
        ? workspace
        : workspace?.workspacePath || workspace?.projectPath || "";
    const patch = chipTextFor(sessionId, workspacePath);
    const scope = sessionId
      ? { sessionId }
      : workspace
        ? { workspace }
        : "app";
    try {
      await ctx.slots.update(SLOT_ID, patch, scope);
    } catch (error) {
      log.warn(`expert chip update failed: ${error?.message || error}`);
    }
  }

  async function refreshAllVisible() {
    let sessions = [];
    try {
      sessions = (await ctx.workbench.visibleSessions()) || [];
    } catch {
      return;
    }
    for (const session of sessions) {
      if (!session?.sessionId) continue;
      await refreshChip(session.sessionId, session.workspace);
    }
  }

  const onWorkbenchChange =
    typeof ctx.workbench.onDidChange === "function"
      ? ctx.workbench.onDidChange((payload) => {
          const sessions = payload?.sessions || [];
          for (const session of sessions) {
            if (!session?.sessionId) continue;
            refreshChip(session.sessionId, session.workspace).catch(() => {});
          }
        })
      : null;
  if (onWorkbenchChange && typeof onWorkbenchChange.dispose === "function") {
    disposers.push(onWorkbenchChange);
  }

  // ---------- commands ----------

  ctx.commands.register("expert-task", ({ scope, args }) => {
    if (scope?.kind !== "session" || !scope.sessionId) return [];
    const { experts, mode, missingIds } = resolve(scope.sessionId, scope.workspace?.workspacePath);
    if (missingIds?.length) return [];
    const query = String(args?.query || "").trim().toLowerCase();
    return experts.flatMap(expert => expert.tasks.map(task => ({ expert, task })))
      .filter(({ expert, task }) => `${expert.name} ${task.name} ${task.id} ${task.description}`.toLowerCase().includes(query))
      .slice(0, 50).map(({ expert, task }) => {
        const params = Object.fromEntries(task.parameters.map(p => [p.name, ""]));
        const ref = JSON.stringify({ $expert: expert.id, $revision: expert.updatedAt, ...params });
        return {
          id: mode === "team" ? `${expert.id}:${task.id}` : task.id,
          label: mode === "team" ? `${expert.name} · ${task.name}` : task.name,
          description: truncate(`${expert.name} · ${task.description || "提交前请补齐参数"}`, 500),
          insertText: `/expert-run ${task.id} ${ref}`,
        };
      }).filter(item => item.insertText.length <= 4000);
  });

  ctx.commands.register("expert-select", async ({ scope }) => {
    let target;
    if (scope?.kind === "session" && scope.sessionId) target = { sessionId: scope.sessionId };
    else if (scope?.workspace) target = { workspace: scope.workspace };
    else if (scope?.kind === "workspace" && scope.workspace) target = { workspace: scope.workspace };
    try {
      await ctx.views.open("expert-picker", target);
      return { opened: true };
    } catch (error) {
      log.warn(`expert view open failed: ${error?.message || error}`);
      return { opened: false, error: String(error?.message || error) };
    }
  });

  // ---------- view "experts" ----------

  async function visibleSessionsSafe() {
    const sessions = await ctx.workbench.visibleSessions().then(
      (list) => (list || []).filter((s) => s && s.sessionId),
      () => [],
    );
    const titles = readSessionTitles(sessions.map((s) => s.sessionId));
    return sessions.map((s) => {
      const meta = titles[s.sessionId] || {};
      const workspacePath = s.workspace?.workspacePath || "";
      const projectPath = meta.projectPath || workspacePath || meta.directory || "";
      return {
        sessionId: s.sessionId,
        title: meta.title || "",
        isDraft: !!s.isDraft,
        focused: !!s.focused,
        workspacePath,
        workspaceIdentity: s.workspace?.workspaceIdentity || "",
        directory: meta.directory || "",
        projectPath,
        projectName: meta.projectName || projectNameFromPath(projectPath),
        updatedAt: meta.timeUpdated || 0,
      };
    });
  }

  function allSessionsWithTitles(visible, focusedSessionId) {
    const merged = new Map();
    for (const session of visible) merged.set(session.sessionId, session);
    for (const session of listRecentSessions(120)) {
      if (merged.has(session.sessionId)) continue;
      const projectPath = session.projectPath || session.workspacePath || session.directory || "";
      merged.set(session.sessionId, {
        ...session,
        projectPath,
        projectName: session.projectName || projectNameFromPath(projectPath),
      });
    }
    // 专属会话或已绑定会话即使不在最近列表中，也要能出现在选择器里
    const bindings = listSessionAssignments(dataRoot);
    const assignedIds = [...new Set(Object.values(bindings).flat().filter(id => !merged.has(id)))];
    if (assignedIds.length) {
      const assignedMeta = readSessionTitles(assignedIds);
      for (const id of assignedIds) {
        const meta = assignedMeta[id] || {};
        const projectPath = meta.projectPath || meta.directory || "";
        merged.set(id, {
          sessionId: id,
          title: meta.title || "",
          isDraft: false,
          focused: id === focusedSessionId,
          workspacePath: meta.directory || "",
          workspaceIdentity: "",
          directory: meta.directory || "",
          projectPath,
          projectName: meta.projectName || projectNameFromPath(projectPath),
          updatedAt: meta.timeUpdated || 0,
          onlyAssigned: true,
        });
      }
    }
    return [...merged.values()].sort((a, b) => {
      if (a.focused !== b.focused) return a.focused ? -1 : 1;
      if (!!a.isDraft !== !!b.isDraft) return a.isDraft ? -1 : 1;
      if ((b.updatedAt || 0) !== (a.updatedAt || 0)) return (b.updatedAt || 0) - (a.updatedAt || 0);
      return String(a.title || a.sessionId).localeCompare(String(b.title || b.sessionId), "zh-CN");
    });
  }

  async function target(sessionId) {
    if (!sessionId) throw new Error("请先选择会话");
    const visible = await visibleSessionsSafe();
    const item = visible.find(s => s.sessionId === sessionId);
    return { ...resolve(sessionId, item?.workspacePath || item?.projectPath), focused: !!item?.focused };
  }

  function snapshot(sessionId, sessions, quick) {
    const experts = listExperts(pluginRoot, dataRoot);
    const bindings = quick ? Object.create(null) : listSessionAssignments(dataRoot);
    const sessionList = sessions || [];
    const titleById = {};
    const projectById = {};
    for (const s of sessionList) {
      titleById[s.sessionId] = s.title || "";
      projectById[s.sessionId] = s.projectName || "";
    }
    const selectedSession = sessionList.find((s) => s.sessionId === sessionId);
    const cwd =
      selectedSession?.workspacePath ||
      selectedSession?.projectPath ||
      sessionProjectPath(sessionId) ||
      "";
    for (const expert of experts) {
      const ids = bindings[expert.id] || [];
      expert.boundSessionIds = ids;
      expert.boundSessions = ids.map((id) => ({
        sessionId: id,
        title: titleById[id] || "",
        projectName: projectById[id] || "",
      }));
    }
    // 当前会话生效专家：优先使用会话覆盖，否则继承项目专家
    const state = resolve(sessionId, cwd);
    const { expert: activeExpert, mode, explicit, projectDefaultExpertIds } = state;
    const loaded = loadedIds(dataRoot, sessionId, state);
    const owner = activeExpert || state.experts.find(e => e.id === loaded[0]);
    const bindingValues = Object.fromEntries(sessionList.map(s => [s.sessionId, bindingValue(dataRoot, s.sessionId)]));
    if (sessionId && !Object.hasOwn(bindingValues, sessionId)) bindingValues[sessionId] = bindingValue(dataRoot, sessionId);
    const sources = quick ? [] : listCustomMcpSources(cwd);
    const knownTools = quick ? [] : listKnownTools(dataRoot, cwd);
    const settings = getSettings(dataRoot);
    return {
      experts,
      activeExpert,
      activeExplicit: explicit,
      mode,
      projectPath: cwd,
      knownTools,
      sources,
      drafts: quick ? [] : listDrafts(dataRoot),
      ...preferences(dataRoot),
      activePolicy: owner ? createPolicy(owner, dataRoot, cwd).describe() : "",
      bindingValues,
      teamIds: state.teamIds,
      missingIds: state.missingIds,
      loadedIds: loaded,
      projectDefaultExpertIds,
      activeSessionId: sessionId || null,
      skillRoots: settings.skillRoots,
      librarySkills: quick ? [] : listLibrarySkills(dataRoot),
      mcpServers: quick ? [] : listMcpServers(),
      customSkills: quick ? [] : listCustomSkillNames(dataRoot, cwd),
      customMcpServers: sources.map(s => s.name),
      sessionBindings: bindings,
      projects: quick ? [] : listProjects(),
    };
  }

  async function ensureTarget(sessionId, view) {
    if (!sessionId) throw new Error("请先选择会话");
    if (view?.viewId === "expert-picker" && !(await target(sessionId)).focused) {
      throw new Error("焦点已切换，请刷新后重试");
    }
  }

  const panel = {
    entry: "ui/experts.html",
    tools: {
      ...panelTools({ ctx, pluginRoot, dataRoot, target }),
      "get-state": {
        description: "获取专家列表、当前会话激活的专家、Skill 库与 MCP 列表",
        inputSchema: {
          type: "object",
          properties: {
            sessionId: { type: "string", description: "可选，指定会话；默认用 focused 会话" },
          },
        },
        run: async (args, { view } = {}) => {
          const visible = await visibleSessionsSafe();
          const focused = visible.find((s) => s.focused) || null;
          const quick = view?.viewId === "expert-picker";
          const sessions = quick ? visible.filter(s => s.focused) : allSessionsWithTitles(visible, focused?.sessionId || null);
          const sessionId = quick ? focused?.sessionId || null : args?.sessionId || focused?.sessionId || null;
          if (focused) await refreshChip(focused.sessionId, focused.workspacePath || focused.projectPath);
          return {
            ...snapshot(sessionId, sessions, quick),
            quick,
            sessions,
            focusedSessionId: focused?.sessionId || null,
          };
        },
      },
      "set-session-experts": {
        description: "应用会话专家选择；一位为单选，多位按需加载",
        inputSchema: {
          type: "object",
          properties: {
            sessionId: { type: "string" },
            expertIds: { type: "array", items: { type: "string" }, minItems: 1 },
            previous: { type: "string" },
          },
          required: ["sessionId", "expertIds", "previous"],
        },
        run: async ({ sessionId, expertIds, previous }, { view } = {}) => {
          await ensureTarget(sessionId, view);
          if (JSON.stringify(bindingValue(dataRoot, sessionId)) !== previous) {
            throw new Error("会话绑定已变化，请刷新后重新选择");
          }
          const members = setSessionExperts(pluginRoot, dataRoot, sessionId, expertIds);
          await refreshAllVisible();
          try { rememberChoice(dataRoot, members.map(e => e.id)); }
          catch { log.warn("会话绑定已保存，但最近使用记录未更新"); }
          return { ok: true, activeExpert: members.length === 1 ? members[0] : null };
        },
      },
      "use-expert": {
        description: "为指定会话切换到单专家模式",
        inputSchema: {
          type: "object",
          properties: {
            sessionId: { type: "string" },
            expertId: { type: "string" },
          },
          required: ["sessionId", "expertId"],
        },
        run: async (args, { view } = {}) => {
          const { sessionId, expertId } = args || {};
          await ensureTarget(sessionId, view);
          const expert = setSessionExpert(pluginRoot, dataRoot, sessionId, expertId);
          await refreshAllVisible();
          rememberChoice(dataRoot, expert.id);
          return { ok: true, activeExpert: expert };
        },
      },
      "clear-expert": {
        description: "关闭指定会话当前的专家",
        inputSchema: {
          type: "object",
          properties: { sessionId: { type: "string" } },
          required: ["sessionId"],
        },
        run: async (args, { view } = {}) => {
          const sessionId = args?.sessionId;
          await ensureTarget(sessionId, view);
          clearSessionExpert(dataRoot, sessionId);
          await refreshAllVisible();
          return { ok: true };
        },
      },
      "follow-project": {
        description: "移除显式覆盖并恢复项目默认专家",
        inputSchema: { type: "object", properties: { sessionId: { type: "string" } }, required: ["sessionId"] },
        run: async ({ sessionId }, { view } = {}) => {
          await ensureTarget(sessionId, view);
          followProject(dataRoot, sessionId);
          await refreshAllVisible();
          return { ok: true };
        },
      },
      "save-expert": {
        description: "新建或更新一个用户专家",
        inputSchema: {
          type: "object",
          properties: {
            editingId: { type: "string" },
            expectedRevision: { type: "string" },
            changes: { type: "array", items: { type: "object" } },
            expert: {
              type: "object",
              properties: {
                id: { type: "string" },
                name: { type: "string" },
                description: { type: "string" },
                persona: { type: "string" },
                color: { type: "string" },
                tasks: { type: "array", items: { type: "object" } },
                rules: { type: "array", items: { type: "string" } },
                skills: { type: "array", items: { type: "string" } },
                mcpServers: { type: "array", items: { type: "string" } },
                mcpTools: { type: "array", items: { type: "string" } },
                allowAllSkills: { type: "boolean" },
                allowAllMcp: { type: "boolean" },
                restrictCustomOnly: { type: "boolean" },
                projectPaths: {
                  type: "array",
                  items: { type: "string" },
                  description: "绑定为默认专家的项目文件夹路径列表（该目录及其子目录内新会话默认使用此专家）",
                },
              },
              required: ["name"],
            },
          },
          required: ["expert"],
        },
        run: async (args) => {
          const expert = commitEdit(pluginRoot, dataRoot, args);
          await refreshAllVisible();
          return { ok: true, expert };
        },
      },
      "list-projects": {
        description: "列出 ZCode 已知项目及其根目录（用于把专家绑定到项目文件夹）",
        inputSchema: { type: "object", properties: {} },
        run: async () => ({ projects: listProjects() }),
      },
      "delete-expert": {
        description: "删除一个专家（用户专家删除文件；内置专家改为隐藏，可恢复）",
        inputSchema: {
          type: "object",
          properties: { expertId: { type: "string" }, expectedRevision: { type: "string" } },
          required: ["expertId"],
        },
        run: async (args) => {
          const expertId = args?.expertId;
          if (!expertId) throw new Error("缺少 expertId");
          const current = findExpertExact(pluginRoot, dataRoot, expertId);
          if (!current || current.id !== expertId || (!current.builtin && current.updatedAt !== args.expectedRevision)) {
            throw new Error("记录已变更，请刷新后重试");
          }
          const result = deleteExpert(pluginRoot, dataRoot, expertId);
          if (result.kind === "user") purgeMemories(dataRoot, expertId);
          forgetChoice(dataRoot, expertId);
          await refreshAllVisible();
          return { ok: true, ...result };
        },
      },
      "bind-skill-library": {
        description: "将一个文件夹加入 Skill 库，并同步到 ZCode skills.roots",
        inputSchema: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
        },
        run: async (args) => {
          const raw = expandHome(args?.path);
          if (!raw) throw new Error("目录不能为空");
          const abs = addSkillRoot(dataRoot, raw);
          const sync = syncSkillRootToZcodeConfig(abs, true);
          const settings = getSettings(dataRoot);
          return {
            ok: true,
            added: abs,
            sync,
            skillRoots: settings.skillRoots,
            librarySkills: listLibrarySkills(dataRoot),
          };
        },
      },
      "unbind-skill-library": {
        description: "将一个文件夹从 Skill 库移除",
        inputSchema: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
        },
        run: async (args) => {
          const abs = removeSkillRoot(dataRoot, expandHome(args?.path));
          const sync = syncSkillRootToZcodeConfig(abs, false);
          const settings = getSettings(dataRoot);
          return {
            ok: true,
            removed: abs,
            sync,
            skillRoots: settings.skillRoots,
            librarySkills: listLibrarySkills(dataRoot),
          };
        },
      },
      "list-mcp-servers": {
        description: "列出当前 ZCode 配置里可用的 MCP server 名称",
        inputSchema: { type: "object", properties: {} },
        run: async () => ({ mcpServers: listMcpServers() }),
      },
    },
    resources: {},
  };
  ctx.views.register("expert-picker", panel);
  ctx.views.register("experts", panel);

  // ---------- startup ----------
  refreshAllVisible().catch(() => {});
  return {
    dispose() {
      for (const d of disposers) {
        try {
          d?.dispose?.();
        } catch {
          /* ignore */
        }
      }
    },
  };
}
