// 集中处理编辑器的并发检查、权限互斥和绑定差量。只在扩展宿主中调用。
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  builtinExpertIds, followProject, listExperts, readSessionState, safeSessionId,
  saveUserExpert, sessionSelection, setSessionExperts, slugify, withFileRollback,
} from './expert-store.mjs';
import { parseMcpToolName } from "./expert-policy.mjs";
import { sanitizeMcpNamePart } from './expert-sources.mjs';

// 旧草稿的单选、关闭和跟随项目值保持不变；团队顺序也是冲突检查的一部分。
function readBinding(root, sid) {
  const { ids, mode } = sessionSelection(readSessionState(root, sid));
  const value = mode === 'team' ? JSON.stringify(ids) : ids[0] || (mode === 'off' ? null : '');
  return { ids, value };
}

export function bindingValue(root, sid) {
  return readBinding(root, sid).value;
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

function validateChanges(dataRoot, changes, id) {
  if (!Array.isArray(changes)) throw new Error('会话变更无效，请刷新后重试');
  const seen = new Set();
  const updates = [];
  for (const change of changes) {
    const { sessionId, previous, bind } = change || {};
    if (!sessionId || safeSessionId(sessionId) !== sessionId || typeof bind !== 'boolean' || seen.has(sessionId)) {
      throw new Error('会话变更无效，请刷新后重试');
    }
    seen.add(sessionId);
    const { ids, value } = readBinding(dataRoot, sessionId);
    if (value !== previous) throw new Error(`会话 ${sessionId} 的绑定已变化，请刷新后核对`);
    if (!bind && !ids.includes(id)) throw new Error('不能移除其他专家的绑定');
    if (bind && ids.includes(id)) continue;
    updates.push({ sessionId, previous, members: bind ? [...ids, id] : ids.filter(member => member !== id) });
  }
  return updates;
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
  const updates = validateChanges(dataRoot, changes, id);
  return withFileRollback(change => {
    const saved = change(target, () => saveUserExpert(dataRoot, { ...expert, id }));
    for (const { sessionId, previous, members } of updates) {
      change(path.join(dataRoot, 'sessions', `${sessionId}.json`), () => {
        // 前面可能已经写了多个会话，落盘前再次核对该会话的完整快照。
        if (bindingValue(dataRoot, sessionId) !== previous) throw new Error(`会话 ${sessionId} 的绑定已变化，请刷新后核对`);
        if (members.length) setSessionExperts(pluginRoot, dataRoot, sessionId, members);
        else followProject(dataRoot, sessionId);
      });
    }
    return saved;
  });
}
