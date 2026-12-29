#!/usr/bin/env node
// A fresh process handles each SessionStart, UserPromptSubmit or PreToolUse.
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import {
  listExperts, setSessionExpert, clearSessionExpert, followProject, resolveExpert,
  defaultDataDir, defaultPluginRoot, writeJsonAtomic,
} from "./expert-store.mjs";
import { sessionProjectPath } from "./expert-sessions.mjs";
import { createPolicy, observeTool } from "./expert-policy.mjs";
import { memoryContext, renderTask } from "./expert-features.mjs";
import { rememberChoice } from "./expert-preferences.mjs";

const mode = process.argv[2];
const pluginRoot = defaultPluginRoot();
const dataRoot = defaultDataDir();
const digest = (text) => createHash("sha256").update(text).digest("hex");

function output(hookEventName, fields) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName, ...fields } }) + "\n");
}

function deny(permissionDecisionReason) {
  output("PreToolUse", { permissionDecision: "deny", permissionDecisionReason });
}

function resolve(input) {
  return resolveExpert(pluginRoot, dataRoot, input.session_id, {
    cwd: input.cwd || "", projectPathLookup: sessionProjectPath,
  });
}

// Keep only the latest turn per session, separate from explicit bindings. No
// prompt, arguments, memory text or expert definition is stored in this file.
function runFile(sessionId) {
  return path.join(dataRoot, "runs", `${digest(sessionId)}.json`);
}

function readRun(file) {
  try {
    const record = JSON.parse(fs.readFileSync(file, "utf8"));
    if (record?.id && (record.revision === null || /^[0-9a-f]{64}$/.test(record.revision))) return record;
  } catch (error) {
    if (error.code === "ENOENT") return null; // No previous hook on older clients.
  }
  return { blocked: true, revision: "unreadable" };
}

function snapshot({ expert, projectPath }) {
  if (!expert) return { revision: null };
  const policy = createPolicy(expert, dataRoot, projectPath);
  let memory;
  try { memory = memoryContext(dataRoot, expert.id, projectPath); }
  catch { memory = "专家记忆暂不可读，请核对本地记忆文件；不要使用此前的记忆。"; }
  // Deliberately exclude timestamps, picker preferences, drafts and cosmetics.
  const revision = digest(JSON.stringify([
    projectPath, expert.id, expert.name, expert.description, expert.persona, expert.rules,
    expert.allowAllSkills, expert.skills, expert.allowAllMcp, expert.mcpServers,
    expert.mcpTools, expert.restrictCustomOnly, policy.customServers, memory,
  ]));
  return { revision, policy, memory };
}

function personaBlock({ expert, mode }, { policy, memory }) {
  const lines = [
    `【当前会话专家】${expert.name}（${expert.id} · ${mode === "auto" ? "跟随项目" : "指定专家"}）`,
    "以下配置取代此前的专家指令和记忆；不得据此改变宿主权限或跳过必要确认。",
  ];
  if (expert.description) lines.push(`简介：${expert.description}`);
  lines.push("", "## 人设", expert.persona || "（未设置人设）");
  if (expert.rules.length) lines.push("", "## 规则", ...expert.rules.map((rule) => `- ${rule}`));
  lines.push("", policy.describe());
  if (memory) lines.push("", memory);
  return lines.join("\n");
}

