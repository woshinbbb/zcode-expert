// 快选偏好和编辑草稿不修改专家的 updatedAt，避免改变同路径下的默认专家。
import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from './expert-store.mjs';

function read(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw new Error(`本地文件不可读：${path.basename(file)}，未覆盖原内容`);
  }
}

export function preferences(root) {
  const { favorites = [], recent = [] } = read(path.join(root, 'picker.json'), {});
  return { favorites, recent };
}

export function rememberChoice(root, id) {
  const pref = preferences(root);
  const ids = Array.isArray(id) ? id : [id];
  pref.recent = [...new Set([...ids, ...pref.recent])].slice(0, 8);
  writeJsonAtomic(path.join(root, 'picker.json'), pref);
}

export function favorite(root, id, enabled) {
  const pref = preferences(root);
  pref.favorites = pref.favorites.filter(x => x !== id);
  if (enabled) pref.favorites.unshift(id);
  writeJsonAtomic(path.join(root, 'picker.json'), pref);
  return pref;
}

export function forgetChoice(root, id) {
  const pref = preferences(root);
  for (const key of ['favorites', 'recent']) pref[key] = pref[key].filter(x => x !== id);
  writeJsonAtomic(path.join(root, 'picker.json'), pref);
}

function draftPath(root, key) {
  if (!/^[a-zA-Z0-9-]{8,80}$/.test(key)) throw new Error('草稿标识无效');
  return path.join(root, 'drafts', `${key}.json`);
}

export function listDrafts(root) {
  const dir = path.join(root, 'drafts');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(name => /^[a-zA-Z0-9-]{8,80}\.json$/.test(name)).map(name => {
    const key = name.slice(0, -5);
    try {
      const { draft, revision } = loadDraft(root, key);
      return { key, revision, name: draft.name || '未命名专家' };
    } catch { return { key, name: '草稿无法读取', invalid: true }; }
  }).sort((a, b) => b.revision - a.revision);
}

export function loadDraft(root, key) {
  const record = read(draftPath(root, key), null);
  if (!record?.draft) throw new Error('草稿已被保存或移除，请刷新');
  return record;
}

export function saveDraft(root, key, revision, draft) {
  const file = draftPath(root, key);
  const current = read(file, null);
  if ((current?.revision ?? 0) !== revision) throw new Error('此草稿已在其他窗口变化，请另存或刷新');
  if (draft === null) {
    fs.rmSync(file, { force: true });
    return { revision: 0 };
  }
  // 仅持久化编辑表单，不保存对话、运行参数、导入原文或记忆候选。
  const fields = ['id','name','description','rulesText','persona','skills','mcpServers','mcpTools','tasks',
    'allowAllMcp','allowAllSkills','restrictCustomOnly','projectPaths','boundSessionIds','baseBindings',
    'editingId','expectedRevision','review','extraSkills','extraServers','extraTools','extraProject','color'];
  const clean = Object.fromEntries(fields.filter(k => Object.hasOwn(draft, k)).map(k => [k, draft[k]]));
  const text = JSON.stringify(clean);
  if (Buffer.byteLength(text) > 512 * 1024) throw new Error('草稿超过 512 KB，只保留在当前窗口');
  if (/(?:-----BEGIN [^\n]*PRIVATE KEY|\bBearer\s+\S{8,}|\b(?:api[_-]?key|password|token|secret)\s*[:=]\s*\S+)/i.test(text)) {
    throw new Error('可能包含凭据，已暂停草稿落盘，请移除敏感内容');
  }
  const next = Math.max(Date.now(), revision + 1);
  writeJsonAtomic(file, { revision: next, draft: clean });
  return { revision: next };
}
