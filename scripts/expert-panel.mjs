// 面板只提交明确的目标和修改项。项目路径和生效专家必须在宿主侧重新解析。
import { listExperts } from './expert-store.mjs';
import { createPolicy } from './expert-policy.mjs';
import { favorite, loadDraft, saveDraft } from './expert-preferences.mjs';
import { deleteMemory, listMemories, saveMemory, MEMORY_LIMITS, renderTask } from './expert-features.mjs';
import { capturePrompt, createCapture, exportPackage, importPackage, parseCandidate } from './expert-transfer.mjs';

const string = { type: 'string' };
const object = { type: 'object' };
function tool(description, properties, run) {
  return { description, inputSchema: { type: 'object', properties, required: Object.keys(properties) }, run };
}

export function panelTools({ ctx, pluginRoot, dataRoot, target }) {
  const capture = createCapture(ctx);
  const selected = { sessionId: string, expertId: string, projectPath: string };
  const definition = id => {
    const expert = listExperts(pluginRoot, dataRoot).find(ex => ex.id === id);
    if (!expert) throw new Error('专家已不存在，请刷新');
    return expert;
  };

  function selectedExpert(state, args) {
    if (state.projectPath !== args.projectPath || state.missingIds?.length) return null;
    if (state.mode === 'team') return state.experts.find(e => e.id === args.expertId) || null;
    return state.expert?.id === args.expertId ? state.expert : null;
  }

  async function active(args) {
    const state = await target(args.sessionId);
    const expert = selectedExpert(state, args);
    if (!expert) throw new Error('项目或专家已切换，请刷新后重试');
    return { ...state, expert };
  }

  function captureTarget(state, args) {
    if (!state.focused || state.projectPath !== args.projectPath) return false;
    if (args.expertId) return !!selectedExpert(state, args);
    return args.kind === 'expert' && !state.expert && state.mode !== 'team';
  }

  return {
    'favorite': tool('收藏或取消收藏', { expertId: string, enabled: { type: 'boolean' } },
      args => favorite(dataRoot, definition(args.expertId).id, args.enabled)),
    'load-draft': tool('打开编辑草稿', { key: string }, args => loadDraft(dataRoot, args.key)),
    'write-draft': tool('保存或放弃编辑草稿', { key: string, revision: { type: 'integer' }, draft: { anyOf: [object, { type: 'null' }] } },
      args => saveDraft(dataRoot, args.key, args.revision, args.draft)),
    'memories': tool('列出当前专家适用的记忆', selected, async args => {
      const { expert, projectPath } = await active(args);
      return { items: listMemories(dataRoot, expert.id, projectPath), limits: MEMORY_LIMITS };
    }),
    'save-memory': tool('保存一条已确认的记忆', { ...selected, memory: object }, async args => {
      const { expert, projectPath } = await active(args);
      return { item: saveMemory(dataRoot, expert.id, projectPath, args.memory) };
    }),
    'remove-memory': tool('移除指定记忆', { ...selected, id: string, updatedAt: string }, async args => {
      const { expert, projectPath } = await active(args);
      deleteMemory(dataRoot, expert.id, projectPath, args.id, args.updatedAt);
      return { ok: true };
    }),
    'preview-task': tool('复核当前专家和任务依赖，只生成预览', {
      ...selected, updatedAt: string, taskId: string, values: object,
    }, async args => {
      const { expert, projectPath } = await active(args);
      if (expert.updatedAt !== args.updatedAt) throw new Error('任务已更新，请刷新并重新选择');
      const policy = createPolicy(expert, dataRoot, projectPath);
      const text = renderTask(expert, args.taskId, args.values, policy);
      const params = { ...args.values, $expert: expert.id, $revision: expert.updatedAt };
      return { text, command: `/expert-run ${args.taskId} ${JSON.stringify(params)}` };
    }),
    'export-package': tool('导出可分享的专家定义', { expertId: string }, args => ({ text: exportPackage(definition(args.expertId)) })),
    'import-package': tool('校验分享包，不保存、不授权', { text: string }, args => importPackage(args.text)),
    'parse-candidate': tool('校验会话提炼候选', { text: string, kind: string }, args => parseCandidate(args.text, args.kind)),
    'capture-prompt': tool('预览提炼指令', { kind: string }, args => ({ prompt: capturePrompt(args.kind) })),
    'start-capture': tool('用户确认后，仅向当前聚焦会话发起一次提炼', {
      ...selected, kind: string, confirmed: { type: 'boolean' },
    }, async args => {
      if (args.confirmed !== true || !['expert', 'memory'].includes(args.kind)) throw new Error('请确认本次提炼');
      const state = await target(args.sessionId);
      if (!captureTarget(state, args)) throw new Error('目标已改变，请切回原会话再提炼');
      if (!ctx.grants?.request) throw new Error('当前宿主不支持会话授权，请使用手工提炼');
      const { granted } = await ctx.grants.request();
      if (!granted.includes('sessions.write')) throw new Error('未获得会话读写权限，未发送。可使用手工提炼');
      const now = await target(args.sessionId);
      if (!captureTarget(now, args) || now.mode !== state.mode || now.explicit !== state.explicit ||
          (!now.explicit && now.projectDefaultKey !== state.projectDefaultKey) ||
          JSON.stringify(now.experts?.map(e => e.id)) !== JSON.stringify(state.experts?.map(e => e.id))) {
        throw new Error('授权期间目标已变化，未发送');
      }
      return capture.start(args.sessionId, args.kind);
    }),
    'poll-capture': tool('检查指定提炼请求，不重发', { sessionId: string, token: string },
      args => capture.poll(args.sessionId, args.token)),
  };
}
