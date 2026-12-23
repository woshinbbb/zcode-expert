// zcode-expert shared data store.
// Used by: dist/extension.mjs (extension host), scripts/expert-hook.mjs (hooks), browser page (indirectly via view tools).
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const EXPERT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SESSION_FILE_RE = /^[A-Za-z0-9._-]{1,140}$/;

// ---------- small helpers ----------

function readJson(file, fallback) {
  try {
    const raw = fs.readFileSync(file, "utf8");
    const data = JSON.parse(raw);
    return data === null || data === undefined ? fallback : data;
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, value) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, file);
}

function toArray(value) {
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean);
  return [];
}

function toText(value) {
  return typeof value === "string" ? value : "";
}

export function slugify(name) {
  return String(name || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 56);
}

export function safeSessionId(sessionId) {
  const raw = String(sessionId || "").trim();
  if (SESSION_FILE_RE.test(raw)) return raw;
  const cleaned = raw.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^_+/, "").slice(0, 120);
  return cleaned || "unknown-session";
}

// ---------- paths ----------

export function defaultDataDir(env = process.env) {
  const fromEnv = env.ZCODE_PLUGIN_DATA || env.CLAUDE_PLUGIN_DATA;
  if (fromEnv && fromEnv.trim()) return fromEnv.trim();
  return path.join(os.homedir(), ".zcode", "cli", "plugins", "data", "zcode-expert@local");
}

export function defaultPluginRoot(env = process.env) {
  const fromEnv = env.ZCODE_PLUGIN_ROOT || env.CLAUDE_PLUGIN_ROOT;
  if (fromEnv && fromEnv.trim()) return fromEnv.trim();
  // scripts/ -> plugin root (fileURLToPath decodes non-ASCII paths correctly)
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

export function expertsDirs(pluginRoot, dataRoot) {
  return {
    builtin: path.join(pluginRoot, "experts"),
    user: path.join(dataRoot, "experts"),
  };
}

function sessionsDir(dataRoot) {
  return path.join(dataRoot, "sessions");
}

function sessionFile(dataRoot, sessionId) {
  return path.join(sessionsDir(dataRoot), `${safeSessionId(sessionId)}.json`);
}

// ---------- experts ----------

export function normalizeExpert(raw, builtin = false) {
  const out = {
    id: typeof raw.id === "string" ? raw.id.trim() : "",
    name: toText(raw.name).trim(),
    description: toText(raw.description).trim(),
    persona: toText(raw.persona),
    rules: toArray(raw.rules),
    skills: toArray(raw.skills),
    mcpServers: toArray(raw.mcpServers),
    mcpTools: toArray(raw.mcpTools),
    allowAllSkills: raw.allowAllSkills === true,
    allowAllMcp: raw.allowAllMcp === true,
    // 默认只限制用户自定义添加的 Skill/MCP；系统内置与插件自带的默认放行
    restrictCustomOnly: raw.restrictCustomOnly !== false,
    color: toText(raw.color).trim() || "blue",
    builtin: builtin || raw.builtin === true,
    createdAt: toText(raw.createdAt) || new Date().toISOString(),
    updatedAt: toText(raw.updatedAt) || new Date().toISOString(),
  };
  if (!out.id) out.id = slugify(out.name) || `expert-${Date.now().toString(36)}`;
  return out;
}

export function listExperts(pluginRoot, dataRoot) {
  const map = new Map();
  const dirs = expertsDirs(pluginRoot, dataRoot);
  const hiddenBuiltin = new Set(
    getSettings(dataRoot).hiddenBuiltinExperts.map((id) => String(id).toLowerCase()),
  );
  for (const [kind, dir] of [
    ["builtin", dirs.builtin],
    ["user", dirs.user],
  ]) {
    let files = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
    } catch {
      continue;
    }
    for (const file of files) {
      const data = readJson(path.join(dir, file), null);
      if (!data || typeof data !== "object" || Array.isArray(data)) continue;
      const expert = normalizeExpert(data, kind === "builtin");
      if (kind === "user") expert.builtin = false;
      if (kind === "builtin" && hiddenBuiltin.has(expert.id.toLowerCase())) continue;
      // user same-id overrides builtin
      map.set(expert.id, expert);
    }
  }
  return [...map.values()].sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
}

export function findExpert(pluginRoot, dataRoot, idOrName) {
  const key = String(idOrName || "").trim().toLowerCase();
  if (!key) return null;
  const all = listExperts(pluginRoot, dataRoot);
  return (
    all.find((e) => e.id.toLowerCase() === key) ||
    all.find((e) => e.name.toLowerCase() === key) ||
    all.find((e) => e.name.toLowerCase().includes(key)) ||
    null
  );
}

