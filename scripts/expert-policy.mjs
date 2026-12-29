// Shared expert policy. An empty denial reason leaves the decision to ZCode.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import {
  collectCustomMcpServers, collectCustomSkillNames, isCustomSkillName,
  matchCustomMcpTool, sanitizeMcpNamePart,
} from "./expert-sources.mjs";

export function parseMcpToolName(name) {
  if (typeof name !== "string" || name.length > 512) return null;
  // Non-ASCII server names may collapse to a single underscore: mcp_____query.
  const match = /^mcp__([\p{L}\p{N}_.-]+?)__([\p{L}\p{N}_.-]+)$/u.exec(name);
  return match && { server: match[1], tool: match[2] };
}

function skillMatches(rule, skill) {
  const r = rule.trim().toLowerCase();
  const s = skill.toLowerCase();
  return r === s || s.endsWith(`:${r}`) || s.endsWith(`/${r}`) ||
    (r.endsWith("*") && s.startsWith(r.slice(0, -1)));
}

export function createPolicy(expert, dataRoot, cwd) {
  const { skills = [], mcpServers = [], mcpTools = [] } = expert;
  const customOnly = expert.restrictCustomOnly !== false;
  const allSkills = expert.allowAllSkills === true || skills.includes("*");
  const allMcp = expert.allowAllMcp === true || mcpServers.includes("*");
  let customSkills;
  function denySkill(skill) {
    if (allSkills) return "";
    if (!skill) return "无法识别 Skill 名称，请核对后重试。";
    if (skills.some((rule) => skillMatches(rule, skill))) return "";
    if (customOnly) {
      customSkills ??= collectCustomSkillNames(dataRoot, cwd);
      if (!isCustomSkillName(skill, customSkills)) return "";
    }
    return `未授权 Skill「${skill}」。请在专家设置中绑定该 Skill。`;
  }

  const custom = allMcp ? new Map() : collectCustomMcpServers(cwd);
  // Include legacy server grants in collision detection. A grant for one raw
  // name must not transfer to another that the host maps to the same token.
  const identities = new Map(custom);
  for (const name of mcpServers) {
    const key = sanitizeMcpNamePart(name).toLowerCase();
    const names = identities.get(key) || [];
    if (!names.includes(name)) identities.set(key, [...names, name]);
  }
  function identity(name) {
    const parsed = parseMcpToolName(name);
    if (!parsed) return null;
    const hit = matchCustomMcpTool(name, identities);
    const key = hit?.key || sanitizeMcpNamePart(parsed.server).toLowerCase();
    const names = hit?.rawNames || identities.get(key) || [];
    return {
      key,
      ambiguous: names.length > 1 || (!hit && names.length === 1 && names[0] !== parsed.server),
      whole: mcpServers.includes(names[0]),
      custom: custom.has(key),
    };
  }
  const partial = new Set(mcpTools.map((name) => identity(name)?.key).filter(Boolean));
  function denyMcp(name) {
    if (allMcp) return "";
    const id = identity(name);
    if (!id) return "无法识别 MCP 工具，请核对完整工具 ID。";
    if (id.ambiguous) return `MCP 服务身份有歧义，已暂停调用 ${name}。请核对服务名和完整工具 ID。`;
    // Existing whole-server grants take precedence over redundant individual
    // grants. Only a literal, case-sensitive full ID can grant a single tool.
    if (id.whole || mcpTools.includes(name)) return "";
    if (customOnly && !id.custom && !partial.has(id.key)) return "";
    return `未授权 MCP 工具「${name}」。请在专家设置中核对并绑定该完整工具 ID。`;
  }

  function describe() {
    const lines = ["## Skills"];
    if (allSkills) lines.push("- 全部允许");
    else {
      if (customOnly) lines.push("- 系统内置和插件 Skill 默认允许");
      lines.push(`- ${customOnly ? "额外授权" : "仅允许"}：${skills.join("、") || "无"}`);
    }
    lines.push("", "## MCP");
    if (allMcp) lines.push("- 全部允许");
    else {
      if (customOnly) lines.push("- 系统内置和插件 MCP 默认允许；已指定单项的服务仍按授权范围检查");
      else lines.push("- 严格白名单：未列出的 MCP 工具不可用");
      for (const server of mcpServers) {
        const ambiguous = identities.get(sanitizeMcpNamePart(server).toLowerCase()).length > 1;
        lines.push(`- ${ambiguous ? "服务身份有歧义，暂停授权" : "整台服务"}：${server}`);
      }
      for (const name of mcpTools) {
        const id = identity(name);
        if (id?.whole && !id.ambiguous) continue;
        lines.push(`- ${!id || id.ambiguous ? "无法唯一识别，暂停授权" : "仅指定工具"}：${name}`);
      }
      if (!mcpServers.length && !mcpTools.length) lines.push("- 无额外授权");
    }
    return lines.join("\n");
  }
  return { denyMcp, denySkill, describe, customServers: [...custom.values()].flat().sort() };
}

function key(value) {
  return createHash("sha256").update(value).digest("hex");
}

function knownToolDir(dataRoot, cwd) {
  if (typeof cwd !== "string" || !path.isAbsolute(cwd) || cwd.includes("\0")) return null;
  return path.join(dataRoot, "known-tools", key(path.resolve(cwd)));
}

// One file per name avoids lost updates from concurrent PreToolUse events.
// This optional, project-local index is never consulted for authorization.
export function observeTool(dataRoot, cwd, name) {
  const dir = knownToolDir(dataRoot, cwd);
  if (!dir || !parseMcpToolName(name)) return;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, key(name)), name, { flag: "wx", mode: 0o600 });
  } catch { /* Already seen, or discovery storage unavailable. */ }
}

export function listKnownTools(dataRoot, cwd) {
  const dir = knownToolDir(dataRoot, cwd);
  if (!dir) return [];
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  const names = [];
  for (const entry of entries) {
    if (!entry.isFile() || !/^[0-9a-f]{64}$/.test(entry.name)) continue;
    try {
      const name = fs.readFileSync(path.join(dir, entry.name), "utf8");
      if (parseMcpToolName(name) && key(name) === entry.name) names.push(name);
    } catch { /* Ignore incomplete entries. */ }
  }
  return names.sort();
}
