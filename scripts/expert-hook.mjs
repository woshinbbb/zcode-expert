#!/usr/bin/env node
// zcode-expert hook runner.
// Invoked by hooks.json as: node scripts/expert-hook.mjs <session-start|user-prompt|pre-tool>
// Reads hook JSON from stdin, prints hook output JSON (or nothing) to stdout.
import fs from "node:fs";
import path from "node:path";
import {
  listExperts,
  getSessionExpert,
  getSessionState,
  isSessionExplicit,
  findExpertExact,
  setSessionExpert,
  clearSessionExpert,
  defaultDataDir,
  defaultPluginRoot,
} from "./expert-store.mjs";
import {
  collectCustomSkillNames,
  collectCustomMcpServers,
  matchCustomMcpTool,
  isCustomSkillName,
  sanitizeMcpNamePart,
} from "./expert-sources.mjs";
import { sessionProjectPath } from "./expert-sessions.mjs";

const MODE = process.argv[2] || "";

const pluginRoot = defaultPluginRoot();
const dataRoot = defaultDataDir();

// 显式会话状态（用户选择 / 关闭）优先；否则按会话所在项目文件夹匹配项目默认专家。
function resolveSessionExpert(sessionId, input) {
  return getSessionExpert(pluginRoot, dataRoot, sessionId, {
    cwd: input?.cwd || "",
    projectPathLookup: sessionProjectPath,
  });
}