export function findExpertExact(pluginRoot, dataRoot, idOrName) {
  const key = String(idOrName || "").trim().toLowerCase();
  if (!key) return null;
  const all = listExperts(pluginRoot, dataRoot);
  return (
    all.find((e) => e.id.toLowerCase() === key) ||
    all.find((e) => e.name.toLowerCase() === key) ||
    null
  );
}

export function saveUserExpert(dataRoot, raw) {
  const input = { ...(raw || {}) };
  if (typeof input.name !== "string" || !input.name.trim()) {
    throw new Error("专家名称不能为空");
  }
  let id = typeof input.id === "string" ? input.id.trim() : "";
  if (!id) id = slugify(input.name) || `expert-${Date.now().toString(36)}`;
  if (!EXPERT_ID_RE.test(id)) {
    throw new Error("专家 ID 只能包含字母、数字、点、下划线和连字符，且以字母或数字开头");
  }
  const file = path.join(dataRoot, "experts", `${id}.json`);
  const existing = readJson(file, null);
  const now = new Date().toISOString();
  const expert = normalizeExpert({
    ...input,
    id,
    builtin: false,
    createdAt: existing?.createdAt || now,
    updatedAt: now,
  });
  writeJsonAtomic(file, expert);
  return expert;
}

export function clearExpertSessionAssignments(dataRoot, expertId) {
  const id = String(expertId || "").trim().toLowerCase();
  if (!id) return 0;
  let cleared = 0;
  for (const state of listSessionStates(dataRoot)) {
    if (!state.expertId || String(state.expertId).toLowerCase() !== id) continue;
    clearSessionExpert(dataRoot, state.sessionId);
    cleared += 1;
  }
  return cleared;
}

// 绑定会话：选中的会话会切换到该专家；取消选中的会话若仍指向该专家则关闭。
export function setExpertSessions(pluginRoot, dataRoot, expertId, sessionIds) {
  const expert = findExpertExact(pluginRoot, dataRoot, expertId) || findExpert(pluginRoot, dataRoot, expertId);
  if (!expert) throw new Error(`未找到专家：${expertId}`);
  const nextIds = [];
  const seen = new Set();
  for (const raw of toArray(sessionIds)) {
    const sid = safeSessionId(raw);
    if (!sid || seen.has(sid)) continue;
    seen.add(sid);
    nextIds.push(sid);
  }
  const currentIds = listSessionAssignments(dataRoot)[expert.id] || [];
  for (const sid of currentIds) {
    if (nextIds.includes(sid)) continue;
    const state = readSessionState(dataRoot, sid);
    if (state && String(state.expertId || "").toLowerCase() === expert.id.toLowerCase()) {
      clearSessionExpert(dataRoot, sid);
    }
  }
  for (const sid of nextIds) setSessionExpert(pluginRoot, dataRoot, sid, expert.id);
  return nextIds;
}

export function deleteUserExpert(dataRoot, id) {
  const safe = String(id || "").trim();
  if (!EXPERT_ID_RE.test(safe)) throw new Error("非法专家 ID");
  const file = path.join(dataRoot, "experts", `${safe}.json`);
  if (!fs.existsSync(file)) throw new Error("只能删除用户创建的专家");
  fs.rmSync(file, { force: true });
  clearExpertSessionAssignments(dataRoot, safe);
  return true;
}

export function builtinExpertIds(pluginRoot) {
  const dir = path.join(pluginRoot, "experts");
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => {
        const data = readJson(path.join(dir, f), null);
        if (data && typeof data === "object" && typeof data.id === "string" && data.id.trim()) {
          return data.id.trim();
        }
        return f.replace(/\.json$/, "");
      });
  } catch {
    return [];
  }
}

// 删除一个专家：用户专家直接删文件；内置专家不可改插件包，改为在用户设置里隐藏（可恢复）。
export function deleteExpert(pluginRoot, dataRoot, id) {
  const safe = String(id || "").trim();
  if (!EXPERT_ID_RE.test(safe)) throw new Error("非法专家 ID");
  const userFile = path.join(dataRoot, "experts", `${safe}.json`);
  if (fs.existsSync(userFile)) {
    fs.rmSync(userFile, { force: true });
    clearExpertSessionAssignments(dataRoot, safe);
    return { kind: "user", id: safe };
  }
  const builtinId = builtinExpertIds(pluginRoot).find((x) => x.toLowerCase() === safe.toLowerCase());
  if (!builtinId) throw new Error(`专家不存在：${safe}`);
  hideBuiltinExpert(dataRoot, builtinId, true);
  clearExpertSessionAssignments(dataRoot, builtinId);
  return { kind: "builtin", id: builtinId };
}

