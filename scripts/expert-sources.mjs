// User-custom Skill/MCP discovery for the expert hook.
// System built-ins and plugin-provided Skills/MCP stay allowed by default;
// only Skills and MCP servers configured/added by the user are subject to
// an expert's whitelist.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SKILL_DEPTH_LIMIT = 6;

function readJson(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    return data && typeof data === "object" && !Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

function asRecord(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function parseSkillName(content, fallback) {
  const m = /^---\s*\r?\n([\s\S]*?)\r?\n---/.exec(content || "");
  if (m) {
    for (const line of m[1].split(/\r?\n/)) {
      const mm = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
      if (!mm || mm[1] !== "name") continue;
      let val = mm[2].trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (val) return val;
    }
  }
  return fallback;
}

function scanSkillNames(root, out) {
  const abs = path.resolve(String(root || ""));
  let st;
  try {
    st = fs.statSync(abs);
  } catch {
    return;
  }
  if (!st.isDirectory()) return;

  const queue = [{ dir: abs, depth: 0 }];
  while (queue.length > 0) {
    const { dir, depth } = queue.shift();
    const skillFile = path.join(dir, "SKILL.md");
    try {
      if (fs.statSync(skillFile).isFile()) {
        const content = fs.readFileSync(skillFile, "utf8");
        const name = parseSkillName(content, path.basename(dir));
        if (name) out.add(String(name).trim().toLowerCase());
        out.add(path.basename(dir).trim().toLowerCase());
        continue; // do not descend into a skill folder
      }
    } catch {
      /* not a skill directory */
    }
    if (depth >= SKILL_DEPTH_LIMIT) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      const child = path.join(dir, entry.name);
      let childStat;
      try {
        childStat = fs.statSync(child); // follow symlinked skill folders
      } catch {
        continue;
      }
      if (childStat.isDirectory()) queue.push({ dir: child, depth: depth + 1 });
    }
  }
}

// Walk from the session working directory up to its git root, matching how
// ZCode resolves project-scoped config and skill roots.
function workspaceDirs(cwd) {
  const start = path.resolve(String(cwd || process.cwd()));
  const dirs = [];
  let cur = start;
  while (true) {
    dirs.push(cur);
    if (fs.existsSync(path.join(cur, ".git"))) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return dirs;
}

function expandHome(value) {
  const s = String(value || "").trim();
  if (s === "~") return os.homedir();
  if (s.startsWith("~/") || s.startsWith("~\\")) return path.join(os.homedir(), s.slice(2));
  return s;
}

function configSkillRoots(file) {
  const data = readJson(file);
  if (!data) return [];
  const skills = asRecord(data.skills);
  const roots = Array.isArray(skills?.roots) ? skills.roots : [];
  return roots.map(String).filter(Boolean);
}

function workspaceConfigs(dir) {
  return [path.join(dir, ".zcode", "config.json"), path.join(dir, "zcode.json")];
}

function configMcpServerNames(file, legacy = false) {
  const data = readJson(file);
  const servers = asRecord(legacy ? data?.mcpServers : data?.mcp?.servers);
  return Object.keys(servers || {}).map((name) => name.trim()).filter(Boolean);
}

// .agents is a fallback for the entire scope, not an additional set of servers.
// Keep only names and source labels; never return endpoints or credentials.
export function listCustomMcpSources(cwd) {
  const home = os.homedir();
  const dirs = workspaceDirs(cwd);
  const names = new Map();
  function addScope(source, primary, fallbackDirs) {
    const configured = primary.flatMap((file) => configMcpServerNames(file));
    const effective = configured.length ? configured : fallbackDirs.flatMap((dir) =>
      configMcpServerNames(path.join(dir, ".agents", "mcp.json"), true));
    for (const name of effective) names.set(name, source);
  }
  addScope("workspace", dirs.flatMap(workspaceConfigs), dirs);
  addScope("user", [path.join(home, ".zcode", "cli", "config.json")], [home]);
  return Array.from(names, ([name, source]) => ({ name, source }));
}

export function sanitizeMcpNamePart(value) {
  const s = String(value || "")
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .replace(/_+/g, "_");
  return s || "unknown";
}

export function collectCustomSkillNames(dataRoot, cwd) {
  const names = new Set();
  const roots = new Set();

  const settings = readJson(path.join(String(dataRoot || ""), "settings.json"));
  if (Array.isArray(settings?.skillRoots)) {
    for (const root of settings.skillRoots) if (root) roots.add(String(root));
  }

  const home = os.homedir();
  for (const root of configSkillRoots(path.join(home, ".zcode", "cli", "config.json"))) {
    roots.add(root);
  }
  roots.add(path.join(home, ".zcode", "skills"));
  roots.add(path.join(home, ".agents", "skills"));

  for (const dir of workspaceDirs(cwd)) {
    for (const file of workspaceConfigs(dir)) {
      for (const root of configSkillRoots(file)) roots.add(root);
    }
    roots.add(path.join(dir, ".zcode", "skills"));
    roots.add(path.join(dir, ".agents", "skills"));
  }

  for (const root of roots) {
    scanSkillNames(expandHome(root), names);
  }
  return names;
}

export function collectCustomMcpServers(cwd) {
  const byKey = new Map();
  for (const { name } of listCustomMcpSources(cwd)) {
    const key = sanitizeMcpNamePart(name).toLowerCase();
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(name);
  }
  return byKey;
}

export function matchCustomMcpTool(toolName, customServers) {
  const full = String(toolName || "").toLowerCase();
  if (!full.startsWith("mcp__") || !customServers || customServers.size === 0) return null;
  // A trailing '_' in a server token can overlap the '__' separator. Keep
  // every matching identity so the policy can reject an ambiguous mapping.
  const keys = [...customServers.keys()].filter((key) => full.startsWith(`mcp__${key}__`));
  if (!keys.length) return null;
  return { key: keys[0], rawNames: keys.flatMap((key) => customServers.get(key)) };
}

export function isCustomSkillName(skill, customSkillNames) {
  const s = String(skill || "").trim().toLowerCase();
  if (!s || !customSkillNames || customSkillNames.size === 0) return false;
  if (s.includes(":")) return false; // plugin-qualified skill
  if (s.includes("/")) {
    const tail = s.split("/").pop();
    return !!tail && customSkillNames.has(tail);
  }
  return customSkillNames.has(s);
}


export function listCustomSkillNames(dataRoot, cwd) {
  return [...collectCustomSkillNames(dataRoot, cwd)].sort((a, b) => a.localeCompare(b, "zh-CN"));
}

export function listCustomMcpServerNames(cwd) {
  const names = [];
  for (const rawNames of collectCustomMcpServers(cwd).values()) names.push(...rawNames);
  return [...new Set(names)].sort((a, b) => a.localeCompare(b));
}