function readStdin() {
  try {
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function parseInput() {
  const raw = readStdin().trim();
  if (!raw) return {};
  try {
    const data = JSON.parse(raw);
    return data && typeof data === "object" ? data : {};
  } catch {
    return { prompt: raw };
  }
}

function output(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function skillMatches(rule, skill) {
  const r = String(rule || "").trim().toLowerCase();
  const s = String(skill || "").trim().toLowerCase();
  if (!r || !s) return false;
  if (r === "*") return true;
  if (r === s) return true;
  // short name matches "plugin:skill" / "plugin/skill" / "namespace/skill"
  const tail = s.split(/[:/]/).pop();
  if (r === tail) return true;
  if (r.endsWith("*") && s.startsWith(r.slice(0, -1))) return true;
  if (s.endsWith(`:${r}`) || s.endsWith(`/${r}`)) return true;
  return false;
}

function mcpServerMatches(expert, serverName, toolName) {
  if (expert.allowAllMcp) return true;
  const server = String(serverName || "").toLowerCase();
  const tool = String(toolName || "").toLowerCase();
  const full = tool || server;
  const servers = (expert.mcpServers || []).map((x) => String(x).toLowerCase());
  const tools = (expert.mcpTools || []).map((x) => String(x).toLowerCase());
  if (tools.length > 0) {
    for (const t of tools) {
      if (t === full || t === `${server}/${tool}` || t.endsWith(`/${tool}`) || t === tool) return true;
      if (t.includes("__") && (full.endsWith(t) || t.endsWith(full))) return true;
    }
  }
  for (const s of servers) {
    if (s === "*" || s === server) return true;
    // Non-ASCII server names are sanitized by the host (e.g. 致用 -> "_").
    const sanitized = sanitizeMcpNamePart(s).toLowerCase();
    if (sanitized === server) return true;
    // user may write "mcp__server__tool" in mcpServers
    if (s.startsWith("mcp__") && (full === s || full.startsWith(s.replace(/__[^_].*$/, "__")))) return true;
    if (full.startsWith(`mcp__${s}__`)) return true;
    if (sanitized && full.startsWith(`mcp__${sanitized}__`)) return true;
    if (full.startsWith(`mcp__plugin_`)) {
      // mcp__plugin_<plugin>_<server>__<tool>
      const withoutPrefix = full.slice("mcp__plugin_".length);
      const sep = withoutPrefix.indexOf("__");
      if (sep > 0) {
        const serverPart = withoutPrefix.slice(0, sep);
        if (serverPart === s || serverPart.endsWith(`_${s}`) || serverPart.endsWith(`-${s}`)) return true;
      }
    }
  }
  return false;
}

function parseMcpToolName(toolName) {
  const name = String(toolName || "");
  if (!name.startsWith("mcp__")) return null;
  const rest = name.slice("mcp__".length);
  // server names are sanitized by the host (non-ASCII names may collapse to "_"),
  // so skip a leading underscore instead of treating it as an empty server.
  let sep = rest.indexOf("__");
  if (sep === 0) sep = rest.indexOf("__", 1);
  if (sep < 0) return null;
  return { server: rest.slice(0, sep), tool: rest.slice(sep + 2) };
}

function personaBlock(expert, state) {
  const lines = [];
  lines.push(`【当前会话专家】${expert.name}`);
  if (expert.description) lines.push(`简介：${expert.description}`);
  lines.push("");
  lines.push("## 人设");
  lines.push(expert.persona || "（未设置人设）");
  if (expert.rules.length > 0) {
    lines.push("");
    lines.push("## 规则");
    for (const rule of expert.rules) lines.push(`- ${rule}`);
  }
  lines.push("");
  lines.push("## Skills");
  if (expert.allowAllSkills) lines.push("- *（全部允许）");
  else if (expert.restrictCustomOnly !== false) {
    lines.push("- 系统内置与插件自带的 Skill 默认允许");
    if (expert.skills.length > 0) {
      lines.push("- 额外绑定的自定义 Skill：");
      for (const s of expert.skills) lines.push(`  - ${s}`);
    } else lines.push("- 未绑定任何自定义 Skill（用户自定义 Skill 调用会被拒绝）");
  } else if (expert.skills.length > 0) for (const s of expert.skills) lines.push(`- ${s}`);
  else lines.push("- （无，任何 Skill 调用都会被拒绝）");
  lines.push("");
  lines.push("## MCP");
  if (expert.allowAllMcp) lines.push("- *（全部允许）");
  else if (expert.restrictCustomOnly !== false) {
    lines.push("- 系统内置与插件自带的 MCP 默认允许");
    if (expert.mcpServers.length > 0) {
      lines.push("- 额外绑定的自定义 MCP：");
      for (const s of expert.mcpServers) lines.push(`  - ${s}`);
    } else lines.push("- 未绑定任何自定义 MCP（用户自定义 MCP 调用会被拒绝）");
  } else if (expert.mcpServers.length > 0) for (const s of expert.mcpServers) lines.push(`- ${s}`);
  else lines.push("- （无，任何 MCP 调用都会被拒绝）");
  const extra = state?.activatedAt ? `\n\n（激活时间：${state.activatedAt}）` : "";
  lines.push("");
  lines.push("用户自定义添加的、且未在绑定清单内的 Skill / MCP 工具调用会被运行时拦截并拒绝。");
  return lines.join("\n") + extra;
}

function handleSessionStart(input) {
  const sessionId = input.session_id;
  if (!sessionId) return;
  const expert = resolveSessionExpert(sessionId, input);
  if (!expert) return;
  const state = getSessionState(dataRoot, sessionId);
  const source = state && state.explicit === true ? state : null;
  output({
    hookSpecificOutput: {
      hookEventName: "SessionStart",
      additionalContext: personaBlock(expert, source),
    },
  });
}

function matchCommand(prompt) {
  const text = String(prompt || "");
  // ZCode expands a slash command before the hook runs, so the command markdown carries
  // a stable marker: 【expert-command:use】<args>
  const mark = /【expert-command:(use|off|list|who)】([^\n]*)/i.exec(text);
  if (mark) {
    return { action: mark[1].toLowerCase(), arg: (mark[2] || "").trim() };
  }
  // Fallback: raw slash command text (if a client ever delivers it unexpanded)
  const line = text.trim();
  const m = /(?:^|\n)\s*\/expert-(use|off|list|who)(?:\s+([^\n]*))?/i.exec(line);
  if (!m) return null;
  return { action: m[1].toLowerCase(), arg: (m[2] || "").trim() };
}

function handleUserPrompt(input) {
  const sessionId = input.session_id;
  const prompt = input.prompt || "";
  if (!sessionId) return;

  const cmd = matchCommand(prompt);
  let note = "";
  if (cmd) {
    if (cmd.action === "use") {
      if (!cmd.arg) {
        note = "用法：/expert-use <专家名称或 ID>";
      } else {
        const expert = findExpertExact(pluginRoot, dataRoot, cmd.arg);
        if (!expert) {
          const names = listExperts(pluginRoot, dataRoot)
            .map((e) => e.name)
            .join("、");
          note = `未找到专家「${cmd.arg}」。可用专家：${names || "（无）"}`;
        } else {
          setSessionExpert(pluginRoot, dataRoot, sessionId, expert.id);
          note = `已为当前会话激活专家：${expert.name}`;
        }
      }
    } else if (cmd.action === "off") {
      clearSessionExpert(dataRoot, sessionId);
      note = "已关闭当前会话专家，不再注入人设、不再拦截 Skill / MCP。";
    } else if (cmd.action === "list" || cmd.action === "who") {
      const active = resolveSessionExpert(sessionId, input);
      const all = listExperts(pluginRoot, dataRoot);
      const lines = [`当前专家：${active ? active.name : "未选择"}`];
      if (all.length > 0) {
        lines.push("可用专家：");
        for (const e of all) {
          lines.push(`- ${e.name}${e.id ? `（${e.id}）` : ""}${e.builtin ? " [内置]" : ""}`);
        }
      }
      note = lines.join("\n");
    }
  }

  const expert = resolveSessionExpert(sessionId, input);
  if (!expert) {
    if (note) {
      output({
        hookSpecificOutput: {
          hookEventName: "UserPromptSubmit",
          additionalContext: note,
        },
      });
    }
    return;
  }

  const scopeHint = expert.restrictCustomOnly !== false
    ? "系统内置与插件自带的 Skill / MCP 默认允许，仅拦截未绑定的自定义 Skill / MCP"
    : "仅允许调用其绑定范围内的 Skill / MCP";
  const sourceHint = isSessionExplicit(dataRoot, sessionId) ? "" : " · 项目默认";
  const reminder = `当前会话专家：${expert.name}${sourceHint}（${scopeHint}；切换用 /expert-use <名称>，关闭用 /expert-off）`;
  const extra = note ? `\n${note}` : "";
  output({
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext: reminder + extra,
    },
  });
}

function handlePreTool(input) {
  const sessionId = input.session_id;
  if (!sessionId) return;
  const expert = resolveSessionExpert(sessionId, input);
  if (!expert) return;

  const toolName = String(input.tool_name || "");
  const toolInput = input.tool_input && typeof input.tool_input === "object" ? input.tool_input : {};

  if (toolName === "Skill") {
    if (expert.allowAllSkills) return;
    const skill = String(toolInput.skill || "").trim();
    if (!skill) return;
    const allowed = (expert.skills || []).some((rule) => skillMatches(rule, skill));
    if (allowed) return;
    // 默认只限制用户自定义 Skill；系统内置与插件自带的 Skill 放行。
    if (expert.restrictCustomOnly !== false) {
      const customSkills = collectCustomSkillNames(dataRoot, input.cwd);
      if (!isCustomSkillName(skill, customSkills)) return;
      output({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: `当前会话专家「${expert.name}」未绑定自定义 skill「${skill}」，已拒绝调用。可在专家设置里绑定该 Skill，或关闭「仅限制自定义 Skill/MCP」。`,
        },
      });
      return;
    }
    output({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: `当前会话专家「${expert.name}」未绑定 skill「${skill}」，已拒绝调用。可使用技能：${(expert.skills || []).join("、") || "无"}。`,
      },
    });
    return;
  }

  if (toolName.startsWith("mcp__")) {
    if (expert.allowAllMcp) return;
    const parsed = parseMcpToolName(toolName);
    if (!parsed) return;
    const allowed = mcpServerMatches(expert, parsed.server, toolName);
    if (allowed) return;
    // 默认只限制用户自定义 MCP；系统内置与插件自带的 MCP 放行。
    if (expert.restrictCustomOnly !== false) {
      const customServers = collectCustomMcpServers(input.cwd);
      const hit = matchCustomMcpTool(toolName, customServers);
      if (!hit) return;
      const rawNames = hit.rawNames && hit.rawNames.length ? hit.rawNames : [parsed.server];
      const bound = rawNames.some((name) =>
        (expert.mcpServers || []).some((rule) => String(rule).trim().toLowerCase() === String(name).toLowerCase()),
      );
      if (bound) return;
      output({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: `当前会话专家「${expert.name}」未绑定自定义 MCP 服务器「${rawNames.join(" / ")}」，已拒绝调用 ${toolName}。可在专家设置里绑定该 MCP，或关闭「仅限制自定义 Skill/MCP」。`,
        },
      });
      return;
    }
    output({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: `当前会话专家「${expert.name}」未绑定 MCP 服务器「${parsed.server}」，已拒绝调用 ${toolName}。可在专家设置里绑定 MCP server：${(expert.mcpServers || []).join("、") || "无"}。`,
      },
    });
  }
}

const input = parseInput();
try {
  if (MODE === "session-start") handleSessionStart(input);
  else if (MODE === "user-prompt") handleUserPrompt(input);
  else if (MODE === "pre-tool") handlePreTool(input);
} catch (error) {
  // never break the user's turn because of a hook bug
  process.stderr.write(`expert-hook error: ${error?.message || error}\n`);
}
process.exit(0);
