// zcode-expert shared data store.
// Used by: dist/extension.mjs (extension host), scripts/expert-hook.mjs (hooks), browser page (indirectly via view tools).
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

import { normalizeTasks } from "./expert-features.mjs";

const EXPERT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SESSION_FILE_RE = /^[A-Za-z0-9._-]{1,140}$/;
const SESSION_SCHEMA_VERSION = 3;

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

function writeAtomic(file, content) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { mode: 0o600 });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function writeJsonAtomic(file, value) {
  writeAtomic(file, JSON.stringify(value, null, 2) + "\n");
}

// 每一步只原子改写一个文件。后续步骤失败时，按相反顺序恢复已成功改写的原文。
export function withFileRollback(run) {
  const originals = [];
  function change(file, apply) {
    const original = fs.existsSync(file) ? fs.readFileSync(file) : null;
    const result = apply();
    originals.push({ file, original });
    return result;
  }
  try {
    return run(change);
  } catch (error) {
    for (const { file, original } of originals.reverse()) {
      if (original === null) fs.rmSync(file, { force: true });
      else writeAtomic(file, original);
    }
    throw error;
  }
}

// 面板、斜杠命令和恢复跟随共用此备份；保留首次改写前的旧版文件。
function backupLegacy(dataRoot, file) {
  if (!fs.existsSync(file)) return;
  const original = JSON.parse(fs.readFileSync(file, "utf8"));
  const isSession = path.dirname(file) === sessionsDir(dataRoot);
  if (isSession ? original.schemaVersion === SESSION_SCHEMA_VERSION : Object.hasOwn(original, "tasks")) return;
  const to = path.join(dataRoot, "before-upgrade", path.relative(dataRoot, file));
  if (!fs.existsSync(to)) writeJsonAtomic(to, original);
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

// ---------- project path helpers ----------

function comparisonKey(rawPath) {
  let s = String(rawPath || "").replace(/\\/g, "/");
  while (s.length > 1 && s.endsWith("/")) s = s.slice(0, -1);
  // macOS/Windows paths are commonly case-insensitive; keep matching forgiving there.
  if (process.platform === "darwin" || process.platform === "win32") s = s.toLowerCase();
  return s;
}

export function normalizeProjectPath(raw) {
  const input = expandHome(String(raw || "").trim());
  if (!input) return "";
  return path.resolve(input);
}

function pathVariants(raw) {
  const resolved = normalizeProjectPath(raw);
  if (!resolved) return [];
  const out = new Set([comparisonKey(resolved)]);
  try {
    out.add(comparisonKey(fs.realpathSync.native(resolved)));
  } catch {
    /* path may not exist yet */
  }
  return [...out].filter(Boolean);
}

function normalizeProjectPathList(value) {
  const items = Array.isArray(value) ? value : typeof value === "string" && value.trim() ? [value] : [];
  const out = [];
  const seen = new Set();
  for (const item of items) {
    const normalized = normalizeProjectPath(item);
    if (!normalized) continue;
    const key = comparisonKey(normalized);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(normalized);
  }
  return out;
}

export function pathIsInside(childPath, parentPath) {
  const childVariants = pathVariants(childPath);
  const parentVariants = pathVariants(parentPath);
  for (const child of childVariants) {
    for (const parent of parentVariants) {
      if (!parent) continue;
      if (child === parent) return true;
      if (child.startsWith(parent.endsWith("/") ? parent : `${parent}/`)) return true;
    }
  }
  return false;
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
    tasks: Array.isArray(raw.tasks) ? raw.tasks : [],
    // 绑定的项目文件夹：该目录（含子目录）下新开的会话默认使用此专家
    projectPaths: normalizeProjectPathList(raw.projectPaths),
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
      // 老版专家可能没有修订时间，不能每次读取都生成新的修订号。
      if (!data.updatedAt) data.updatedAt = data.createdAt || new Date(0).toISOString();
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
  if (input.projectPaths !== undefined) {
    input.projectPaths = normalizeProjectPathList(input.projectPaths);
  }
  let id = typeof input.id === "string" ? input.id.trim() : "";
  if (!id) id = slugify(input.name) || `expert-${Date.now().toString(36)}`;
  if (!EXPERT_ID_RE.test(id)) {
    throw new Error("专家 ID 只能包含字母、数字、点、下划线和连字符，且以字母或数字开头");
  }
  const file = path.join(dataRoot, "experts", `${id}.json`);
  const existing = readJson(file, null);
  const now = new Date(Math.max(Date.now(), (Date.parse(existing?.updatedAt) || 0) + 1)).toISOString();
  const expert = normalizeExpert({
    ...input,
    tasks: normalizeTasks(input.tasks ?? existing?.tasks ?? []),
    id,
    builtin: false,
    createdAt: existing?.createdAt || now,
    updatedAt: now,
  });
  backupLegacy(dataRoot, file);
  writeJsonAtomic(file, expert);
  return expert;
}

// 删除时只摘除目标成员。即使其他成员的文件暂时缺失，也不能丢弃其绑定。
function removeExpertAssignments(dataRoot, id, pluginRoot, remove) {
  const sessions = listSessionAssignments(dataRoot)[id] || [];
  const names = pluginRoot && sessions.length
    ? new Map(listExperts(pluginRoot, dataRoot).map(expert => [expert.id, expert.name])) : null;
  return withFileRollback(change => {
    let cleared = 0;
    for (const sid of sessions) {
      const { ids } = sessionSelection(readSessionState(dataRoot, sid));
      if (!ids.includes(id)) continue;
      const remaining = ids.filter(member => member !== id);
      change(sessionFile(dataRoot, sid), () => {
        if (!remaining.length) return clearSessionExpert(dataRoot, sid);
        let name = names?.get(remaining[0]);
        if (remaining.length === 1 && !names && EXPERT_ID_RE.test(remaining[0])) {
          name = readJson(path.join(dataRoot, "experts", `${remaining[0]}.json`), null)?.name;
        }
        writeSelection(dataRoot, sid, remaining, name || null);
      });
      cleared += 1;
    }
    remove?.();
    return cleared;
  });
}

export function clearExpertSessionAssignments(dataRoot, expertId) {
  const id = String(expertId || "").trim();
  return id ? removeExpertAssignments(dataRoot, id) : 0;
}

// 批量勾选只追加当前专家；取消最后一个成员时恢复跟随项目。
export function setExpertSessions(pluginRoot, dataRoot, expertId, sessionIds) {
  const expert = findExpertExact(pluginRoot, dataRoot, expertId) || findExpert(pluginRoot, dataRoot, expertId);
  if (!expert) throw new Error(`未找到专家：${expertId}`);
  const next = new Set(toArray(sessionIds).map(safeSessionId));
  const current = new Set(listSessionAssignments(dataRoot)[expert.id] || []);
  return withFileRollback(change => {
    for (const sid of new Set([...current, ...next])) {
      const bind = next.has(sid);
      if (bind === current.has(sid)) continue;
      const { ids } = sessionSelection(readSessionState(dataRoot, sid));
      const members = bind ? [...ids, expert.id] : ids.filter(id => id !== expert.id);
      change(sessionFile(dataRoot, sid), () => {
        if (members.length) setSessionExperts(pluginRoot, dataRoot, sid, members);
        else followProject(dataRoot, sid);
      });
    }
    return [...next];
  });
}

function removeUserExpert(dataRoot, id, file, pluginRoot) {
  backupLegacy(dataRoot, file);
  removeExpertAssignments(dataRoot, id, pluginRoot, () => fs.rmSync(file));
}

export function deleteUserExpert(dataRoot, id) {
  const safe = String(id || "").trim();
  if (!EXPERT_ID_RE.test(safe)) throw new Error("非法专家 ID");
  const file = path.join(dataRoot, "experts", `${safe}.json`);
  if (!fs.existsSync(file)) throw new Error("只能删除用户创建的专家");
  removeUserExpert(dataRoot, safe, file);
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
    removeUserExpert(dataRoot, safe, userFile, pluginRoot);
    return { kind: "user", id: safe };
  }
  const builtinId = builtinExpertIds(pluginRoot).find((x) => x.toLowerCase() === safe.toLowerCase());
  if (!builtinId) throw new Error(`专家不存在：${safe}`);
  removeExpertAssignments(dataRoot, builtinId, pluginRoot, () => hideBuiltinExpert(dataRoot, builtinId, true));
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

// 只根据显式绑定确定模式，不能因为某个成员暂时不可用而改变团队身份。
export function sessionSelection(state) {
  const ids = Array.isArray(state.expertIds) ? [...new Set(state.expertIds)] : state.expertId ? [state.expertId] : [];
  const explicit = state.explicit === true || Object.hasOwn(state, "expertId") || Object.hasOwn(state, "expertIds");
  const mode = ids.length > 1 ? "team" : ids.length ? "manual" : explicit ? "off" : "auto";
  return { ids, mode };
}

function writeSessionState(dataRoot, sessionId, state) {
  const previous = readSessionState(dataRoot, sessionId);
  // 替换整个选择，保留会话的其他元数据；单选、多选和关闭字段不混用。
  for (const key of ["expertId", "expertName", "expertIds", "activatedAt", "clearedAt"]) delete previous[key];
  const next = {
    ...previous,
    sessionId: safeSessionId(sessionId),
    ...state,
    explicit: true,
    schemaVersion: SESSION_SCHEMA_VERSION,
  };
  const file = sessionFile(dataRoot, sessionId);
  backupLegacy(dataRoot, file);
  writeJsonAtomic(file, next);
  return next;
}

function writeSelection(dataRoot, sessionId, ids, name) {
  writeSessionState(dataRoot, sessionId, {
    ...(ids.length > 1 ? { expertIds: ids } : { expertId: ids[0], expertName: name }),
    activatedAt: new Date().toISOString(),
  });
}

export function setSessionExpert(pluginRoot, dataRoot, sessionId, expertIdOrName) {
  const expert = findExpertExact(pluginRoot, dataRoot, expertIdOrName);
  if (!expert) throw new Error(`未找到专家：${expertIdOrName}`);
  writeSelection(dataRoot, sessionId, [expert.id], expert.name);
  return expert;
}

export function setSessionExperts(pluginRoot, dataRoot, sessionId, ids) {
  if (typeof sessionId !== "string" || !sessionId.trim()) throw new Error("请先选择会话");
  if (!Array.isArray(ids) || !ids.length) throw new Error("请选择非空的专家 ID 数组");
  const unique = [...new Set(ids)];
  const byId = new Map(listExperts(pluginRoot, dataRoot).map(expert => [expert.id, expert]));
  const experts = unique.map(id => {
    if (typeof id !== "string" || !EXPERT_ID_RE.test(id)) throw new Error("非法专家 ID");
    const expert = byId.get(id);
    if (!expert) throw new Error(`未找到专家：${id}`);
    return expert;
  });
  writeSelection(dataRoot, sessionId, unique, experts[0].name);
  return experts;
}

export function clearSessionExpert(dataRoot, sessionId) {
  // 保留 sessionId 与 expertId: null，并标记 explicit，避免项目默认专家再次自动生效
  const state = {
    sessionId: safeSessionId(sessionId),
    expertId: null,
    expertName: null,
    clearedAt: new Date().toISOString(),
    explicit: true,
  };
  writeSessionState(dataRoot, sessionId, state);
  return state;
}

function matchExpertsForProject(all, projectPath) {
  const groups = new Map();
  if (!projectPath) return { key: "", experts: [] };
  for (const expert of all) {
    for (const boundPath of expert.projectPaths) {
      if (!pathIsInside(projectPath, boundPath)) continue;
      const key = comparisonKey(normalizeProjectPath(boundPath));
      if (!groups.has(key)) groups.set(key, new Map());
      groups.get(key).set(expert.id, expert);
    }
  }
  // 只继承一个最具体的目录；同长度的不同目录保持确定顺序，不合并成员。
  const key = [...groups.keys()].sort((a, b) => b.length - a.length || (a < b ? -1 : +(a > b)))[0] || "";
  const group = groups.get(key);
  return { key, experts: group ? [...group.keys()].sort().map(id => group.get(id)) : [] };
}

// 跟随项目与明确关闭不同：不留下显式会话覆盖。
export function followProject(dataRoot, sessionId) {
  if (!sessionId) throw new Error("请先选择会话");
  const file = sessionFile(dataRoot, sessionId);
  backupLegacy(dataRoot, file);
  fs.rmSync(file, { force: true });
}

export function resolveExpert(pluginRoot, dataRoot, sessionId, options = {}) {
  const state = sessionId ? readSessionState(dataRoot, sessionId) : {};
  const { ids, mode: selectionMode } = sessionSelection(state);
  let projectPath = options.projectPath || options.cwd || "";
  for (const lookup of [options.resolveProjectPath, options.projectPathLookup]) {
    if (projectPath || !sessionId || !lookup) continue;
    try { projectPath = lookup(sessionId) || ""; } catch { /* 项目元数据不可用 */ }
  }
  const all = projectPath || ids.length ? listExperts(pluginRoot, dataRoot) : [];
  const { key: projectDefaultKey, experts: projectDefaults } = matchExpertsForProject(all, projectPath);
  const projectDefaultExpertIds = projectDefaults.map(expert => expert.id);
  const experts = [], missingIds = [];
  const explicit = selectionMode !== "auto";
  if (sessionId && !explicit) experts.push(...projectDefaults);
  if (ids.length) {
    const byId = new Map(all.map(expert => [expert.id, expert]));
    for (const id of ids) {
      const member = byId.get(id);
      if (member) experts.push(member);
      else missingIds.push(id);
    }
  }
  const mode = !explicit && experts.length > 1 ? "team" : selectionMode;
  const expert = mode === "team" ? null : experts[0] || null;
  return {
    expert, experts, teamIds: mode === "team" ? (explicit ? ids : projectDefaultExpertIds) : [],
    missingIds, mode, explicit, projectPath, projectDefaultKey, projectDefaultExpertIds,
  };
}

export function getSessionExpert(pluginRoot, dataRoot, sessionId, options = {}) {
  return resolveExpert(pluginRoot, dataRoot, sessionId, options).expert;
}

export function isSessionExplicit(dataRoot, sessionId) {
  if (!sessionId) return false;
  return sessionSelection(readSessionState(dataRoot, sessionId)).mode !== "auto";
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
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const { ids, mode } = sessionSelection(raw);
    if (!ids.length) continue;
    out.push({
      sessionId: toText(raw.sessionId) || file.replace(/\.json$/, ""),
      ...(mode === "team" ? { expertIds: ids } : { expertId: ids[0], expertName: toText(raw.expertName) }),
      activatedAt: toText(raw.activatedAt),
    });
  }
  return out;
}

export function listSessionAssignments(dataRoot) {
  const map = Object.create(null);
  for (const state of listSessionStates(dataRoot)) {
    for (const key of sessionSelection(state).ids) {
      if (!map[key]) map[key] = [];
      if (!map[key].includes(state.sessionId)) map[key].push(state.sessionId);
    }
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
