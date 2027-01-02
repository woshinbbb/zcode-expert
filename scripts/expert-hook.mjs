#!/usr/bin/env node
// 每个 Hook 事件由独立进程处理。
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  listExperts, setSessionExpert, setSessionExperts, clearSessionExpert, followProject, resolveExpert,
  defaultDataDir, defaultPluginRoot, writeJsonAtomic,
} from "./expert-store.mjs";
import { sessionProjectPath } from "./expert-sessions.mjs";
import { createPolicy, observeTool } from "./expert-policy.mjs";
import { memoryContext, renderTask } from "./expert-features.mjs";
import { rememberChoice } from "./expert-preferences.mjs";
import { LOAD_SKILL, digest, runFile, readRun, teamRevision, teamDirectory, parseIds, loadTarget } from "./expert-team.mjs";

const mode = process.argv[2];
const pluginRoot = defaultPluginRoot();
const dataRoot = defaultDataDir();

function output(hookEventName, fields) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName, ...fields } }) + "\n");
}

function deny(reason) {
  if (mode === "post-tool") return output("PostToolUse", { additionalContext: `专家未加载：${reason}` });
  output("PreToolUse", { permissionDecision: "deny", permissionDecisionReason: reason });
}

function resolve(input) {
  return resolveExpert(pluginRoot, dataRoot, input.session_id, {
    cwd: input.cwd || "", projectPathLookup: sessionProjectPath,
  });
}

// 新轮次与并行 Skill 返回可能交错；仅在修改同一运行记录时串行化。
function withRunLock(file, update) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lock = `${file}.lock`;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (let retry = 0; ; retry++) {
    try {
      fs.closeSync(fs.openSync(lock, "wx", 0o600));
      break;
    } catch (error) {
      if (error.code !== "EEXIST" || retry >= 30) throw error;
      // 单次 Hook 最多执行 5 秒。若进程被强制中止，下一次提交可清理过期的空锁。
      const stat = fs.statSync(lock, { throwIfNoEntry: false });
      if (stat?.isFile() && stat.size === 0 && Date.now() - stat.mtimeMs > 30000) {
        fs.rmSync(lock, { force: true });
        continue;
      }
      Atomics.wait(wait, 0, 0, 10);
    }
  }
  try { return update(); } finally { fs.unlinkSync(lock); }
}

function snapshot({ expert, projectPath }) {
  if (!expert) return { revision: null };
  const policy = createPolicy(expert, dataRoot, projectPath);
  let memory;
  try { memory = memoryContext(dataRoot, expert.id, projectPath); }
  catch { memory = "专家记忆暂不可读，请核对本地记忆文件；不要使用此前的记忆。"; }
  const revision = digest(JSON.stringify([
    projectPath, expert.id, expert.name, expert.description, expert.persona, expert.rules,
    expert.allowAllSkills, expert.skills, expert.allowAllMcp, expert.mcpServers,
    expert.mcpTools, expert.restrictCustomOnly, policy.customServers, memory,
  ]));
  return { revision, policy, memory };
}

function personaBlock({ expert, mode }, { policy, memory }, role) {
  const title = `${expert.name}（${expert.id}）`;
  const lines = role ? [
    `【本轮已加载】${title} · ${role}`,
    "仅用于本轮，不得扩大权限或跳过必要确认。补充专家不替代主专家的指令和授权。",
  ] : [
    `【当前会话专家】${expert.name}（${expert.id} · ${mode === "auto" ? "跟随项目" : "指定专家"}）`,
    "以下配置取代此前的专家指令和记忆；不得据此改变宿主权限或跳过必要确认。",
  ];
  if (expert.description) lines.push(`简介：${expert.description}`);
  lines.push("", "## 人设", expert.persona || "（未设置人设）");
  if (expert.rules.length) lines.push("", "## 规则", ...expert.rules.map((rule) => `- ${rule}`));
  if (role !== "补充专家") lines.push("", policy.describe());
  if (memory) lines.push("", memory);
  return lines.join("\n");
}