export function hideBuiltinExpert(dataRoot, id, hidden = true) {
  const safe = String(id || "").trim();
  if (!EXPERT_ID_RE.test(safe)) throw new Error("非法专家 ID");
  const settings = getSettings(dataRoot);
  let current = settings.hiddenBuiltinExperts.slice();
  const exists = current.some((x) => x.toLowerCase() === safe.toLowerCase());
  if (hidden && !exists) current.push(safe);
  if (!hidden) current = current.filter((x) => x.toLowerCase() !== safe.toLowerCase());
  settings.hiddenBuiltinExperts = current;
  saveSettings(dataRoot, settings);
  return safe;
}

export function restoreBuiltinExperts(dataRoot) {
  const settings = getSettings(dataRoot);
  settings.hiddenBuiltinExperts = [];
  saveSettings(dataRoot, settings);
  return true;
}

export function removedBuiltinExperts(pluginRoot, dataRoot) {
  const hidden = getSettings(dataRoot).hiddenBuiltinExperts;
  const hiddenSet = new Set(hidden.map((x) => x.toLowerCase()));
  return builtinExpertIds(pluginRoot)
    .filter((id) => hiddenSet.has(id.toLowerCase()))
    .map((id) => {
      try {
        const data = readJson(path.join(pluginRoot, "experts", `${id}.json`), null);
        return data && typeof data === "object" ? { ...data, id, builtin: true } : { id, name: id };
      } catch {
        return { id, name: id };
      }
    });
}

// ---------- session state ----------

export function readSessionState(dataRoot, sessionId) {
  return readJson(sessionFile(dataRoot, sessionId), {}) || {};
}

export function setSessionExpert(pluginRoot, dataRoot, sessionId, expertIdOrName) {
  const expert = findExpert(pluginRoot, dataRoot, expertIdOrName);
  if (!expert) throw new Error(`未找到专家：${expertIdOrName}`);
  const state = {
    sessionId: safeSessionId(sessionId),
    expertId: expert.id,
    expertName: expert.name,
    activatedAt: new Date().toISOString(),
  };
  writeJsonAtomic(sessionFile(dataRoot, sessionId), state);
  return expert;
}

export function clearSessionExpert(dataRoot, sessionId) {
  const state = {
    sessionId: safeSessionId(sessionId),
    expertId: null,
    expertName: null,
    clearedAt: new Date().toISOString(),
  };
  writeJsonAtomic(sessionFile(dataRoot, sessionId), state);
  return state;
}

export function getSessionExpert(pluginRoot, dataRoot, sessionId) {
  if (!sessionId) return null;
  const state = readSessionState(dataRoot, sessionId);
  if (!state || !state.expertId) return null;
  return findExpertExact(pluginRoot, dataRoot, state.expertId);
}

export function getSessionState(dataRoot, sessionId) {
  return readSessionState(dataRoot, sessionId);
}

export function listSessionStates(dataRoot) {
  const dir = sessionsDir(dataRoot);
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
  const out = [];
  for (const file of files) {
    const raw = readJson(path.join(dir, file), null);
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || !raw.expertId) continue;
    out.push({
      sessionId: toText(raw.sessionId) || file.replace(/\.json$/, ""),
      expertId: toText(raw.expertId),
      expertName: toText(raw.expertName),
      activatedAt: toText(raw.activatedAt),
    });
  }
  return out;
}

export function listSessionAssignments(dataRoot) {
  const map = {};
  for (const state of listSessionStates(dataRoot)) {
    if (!state.expertId) continue;
    const key = state.expertId;
    if (!map[key]) map[key] = [];
    if (!map[key].includes(state.sessionId)) map[key].push(state.sessionId);
  }
  return map;
}

// ---------- skill library ----------

export function getSettings(dataRoot) {
  const raw = readJson(path.join(dataRoot, "settings.json"), {}) || {};
  return {
    skillRoots: Array.isArray(raw.skillRoots)
      ? raw.skillRoots.map(String).filter(Boolean)
      : [],
    hiddenBuiltinExperts: Array.isArray(raw.hiddenBuiltinExperts)
      ? raw.hiddenBuiltinExperts.map(String).filter(Boolean)
      : [],
  };
}

export function saveSettings(dataRoot, settings) {
  writeJsonAtomic(path.join(dataRoot, "settings.json"), {
    skillRoots: Array.isArray(settings.skillRoots) ? settings.skillRoots : [],
    hiddenBuiltinExperts: Array.isArray(settings.hiddenBuiltinExperts)
      ? settings.hiddenBuiltinExperts
      : [],
  });
}

export function parseSkillFrontmatter(content, fallbackName) {
  let name = fallbackName || "skill";
  let description = "";
  const m = /^---\s*\r?\n([\s\S]*?)\r?\n---/.exec(content || "");
  if (m) {
    for (const line of m[1].split(/\r?\n/)) {
      const mm = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
      if (!mm) continue;
      const key = mm[1];
      let val = mm[2].trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (key === "name" && val) name = val;
      if (key === "description" && val) description = val;
    }
  }
  return { name, description };
}

