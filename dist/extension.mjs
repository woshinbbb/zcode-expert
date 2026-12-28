// zcode-expert extension main module.
// Runs in the ZCode extension host (Node). Registers:
//   - command "expert-select": opens the experts panel (triggered by the composer.status chip)
//   - view "experts": the panel UI + its local tools (fs access happens here, not in the sandboxed page)
//   - composer.status slot updates: shows the active expert for every visible session
import {
  listExperts,
  findExpertExact,
  getSessionExpert,
  getSessionState,
  setSessionExpert,
  clearSessionExpert,
  saveUserExpert,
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
  setExpertSessions,
  isSessionExplicit,
} from "../scripts/expert-store.mjs";
import {
  readSessionTitles,
  listRecentSessions,
  projectNameFromPath,
  listProjects,
  sessionProjectPath,
} from "../scripts/expert-sessions.mjs";
import { listCustomSkillNames, listCustomMcpServerNames } from "../scripts/expert-sources.mjs";

const SLOT_ID = "expert-status";

export function activate(ctx) {
  const pluginRoot = ctx.extension?.path || process.cwd();
  const dataRoot = ctx.extension?.dataPath || defaultDataDir();
  // ctx.slots.update 的 id 是本地 slot id（宿主内部会拼成 <pluginId>/<id> 匹配声明）。
  // ctx.views.open 的 id 同理是本地 view id。
  const log = ctx.log || { info() {}, warn() {}, error() {} };
  const disposers = [];

  // ---------- composer.status chip ----------

  function activeExpertFor(sessionId, projectPath) {
    return getSessionExpert(pluginRoot, dataRoot, sessionId, {
      projectPath: projectPath || "",
      projectPathLookup: sessionProjectPath,
    });
  }

  function chipTextFor(sessionId, projectPath) {
    if (!sessionId) return { text: "专家：未选择", tooltip: "当前会话未选择专家（点击选择）" };
    const expert = activeExpertFor(sessionId, projectPath);
    if (expert) {
      const fromProject =
        !isSessionExplicit(dataRoot, sessionId) ? "（项目默认）" : "";
      return {
        text: truncate(`专家：${expert.name}`, 40),
        tooltip: truncate(`当前会话专家：${expert.name}${fromProject}（点击切换）`, 200),
      };
    }
    return { text: "专家：未选择", tooltip: "当前会话未选择专家（点击选择）" };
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

  ctx.commands.register("expert-select", async ({ scope }) => {
    let target;
    if (scope?.kind === "session" && scope.sessionId) target = { sessionId: scope.sessionId };
    else if (scope?.workspace) target = { workspace: scope.workspace };
    else if (scope?.kind === "workspace" && scope.workspace) target = { workspace: scope.workspace };
    try {
      await ctx.views.open("experts", target);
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
    const assignedIds = [];
    for (const ids of Object.values(bindings)) {
      for (const id of ids) if (!merged.has(id)) assignedIds.push(id);
    }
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

  function snapshot(sessionId, sessions) {
    const experts = listExperts(pluginRoot, dataRoot);
    const bindings = listSessionAssignments(dataRoot);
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
    // 当前会话生效专家：显式指定优先，否则按会话所属项目匹配项目默认专家
    const activeExpert = sessionId ? activeExpertFor(sessionId, cwd) : null;
    const activeExplicit = sessionId ? isSessionExplicit(dataRoot, sessionId) : false;
    const projectDefaultExpertId = cwd
      ? (() => {
          const matched = getSessionExpert(pluginRoot, dataRoot, "__project_probe__", {
            projectPath: cwd,
          });
          return matched ? matched.id : null;
        })()
      : null;
    const settings = getSettings(dataRoot);
    return {
      experts,
      activeExpert,
      activeExplicit,
      projectDefaultExpertId,
      activeSessionId: sessionId || null,
      skillRoots: settings.skillRoots,
      librarySkills: listLibrarySkills(dataRoot),
      mcpServers: listMcpServers(),
      customSkills: listCustomSkillNames(dataRoot, cwd),
      customMcpServers: listCustomMcpServerNames(cwd),
      sessionBindings: bindings,
      projects: listProjects(),
    };
  }

  ctx.views.register("experts", {
    entry: "ui/experts.html",
    tools: {
      "get-state": {
        description: "获取专家列表、当前会话激活的专家、Skill 库与 MCP 列表",
        inputSchema: {
          type: "object",
          properties: {
            sessionId: { type: "string", description: "可选，指定会话；默认用 focused 会话" },
          },
        },
        run: async (args) => {
          const visible = await visibleSessionsSafe();
          const focused = visible.find((s) => s.focused) || null;
          const sessions = allSessionsWithTitles(visible, focused?.sessionId || null);
          const sessionId = args?.sessionId || focused?.sessionId || null;
          return {
            ...snapshot(sessionId, sessions),
            sessions,
            focusedSessionId: focused?.sessionId || null,
          };
        },
      },
      "use-expert": {
        description: "为指定会话激活一个专家（每会话只能有一个）",
        inputSchema: {
          type: "object",
          properties: {
            sessionId: { type: "string" },
            expertId: { type: "string" },
          },
          required: ["sessionId", "expertId"],
        },
        run: async (args) => {
          const { sessionId, expertId } = args || {};
          if (!sessionId) throw new Error("缺少 sessionId");
          const expert = setSessionExpert(pluginRoot, dataRoot, sessionId, expertId);
          await refreshChip(sessionId);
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
        run: async (args) => {
          const sessionId = args?.sessionId;
          if (!sessionId) throw new Error("缺少 sessionId");
          clearSessionExpert(dataRoot, sessionId);
          await refreshChip(sessionId);
          return { ok: true };
        },
      },
      "save-expert": {
        description: "新建或更新一个用户专家",
        inputSchema: {
          type: "object",
          properties: {
            expert: {
              type: "object",
              properties: {
                id: { type: "string" },
                name: { type: "string" },
                description: { type: "string" },
                persona: { type: "string" },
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
                boundSessionIds: {
                  type: "array",
                  items: { type: "string" },
                  description: "绑定到该专家的会话 ID 列表",
                },
              },
              required: ["name"],
            },
          },
          required: ["expert"],
        },
        run: async (args) => {
          const raw = args?.expert || {};
          const expert = saveUserExpert(dataRoot, raw);
          if (Array.isArray(raw.boundSessionIds)) {
            setExpertSessions(pluginRoot, dataRoot, expert.id, raw.boundSessionIds);
          }
          // 如果该专家正在某些会话生效，名称变化需要刷新 chip
          await refreshAllVisible();
          return { ok: true, expert };
        },
      },
      "list-projects": {
        description: "列出 ZCode 已知项目及其根目录（用于把专家绑定到项目文件夹）",
        inputSchema: { type: "object", properties: {} },
        run: async () => ({ projects: listProjects() }),
      },
      "bind-expert-projects": {
        description: "设置某个专家绑定的项目文件夹列表（该目录下新开的会话默认启用此专家）",
        inputSchema: {
          type: "object",
          properties: {
            expertId: { type: "string" },
            projectPaths: { type: "array", items: { type: "string" } },
          },
          required: ["expertId", "projectPaths"],
        },
        run: async (args) => {
          const expertId = args?.expertId;
          if (!expertId) throw new Error("缺少 expertId");
          const expert = findExpertExact(pluginRoot, dataRoot, expertId);
          if (!expert) throw new Error(`未找到专家：${expertId}`);
          const saved = saveUserExpert(dataRoot, {
            ...expert,
            id: expert.id,
            projectPaths: args?.projectPaths || [],
          });
          await refreshAllVisible();
          return { ok: true, expert: saved };
        },
      },
      "bind-expert-sessions": {
        description: "设置某个专家绑定的会话列表（会同时激活或取消对应会话的专家状态）",
        inputSchema: {
          type: "object",
          properties: {
            expertId: { type: "string" },
            sessionIds: { type: "array", items: { type: "string" } },
          },
          required: ["expertId", "sessionIds"],
        },
        run: async (args) => {
          const expertId = args?.expertId;
          if (!expertId) throw new Error("缺少 expertId");
          const sessionIds = setExpertSessions(pluginRoot, dataRoot, expertId, args?.sessionIds || []);
          await refreshAllVisible();
          for (const sessionId of sessionIds) await refreshChip(sessionId);
          return { ok: true, expertId, sessionIds };
        },
      },
      "delete-expert": {
        description: "删除一个专家（用户专家删除文件；内置专家改为隐藏，可恢复）",
        inputSchema: {
          type: "object",
          properties: { expertId: { type: "string" } },
          required: ["expertId"],
        },
        run: async (args) => {
          const expertId = args?.expertId;
          if (!expertId) throw new Error("缺少 expertId");
          const result = deleteExpert(pluginRoot, dataRoot, expertId);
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
  });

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