function loadExpert(state, run, expert) {
  if (run.loaded.some(item => item.id === expert.id)) return `本轮已加载 ${expert.id}，沿用原配置。`;
  const current = snapshot({ expert, projectPath: state.projectPath });
  const role = run.loaded.length ? "补充专家" : "主专家";
  run.loaded.push({ id: expert.id, revision: current.revision });
  return personaBlock({ expert }, current, role);
}

// 只接受独立命令、标记或插件完整展开，避免误识别聊天、任务正文中的示例。
function matchCommand(prompt) {
  if (typeof prompt !== "string") return null;
  const text = prompt.replace(/\r\n/g, "\n").replace(/^\n+/, "").trimEnd();
  const raw = /^\/expert-(use|team|ask|off|auto|list|who|run)(?:[ \t]+([^\r\n]*))?$/i.exec(text);
  if (raw) return { action: raw[1].toLowerCase(), arg: (raw[2] || "").trim() };
  const mark = /^【expert-command:(use|team|ask|off|auto|list|run)】([^\r\n]*)/.exec(text);
  if (!mark) return null;
  const [, action, args] = mark;
  if (text !== mark[0]) {
    const file = new URL(`../commands/expert-${action}.md`, import.meta.url);
    const template = fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n")
      .replace(/^---\n[\s\S]*?\n---\n/, "").trim();
    if (text !== template.replaceAll("$ARGUMENTS", () => args)) return null;
  }
  return { action, arg: args.trim() };
}

function applyChoice({ action, arg }, sessionId) {
  try {
    if (action === "team") {
      const ids = parseIds(arg);
      if (ids.length < 2) return "用法：/expert-team ID1,ID2（至少两位不同专家）";
      const all = listExperts(pluginRoot, dataRoot);
      if (ids.some(id => !all.some(e => e.id === id))) return "未找到专家，请用 /expert-list 核对 ID。未更改绑定。";
      setSessionExperts(pluginRoot, dataRoot, sessionId, ids);
      const result = `已绑定 ${ids.length} 位专家：${ids.join("、")}，下一次提问时按需加载。`;
      try { rememberChoice(dataRoot, ids); } catch { return `${result}（最近使用记录未更新）`; }
      return result;
    }
    if (action === "use") {
      if (!arg) return "用法：/expert-use <专家名称或 ID>";
      const all = listExperts(pluginRoot, dataRoot);
      const key = arg.toLowerCase();
      const byId = all.filter((e) => e.id.toLowerCase() === key);
      const matches = byId.length ? byId : all.filter((e) => e.name.toLowerCase() === key);
      if (!matches.length) return "未找到专家，请用 /expert-list 核对名称或 ID。";
      if (matches.length > 1) return "专家名称有歧义，请用 /expert-use 指定唯一的专家 ID。";
      const expert = setSessionExpert(pluginRoot, dataRoot, sessionId, matches[0].id);
      const result = `已为当前会话激活专家：${expert.name}`;
      try { rememberChoice(dataRoot, expert.id); } catch { return `${result}（最近使用记录未更新）`; }
      return result;
    }
    if (action === "off") {
      if (arg) return "用法：/expert-off";
      clearSessionExpert(dataRoot, sessionId);
      return "已关闭当前会话专家。";
    }
    if (action === "auto") {
      if (arg) return "用法：/expert-auto";
      followProject(dataRoot, sessionId);
    }
  } catch {
    return "专家切换失败，请检查插件数据目录和写入权限；不要声称已切换。";
  }
  return "";
}