export function scanSkillRoot(root) {
  const results = [];
  const absRoot = path.resolve(String(root || ""));
  let st;
  try {
    st = fs.statSync(absRoot);
  } catch {
    return results;
  }
  if (!st.isDirectory()) return results;

  const queue = [{ dir: absRoot, depth: 0 }];
  while (queue.length > 0) {
    const { dir, depth } = queue.shift();
    const skillFile = path.join(dir, "SKILL.md");
    if (fs.existsSync(skillFile)) {
      try {
        const content = fs.readFileSync(skillFile, "utf8");
        const meta = parseSkillFrontmatter(content, path.basename(dir));
        results.push({
          name: meta.name,
          description: meta.description,
          folder: path.basename(dir),
          path: skillFile,
          root: absRoot,
        });
      } catch {
        /* ignore unreadable skill */
      }
      continue; // do not descend into a skill folder
    }
    if (depth >= 3) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      if (entry.isDirectory()) queue.push({ dir: path.join(dir, entry.name), depth: depth + 1 });
    }
  }
  return results;
}

export function listLibrarySkills(dataRoot) {
  const settings = getSettings(dataRoot);
  const out = [];
  const seen = new Set();
  for (const root of settings.skillRoots) {
    for (const skill of scanSkillRoot(root)) {
      const key = `${skill.name.toLowerCase()}@@${skill.path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(skill);
    }
  }
  return out;
}

export function addSkillRoot(dataRoot, root) {
  const abs = path.resolve(String(root || "").trim());
  if (!abs) throw new Error("目录不能为空");
  let st;
  try {
    st = fs.statSync(abs);
  } catch {
    throw new Error(`目录不存在：${abs}`);
  }
  if (!st.isDirectory()) throw new Error(`不是目录：${abs}`);
  const settings = getSettings(dataRoot);
  if (!settings.skillRoots.includes(abs)) settings.skillRoots.push(abs);
  saveSettings(dataRoot, settings);
  return abs;
}

export function removeSkillRoot(dataRoot, root) {
  const abs = path.resolve(String(root || "").trim());
  const settings = getSettings(dataRoot);
  settings.skillRoots = settings.skillRoots.filter((r) => r !== abs);
  saveSettings(dataRoot, settings);
  return abs;
}

// ---------- zcode config helpers ----------

export function zcodeUserConfigPath() {
  return path.join(os.homedir(), ".zcode", "cli", "config.json");
}

function readZcodeConfig() {
  const p = zcodeUserConfigPath();
  const raw = readJson(p, null);
  return { path: p, config: raw && typeof raw === "object" && !Array.isArray(raw) ? raw : null };
}

function writeZcodeConfigWithBackup(config) {
  const p = zcodeUserConfigPath();
  try {
    if (fs.existsSync(p)) {
      const bak = `${p}.bak-expert-${new Date().toISOString().replace(/[:.]/g, "-")}`;
      fs.copyFileSync(p, bak);
    }
  } catch {
    /* backup is best-effort */
  }
  writeJsonAtomic(p, config);
}

export function syncSkillRootToZcodeConfig(root, add = true) {
  const abs = path.resolve(String(root || "").trim());
  const { config } = readZcodeConfig();
  if (!config) return { updated: false, reason: "config not found" };
  if (!config.skills || typeof config.skills !== "object") config.skills = {};
  const roots = Array.isArray(config.skills.roots) ? config.skills.roots.slice() : [];
  let changed = false;
  if (add) {
    if (!roots.includes(abs)) {
      roots.push(abs);
      changed = true;
    }
  } else {
    const next = roots.filter((r) => r !== abs);
    if (next.length !== roots.length) {
      config.skills.roots = next;
      changed = true;
    }
  }
  if (add) config.skills.roots = roots;
  if (changed) writeZcodeConfigWithBackup(config);
  return { updated: changed };
}

export function listMcpServers() {
  const names = new Set();
  const { config } = readZcodeConfig();
  if (config) {
    const servers =
      (config.mcp && config.mcp.servers) ||
      (config.mcpServers && typeof config.mcpServers === "object" ? config.mcpServers : null);
    if (servers && typeof servers === "object") {
      for (const name of Object.keys(servers)) names.add(name);
    }
  }
  return [...names].sort((a, b) => a.localeCompare(b));
}

export function expandHome(p) {
  const s = String(p || "").trim();
  if (s === "~") return os.homedir();
  if (s.startsWith("~/") || s.startsWith("~\\")) return path.join(os.homedir(), s.slice(2));
  return s;
}
