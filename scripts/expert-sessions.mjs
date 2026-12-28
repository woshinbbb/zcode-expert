// Read-only helpers for session titles and recent-session discovery.
// workbench.visibleSessions() only exposes sessionId/workspace/focus flags, so titles
// are read from ZCode's local SQLite session table. The extension view still works
// without titles (it falls back to a short session id), so every read is best effort.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

function dbPath(env = process.env) {
  const explicit = env.ZCODE_SESSION_DB_PATH || env.ZCODE_SESSION_DB;
  if (explicit && String(explicit).trim()) return String(explicit).trim();
  return path.join(os.homedir(), ".zcode", "cli", "db", "db.sqlite");
}

function projectDbPath(env = process.env) {
  const explicit = env.ZCODE_TASKS_DB_PATH || env.ZCODE_PROJECT_DB_PATH;
  if (explicit && String(explicit).trim()) return String(explicit).trim();
  return path.join(os.homedir(), ".zcode", "v2", "tasks-index.sqlite");
}

let cachedDb = null;
let cachedDbPath = "";
let cachedDbMtime = 0;

let cachedProjectDb = null;
let cachedProjectDbPath = "";
let cachedProjectDbMtime = 0;

function openDb() {
  const p = dbPath();
  let stat = null;
  try {
    stat = require("node:fs").statSync(p);
  } catch {
    return null;
  }
  if (cachedDb && cachedDbPath === p && cachedDbMtime === stat.mtimeMs) return cachedDb;
  try {
    cachedDb?.close?.();
  } catch {
    /* ignore */
  }
  cachedDb = null;
  cachedDbPath = p;
  cachedDbMtime = stat.mtimeMs;
  try {
    const { DatabaseSync } = require("node:sqlite");
    cachedDb = new DatabaseSync(p, { readOnly: true });
    return cachedDb;
  } catch {
    return null;
  }
}

function openProjectDb() {
  const p = projectDbPath();
  let stat = null;
  try {
    stat = require("node:fs").statSync(p);
  } catch {
    return null;
  }
  if (cachedProjectDb && cachedProjectDbPath === p && cachedProjectDbMtime === stat.mtimeMs) {
    return cachedProjectDb;
  }
  try {
    cachedProjectDb?.close?.();
  } catch {
    /* ignore */
  }
  cachedProjectDb = null;
  cachedProjectDbPath = p;
  cachedProjectDbMtime = stat.mtimeMs;
  try {
    const { DatabaseSync } = require("node:sqlite");
    cachedProjectDb = new DatabaseSync(p, { readOnly: true });
    return cachedProjectDb;
  } catch {
    return null;
  }
}

function normalizePathKey(p) {
  return String(p || "").replace(/\\/g, "/").replace(/\/+$/, "");
}

/**
 * Resolve ZCode project display names from the local tasks-index database.
 * Returns a map: rootPath -> project name. Best effort; empty map on failure.
 */
export function readProjectNamesByRoot() {
  const db = openProjectDb();
  const out = {};
  if (!db) return out;
  try {
    const rows = db
      .prepare(
        `select p.name as name, r.root_path as root_path
         from projects p join project_roots r on r.project_id = p.project_id
         where p.deleted = 0`,
      )
      .all();
    for (const row of rows || []) {
      const key = normalizePathKey(row.root_path);
      const name = typeof row.name === "string" ? row.name.trim() : "";
      if (key && name && !out[key]) out[key] = name;
    }
  } catch {
    /* schema may vary between ZCode versions */
  }
  return out;
}

function projectNameForPath(rootPath, cache) {
  const key = normalizePathKey(rootPath);
  if (!key) return "";
  if (cache && cache[key]) return cache[key];
  // Prefer longest matching project root (projects may contain nested roots)
  let best = "";
  let bestLen = -1;
  for (const [root, name] of Object.entries(cache || {})) {
    if (key === root || key.startsWith(root + "/")) {
      if (root.length > bestLen) {
        best = name;
        bestLen = root.length;
      }
    }
  }
  return best || projectNameFromPath(rootPath);
}

/**
 * List known ZCode projects with their root folders (for the project-folder binding UI).
 * Best effort: returns [] when the tasks index database is unavailable.
 */