function runTask(state, run, arg) {
  const failed = (reason) => `快捷任务未执行：${reason} 请只说明原因，不要执行任务或调用工具。`;
  if (!state.experts.length || state.missingIds?.length) return failed("当前会话没有生效的专家。");
  const match = /^(\S+)(?:[ \t]+(.+))?$/.exec(arg);
  if (!match) return failed("用法：/expert-run <任务ID> [JSON参数]");
  const [, id, json] = match;
  let values = {};
  try { if (json) values = JSON.parse(json); } catch { return failed("参数必须是有效的 JSON 对象。"); }
  if (!values || typeof values !== "object" || Array.isArray(values)) return failed("参数必须是 JSON 对象。");
  let expert = state.expert;
  if (state.mode === "team") {
    const matches = state.experts.filter(e => Object.hasOwn(values, "$expert")
      ? e.id === values.$expert : e.tasks.some(task => task.id === id));
    if (matches.length > 1) return failed("多位专家有同名任务，请在面板中选择所属专家并预览。");
    if (!matches.length) return failed("任务或所属专家不在本会话的绑定范围内。");
    expert = matches[0];
  }
  if ((Object.hasOwn(values, "$expert") && values.$expert !== expert.id) ||
      (Object.hasOwn(values, "$revision") && values.$revision !== expert.updatedAt)) {
    return failed("专家或任务版本已变化，请重新选择并预览。");
  }
  delete values.$expert;
  delete values.$revision;
  try {
    const task = renderTask(expert, id, values, createPolicy(expert, dataRoot, state.projectPath));
    return run.loaded ? `${loadExpert(state, run, expert)}\n\n${task}` : task;
  } catch (error) {
    return failed(error.message);
  }
}

function reportCommand(cmd, state, run) {
  const { mode, explicit, experts, projectDefaultExpertIds } = state;
  if (cmd.action === "run") return runTask(state, run, cmd.arg);
  if (cmd.action === "ask") {
    if (mode !== "team" || state.missingIds?.length) return "点名失败：请先绑定有效的专家组。";
    const match = /^(\S+)\s+(.+)$/.exec(cmd.arg);
    const ids = match && parseIds(match[1]);
    if (!ids?.length) return "点名失败：用法为 /expert-ask ID1,ID2 问题";
    const experts = ids.map(id => state.experts.find(e => e.id === id));
    if (experts.some(e => !e)) return "点名失败：只能指定当前会话已绑定的专家 ID。";
    return [...experts.map(e => loadExpert(state, run, e)), `【本轮问题】${match[2]}`].join("\n\n");
  }
  const names = experts.map(e => e.name).join("、") || "无";
  if (cmd.action === "auto") return `已恢复跟随项目 · ${names}${mode === "team" ? "（按需加载）" : ""}`;
  if (cmd.action !== "list" && cmd.action !== "who") return "";
  const origin = !explicit ? (mode === "team" ? "跟随项目 · 按需加载" : "跟随项目")
    : { manual: "指定专家", off: "关闭专家", team: "手动绑定 · 按需加载" }[mode];
  return [
    `当前专家：${names}（${origin}）`,
    `项目默认专家 ID：${projectDefaultExpertIds.join("、") || "无"}`,
    "可用专家：",
    ...listExperts(pluginRoot, dataRoot).map((e) => `- ${e.name}（${e.id}）${e.builtin ? " [内置]" : ""}`),
  ].join("\n");
}

function beginTurn(input, file) {
  const start = mode === "session-start";
  const previous = readRun(file);
  const cmd = !start && matchCommand(input.prompt);
  const result = cmd && applyChoice(cmd, input.session_id);
  const state = resolve(input);
  const { expert } = state;
  const run = { id: randomUUID(), revision: null };
  const lines = [];
  if (state.mode === "team") {
    run.revision = teamRevision(state);
    run.loaded = [];
    lines.push(teamDirectory(state, run));
  } else if (expert) {
    const current = snapshot(state);
    run.revision = current.revision;
    if (start || previous?.revision !== current.revision || previous?.blocked) {
      lines.push(personaBlock(state, current));
    } else {
      lines.push(`当前会话专家：${expert.name}（${state.mode === "auto" ? "跟随项目" : "指定专家"}），沿用最近一次完整配置。`);
    }
  } else if (previous?.revision) {
    lines.push("已撤销此前的专家指令和记忆，不再沿用原专家的人设、规则或工具限制。历史消息不会被删除。");
  }
  if (cmd) lines.push(result || reportCommand(cmd, state, run));
  writeJsonAtomic(file, run);
  const additionalContext = lines.filter(Boolean).join("\n\n");
  if (additionalContext) output(start ? "SessionStart" : "UserPromptSubmit", { additionalContext });
}

