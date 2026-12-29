// 集中处理编辑器的并发检查、权限互斥和绑定差量。只在扩展宿主中调用。
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  builtinExpertIds, followProject, listExperts, readSessionState, safeSessionId,
  saveUserExpert, setSessionExpert, slugify, writeJsonAtomic,
} from './expert-store.mjs';
import { parseMcpToolName } from "./expert-policy.mjs";
import { sanitizeMcpNamePart } from './expert-sources.mjs';

export function bindingValue(root, sid) {
  const state = readSessionState(root, sid);
  return state.expertId || (state.explicit || Object.hasOwn(state, 'expertId') ? null : '');
}

function checkPolicy(raw, old) {
  const servers = raw.mcpServers || [];
  const tools = raw.mcpTools || [];
  const unchanged = ['mcpServers', 'mcpTools'].every(k =>
    JSON.stringify([...(raw[k] || [])].sort()) === JSON.stringify([...(old?.[k] || [])].sort()));
  if (unchanged && !!old?.allowAllMcp === !!raw.allowAllMcp) return;
  if (servers.some(s => s === '*' || s.startsWith('mcp__'))) throw new Error('服务器只填名称，单项授权请填完整工具 ID');
  if (raw.allowAllMcp && (servers.length || tools.length)) throw new Error('全局放行与指定授权不能同时使用');
  for (const id of tools) {
    if (!parseMcpToolName(id)) throw new Error(`无效的完整 MCP 工具 ID：${id}`);
    if (servers.some(s => id.toLowerCase().startsWith(`mcp__${sanitizeMcpNamePart(s).toLowerCase()}__`))) {
      throw new Error(`请先移除对应的整台服务授权：${id}`);
    }
  }
}

function validateChanges(dataRoot, changes) {
  const seen = new Set();
  for (const { sessionId, previous, bind } of changes) {
    if (!sessionId || safeSessionId(sessionId) !== sessionId || typeof bind !== 'boolean' || seen.has(sessionId)) {
      throw new Error('会话变更无效，请刷新后重试');
    }
    seen.add(sessionId);
    if (bindingValue(dataRoot, sessionId) !== previous) throw new Error(`会话 ${sessionId} 的绑定已变化，请刷新后核对`);
  }
}

export function commitEdit(pluginRoot, dataRoot, { expert, editingId = '', expectedRevision, changes = [] }) {
  const id = expert.id?.trim() || slugify(expert.name) || `expert-${randomUUID().slice(0, 12)}`;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)) throw new Error('ID 请使用字母或数字开头，最多 64 位，可含 . - _');
  const same = x => x.toLowerCase() === id.toLowerCase();
  const old = listExperts(pluginRoot, dataRoot).find(item => same(item.id));
  if (builtinExpertIds(pluginRoot).some(same)) throw new Error('不能覆盖内置专家，请更换 ID');
  const target = path.join(dataRoot, 'experts', `${id}.json`);
  if (!editingId && (old || fs.existsSync(target))) throw new Error('已有相同 ID，请另选 ID');
  if (editingId && (id !== editingId || old?.id !== id || old.updatedAt !== expectedRevision)) {
    throw new Error('专家已被删除或在其他窗口修改。请保留草稿另存，或放弃后重新打开');
  }
  checkPolicy(expert, old);
  validateChanges(dataRoot, changes);
  for (const change of changes) {
    if (!change.bind && change.previous !== id) throw new Error('不能移除其他专家的绑定');
  }
  // 先验证全部变更再写；某个会话写入失败时，恢复已写入的文件。
  const originals = new Map();
  function record(file) {
    if (fs.existsSync(file)) {
      const content = JSON.parse(fs.readFileSync(file, 'utf8'));
      originals.set(file, content);
    } else originals.set(file, null);
  }
  record(target);
  const saved = saveUserExpert(dataRoot, { ...expert, id });
  try {
    for (const { sessionId, bind } of changes) {
      record(path.join(dataRoot, 'sessions', `${sessionId}.json`));
      if (bind) setSessionExpert(pluginRoot, dataRoot, sessionId, id);
      else followProject(dataRoot, sessionId);
    }
    return saved;
  } catch (error) {
    for (const [file, value] of originals) {
      if (value === null) fs.rmSync(file, { force: true });
      else writeJsonAtomic(file, value);
    }
    throw error;
  }
}