export function listProjects() {
  const db = openProjectDb();
  if (!db) return [];
  try {
    const rows = db
      .prepare(
        `select p.project_id as project_id, p.name as name, r.root_path as root_path,
                r.is_primary as is_primary
         from projects p join project_roots r on r.project_id = p.project_id
         where p.deleted = 0
         order by p.updated_at desc, p.position asc, r.is_primary desc, r.position asc`,
      )
      .all();
    const out = [];
    const seen = new Set();
    for (const row of rows || []) {
      const rootPath = normalizePathKey(row.root_path);
      const name = typeof row.name === "string" ? row.name.trim() : "";
      if (!rootPath) continue;
      const key = `${rootPath.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        projectId: String(row.project_id || ""),
        name: name || projectNameFromPath(rootPath),
        rootPath,
        isPrimary: !!row.is_primary,
      });
    }
    return out;
  } catch {
    /* schema may vary between ZCode versions */
    return [];
  }
}

/** Project folder recorded for a session (owner_project_path, falling back to directory). */
export function sessionProjectPath(sessionId) {
  const id = String(sessionId || "").trim();
  if (!id) return "";
  const db = openDb();
  if (!db) return "";
  try {
    const row = db
      .prepare("select owner_project_path, directory from session where id = ?")
      .get(id);
    if (!row) return "";
    const projectPath =
      typeof row.owner_project_path === "string" && row.owner_project_path.trim()
        ? row.owner_project_path.trim()
        : typeof row.directory === "string"
          ? row.directory.trim()
          : "";
    return projectPath;
  } catch {
    return "";
  }
}

function rowTitle(row) {
  const value = row?.title;
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Read titles + workspace info for the given session IDs.
 * Returns a map: sessionId -> {title, directory, timeUpdated, parentId, taskType}.
 */
export function readSessionTitles(sessionIds) {
  const ids = [...new Set((sessionIds || []).map((x) => String(x || "").trim()).filter(Boolean))];
  const out = {};
  if (ids.length === 0) return out;
  const db = openDb();
  if (!db) return out;
  try {
    const projectNames = readProjectNamesByRoot();
    const placeholders = ids.map(() => "?").join(",");
    const rows = db
      .prepare(
        `select id, title, directory, owner_project_path, time_updated, parent_id, task_type, time_archived, time_deleted
         from session where id in (${placeholders})`,
      )
      .all(...ids);
    for (const row of rows || []) {
      const id = String(row.id || "").trim();
      if (!id) continue;
      const projectPath = typeof row.owner_project_path === "string" && row.owner_project_path.trim()
        ? row.owner_project_path.trim()
        : (typeof row.directory === "string" ? row.directory : "");
      out[id] = {
        title: rowTitle(row),
        directory: typeof row.directory === "string" ? row.directory : "",
        projectPath,
        projectName: projectNameForPath(projectPath, projectNames),
        timeUpdated: Number(row.time_updated) || 0,
        parentId: row.parent_id ? String(row.parent_id) : "",
        taskType: typeof row.task_type === "string" ? row.task_type : "",
        archived: row.time_archived != null,
        deleted: row.time_deleted != null,
      };
    }
  } catch {
    /* schema may vary between ZCode versions */
  }
  return out;
}

/**
 * List recent top-level interactive sessions (used to let users pick sessions for an expert).
 */
export function listRecentSessions(limit = 80) {
  const db = openDb();
  if (!db) return [];
  try {
    const projectNames = readProjectNamesByRoot();
    const rows = db
      .prepare(
        `select id, title, directory, owner_project_path, time_updated, parent_id, task_type
         from session
         where time_deleted is null
           and (parent_id is null or parent_id = '')
           and (task_type is null or task_type = 'interactive')
         order by time_updated desc
         limit ?`,
      )
      .all(Math.max(1, Math.min(500, Number(limit) || 80)));
    return (rows || []).map((row) => {
      const projectPath = typeof row.owner_project_path === "string" && row.owner_project_path.trim()
        ? row.owner_project_path.trim()
        : (typeof row.directory === "string" ? row.directory : "");
      return {
        sessionId: String(row.id || "").trim(),
        title: rowTitle(row),
        directory: typeof row.directory === "string" ? row.directory : "",
        projectPath,
        projectName: projectNameForPath(projectPath, projectNames),
        workspacePath: typeof row.directory === "string" ? row.directory : "",
      focused: false,
      isDraft: false,
        archived: false,
        unlisted: true,
        updatedAt: Number(row.time_updated) || 0,
      };
    });
  } catch {
    return [];
  }
}


/** Last path segment, matching ZCode's sidebar project label. */
export function projectNameFromPath(p) {
  const cleaned = String(p || "").replace(/\\/g, "/").replace(/\/+$/, "");
  const parts = cleaned.split("/").filter(Boolean);
  return parts[parts.length - 1] || cleaned || "";
}