function checkTool(input, file) {
  const name = input.tool_name;
  const post = mode === "post-tool";
  const mcp = name.startsWith("mcp__");
  const skill = String(input.tool_input?.skill || "").trim();
  const loading = name === "Skill" && skill === LOAD_SKILL;
  const state = resolve(input);
  if (mcp) observeTool(dataRoot, state.projectPath, name);
  const run = readRun(file);
  const team = state.mode === "team";
  let expert = state.expert;
  let current = team ? { revision: teamRevision(state) } : snapshot(state);
  let changed = run && (run.blocked || run.revision !== current.revision);
  if (team && !changed) {
    if (!run?.loaded || state.missingIds?.length) return deny("无法核对本轮专家组，请重新选择后提交问题。");
    for (const item of run.loaded) {
      const member = state.experts.find(e => e.id === item.id);
      const active = member && snapshot({ expert: member, projectPath: state.projectPath });
      if (!active || active.revision !== item.revision) { changed = true; break; }
      if (!expert) { expert = member; current = active; }
    }
  }
  if (changed) {
    const pause = () => {
      if (!run.blocked && readRun(file)?.id === run.id) writeJsonAtomic(file, { ...run, blocked: true });
    };
    if (post) pause(); else withRunLock(file, pause);
    return deny("专家或其生效配置已变化，本轮剩余 Skill / MCP 调用已暂停。请在下一轮提交后重试。");
  }
  if (loading) {
    const member = team && loadTarget(state, run, input.tool_input.args);
    if (!member) return deny("请使用本轮目录中的轮次标识和已绑定专家 ID；也可用 /expert-ask 点名。");
    // PreToolUse 不激活专家；只有宿主成功执行加载 Skill 后才更新权限和上下文。
    if (!post) return;
    if (input.tool_response?.isError || input.tool_response?.is_error) return deny("加载入口执行失败。");
    const additionalContext = loadExpert(state, run, member);
    writeJsonAtomic(file, run);
    return output("PostToolUse", { additionalContext });
  }
  if (team && !expert) {
    // 未加载时不使用任何成员的额外授权；严格模式或单项限制也不能被空配置绕过。
    const denied = policy => mcp ? policy.denyMcp(name) : policy.denySkill(skill);
    if (denied(createPolicy({}, dataRoot, state.projectPath)) ||
        state.experts.some(e => e.restrictCustomOnly === false || denied(createPolicy(e, dataRoot, state.projectPath)))) {
      return deny(`尚未加载主专家，请先按本轮目录调用 ${LOAD_SKILL}。`);
    }
    return;
  }
  if (!expert) return;
  const reason = mcp ? current.policy.denyMcp(name) : current.policy.denySkill(skill);
  if (reason) deny(`当前会话专家「${expert.name}」${reason}`);
}

try {
  const input = JSON.parse(fs.readFileSync(0, "utf8") || "{}");
  if (typeof input?.session_id === "string" && input.session_id.trim()) {
    const file = runFile(dataRoot, input.session_id);
    if (mode === "session-start" || mode === "user-prompt") withRunLock(file, () => beginTurn(input, file));
    else if (mode === "pre-tool" && (input.tool_name === "Skill" || input.tool_name?.startsWith("mcp__"))) checkTool(input, file);
    else if (mode === "post-tool" && input.tool_name === "Skill" && input.tool_input?.skill === LOAD_SKILL) {
      withRunLock(file, () => checkTool(input, file));
    }
  }
} catch {
  if (mode === "pre-tool" || mode === "post-tool") deny("无法核对当前专家授权，已暂停调用。请检查插件数据并在下一轮重试。");
  else {
    process.stderr.write("无法初始化专家运行记录，请检查插件数据后重新提交。\n");
    process.exitCode = 2;
  }
}