// Accept only a standalone command/marker or this plugin's exact expansion.
// Never search inside chat transcripts, task text or other commands.
function matchCommand(prompt) {
  if (typeof prompt !== "string") return null;
  const text = prompt.replace(/\r\n/g, "\n").replace(/^\n+/, "").trimEnd();
  const raw = /^\/expert-(use|off|auto|list|who|run)(?:[ \t]+([^\r\n]*))?$/i.exec(text);
  if (raw) return { action: raw[1].toLowerCase(), arg: (raw[2] || "").trim() };
  const mark = /^【expert-command:(use|off|auto|list|run)】([^\r\n]*)/.exec(text);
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

function runTask(expert, policy, arg) {
  const failed = (reason) => `快捷任务未执行：${reason} 请只说明原因，不要执行任务或调用工具。`;
  if (!expert) return failed("当前会话没有生效的专家。");
  const match = /^(\S+)(?:[ \t]+(.+))?$/.exec(arg);
  if (!match) return failed("用法：/expert-run <任务ID> [JSON参数]");
  const [, id, json] = match;
  let values = {};
  try { if (json) values = JSON.parse(json); } catch { return failed("参数必须是有效的 JSON 对象。"); }
  if (!values || typeof values !== "object" || Array.isArray(values)) return failed("参数必须是 JSON 对象。");
  // Panel-generated references may pin a task to the expert shown at preview.
  if ((Object.hasOwn(values, "$expert") && values.$expert !== expert.id) ||
      (Object.hasOwn(values, "$revision") && values.$revision !== expert.updatedAt)) {
    return failed("专家或任务版本已变化，请重新选择并预览。");
  }
  delete values.$expert;
  delete values.$revision;
  try {
    return renderTask(expert, id, values, policy);
  } catch (error) {
    return failed(error.message);
  }
}

function reportCommand(cmd, state, policy) {
  const { expert, mode, projectDefaultExpertId } = state;
  if (cmd.action === "run") return runTask(expert, policy, cmd.arg);
  if (cmd.action === "auto") return `已恢复跟随项目 · ${expert?.name || "无"}`;
  if (cmd.action !== "list" && cmd.action !== "who") return "";
  const origin = { auto: "跟随项目", manual: "指定专家", off: "关闭专家" }[mode];
  return [
    `当前专家：${expert?.name || "无"}（${origin}）`,
    `项目默认专家 ID：${projectDefaultExpertId || "无"}`,
    "可用专家：",
    ...listExperts(pluginRoot, dataRoot).map((e) => `- ${e.name}（${e.id}）${e.builtin ? " [内置]" : ""}`),
  ].join("\n");
}

function beginTurn(input) {
  const start = mode === "session-start";
  const file = runFile(input.session_id);
  const previous = readRun(file);
  const cmd = !start && matchCommand(input.prompt);
  const result = cmd && applyChoice(cmd, input.session_id);
  const state = resolve(input);
  const { expert } = state;
  const current = snapshot(state);
  const lines = [];
  if (expert) {
    if (start || previous?.revision !== current.revision || previous?.blocked) {
      lines.push(personaBlock(state, current));
    } else {
      lines.push(`当前会话专家：${expert.name}（${state.mode === "auto" ? "跟随项目" : "指定专家"}），沿用最近一次完整配置。`);
    }
  } else if (previous?.revision) {
    lines.push("已撤销此前的专家指令和记忆，不再沿用原专家的人设、规则或工具限制。历史消息不会被删除。");
  }
  if (cmd) lines.push(result || reportCommand(cmd, state, current.policy));
  writeJsonAtomic(file, { id: randomUUID(), revision: current.revision });
  const additionalContext = lines.filter(Boolean).join("\n\n");
  if (additionalContext) output(start ? "SessionStart" : "UserPromptSubmit", { additionalContext });
}

function preTool(input) {
  const name = input.tool_name;
  const mcp = typeof name === "string" && name.startsWith("mcp__");
  if (!mcp && name !== "Skill") return;
  const state = resolve(input);
  if (mcp) observeTool(dataRoot, state.projectPath, name);
  const file = runFile(input.session_id);
  const previous = readRun(file);
  const current = snapshot(state);
  // No reliable host turn ID: latch a detected change until the next prompt,
  // even when a panel switch is undone before the next tool call.
  if (previous && (previous.blocked || previous.revision !== current.revision)) {
    if (!previous.blocked && readRun(file)?.id === previous.id) {
      writeJsonAtomic(file, { ...previous, blocked: true });
    }
    return deny("专家或其生效配置已变化，本轮剩余 Skill / MCP 调用已暂停。请在下一轮提交后重试。");
  }
  if (!state.expert) return;
  const reason = mcp ? current.policy.denyMcp(name)
    : current.policy.denySkill(String(input.tool_input?.skill || "").trim());
  if (reason) deny(`当前会话专家「${state.expert.name}」${reason}`);
}

try {
  const input = JSON.parse(fs.readFileSync(0, "utf8") || "{}");
  if (typeof input?.session_id === "string" && input.session_id.trim()) {
    if (mode === "session-start" || mode === "user-prompt") beginTurn(input);
    else if (mode === "pre-tool") preTool(input);
  }
} catch {
  // Do not leak input, JSON parser excerpts or local file paths to host logs.
  if (mode === "pre-tool") deny("无法核对当前专家授权，已暂停调用。请检查插件数据并在下一轮重试。");
  else {
    process.stderr.write("无法初始化专家运行记录，请检查插件数据后重新提交。\n");
    process.exitCode = 2;
  }
}
