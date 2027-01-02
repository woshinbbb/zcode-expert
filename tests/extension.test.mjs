import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// 先隔离整个测试进程，再加载扩展（包括所有间接依赖）。空 .git 截断工作区配置的向上查找。
const root = fs.mkdtempSync(path.join(os.tmpdir(), "expert-extension-"));
const home = path.join(root, "home");
const workspace = path.join(root, "workspace");
const child = path.join(workspace, "child");
const plugin = path.join(root, "plugin");
const cwd = process.cwd();
const env = {
  HOME: home, USERPROFILE: home, ZCODE_PLUGIN_ROOT: plugin, ZCODE_PLUGIN_DATA: path.join(root, "data"),
  ZCODE_SESSION_DB_PATH: path.join(home, "no-sessions.sqlite"), ZCODE_TASKS_DB_PATH: path.join(home, "no-tasks.sqlite"),
};
const original = new Map(Object.keys(env).map(key => [key, process.env[key]]));
after(() => {
  process.chdir(cwd);
  for (const [key, value] of original) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(root, { force: true, recursive: true });
});
Object.assign(process.env, env);
for (const dir of [home, child, path.join(workspace, ".git"), path.join(plugin, "experts"), env.ZCODE_PLUGIN_DATA]) {
  fs.mkdirSync(dir, { recursive: true });
}
process.chdir(workspace);
assert.equal(os.homedir(), home);
fs.writeFileSync(path.join(workspace, "zcode.json"), JSON.stringify({ mcp: { servers: { pts: {} } } }));
fs.writeFileSync(path.join(plugin, "experts", "guide.json"), JSON.stringify({
  id: "guide", name: "内置指导", persona: "指导员", rules: ["先说明前提"],
}));
const { activate } = await import("../dist/extension.mjs");

const newProfile = () => fs.mkdtempSync(path.join(env.ZCODE_PLUGIN_DATA, "profile-"));
beforeEach(() => { process.env.ZCODE_PLUGIN_DATA = newProfile(); });
const A = "sess_alpha", B = "sess_beta";
const query = "mcp__pts__query", review = "mcp__pts__review";
const weekly = {
  id: "weekly", name: "周汇总", parameters: [{ name: "项目", required: true }],
  steps: ["汇总 {{项目}} 的工时"], output: "按天列出", mcpTools: [query],
};
const analyst = {
  id: "analyst", name: "统计助手", persona: "统计工时", rules: ["按项目分组"],
  projectPaths: [workspace], mcpTools: [query], tasks: [weekly],
};
const selected = state => ({
  sessionId: state.activeSessionId, expertId: state.activeExpert?.id || "", projectPath: state.projectPath,
});

// 每个窗口独立注册并激活。只通过宿主的工具/命令接口操作，窗口之间仅共享磁盘数据。
async function host(t, dataPath = process.env.ZCODE_PLUGIN_DATA) {
  const views = new Map(), commands = new Map(), chips = new Map();
  const opened = [], sessionCalls = [];
  const sessions = [
    { sessionId: A, focused: true, workspace: { workspacePath: child } },
    { sessionId: B, focused: false, workspace: { workspacePath: workspace } },
  ];
  let onChange;
  const ctx = {
    extension: { path: plugin, dataPath },
    views: {
      register: (id, view) => views.set(id, view),
      async open(id, target) { opened.push({ id, target }); },
    },
    slots: { async update(id, patch, scope) { chips.set(scope.sessionId, { id, ...patch }); } },
    commands: { register: (id, run) => commands.set(id, run) },
    workbench: {
      async visibleSessions() { return structuredClone(sessions); },
      onDidChange(fn) { onChange = fn; return { dispose() { onChange = undefined; } }; },
    },
    grants: { request: t.mock.fn(async () => ({ granted: [] })) },
    sessions: Object.fromEntries(["readSession", "sendToSession", "waitSessions"].map(name => [name, async () => {
      sessionCalls.push(name);
      throw new Error("这些操作均不应访问会话正文或发送消息");
    }])),
  };
  const extension = activate(ctx);
  t.after(() => {
    extension.dispose();
    assert.deepEqual(sessionCalls, []);
  });
  await setImmediate(); // activate 的首次异步状态刷新
  function focus(id) {
    for (const s of sessions) s.focused = s.sessionId === id;
    onChange({ sessions: structuredClone(sessions) });
  }
  async function call(name, args = {}, viewId = "experts") {
    const tool = views.get(viewId)?.tools[name];
    assert.ok(tool, `未注册 ${viewId}/${name}`);
    return structuredClone(await tool.run(structuredClone(args), { view: { viewId } }));
  }
  const command = (name, sessionId, args = {}) => {
    const session = sessions.find(s => s.sessionId === sessionId);
    const scope = session ? { kind: "session", sessionId, workspace: session.workspace } : { kind: "app" };
    return commands.get(name)({ scope, args });
  };
  const state = sessionId => call("get-state", sessionId ? { sessionId } : {});
  const use = (sessionId, expertId) => call("use-expert", { sessionId, expertId });
  const save = async (expert, options = {}) => (await call("save-expert", { expert, ...options })).expert;
  const edit = (base, patch, changes = []) => save({ ...base, ...patch }, {
    editingId: base.id, expectedRevision: base.updatedAt, changes,
  });
  return { ctx, chips, opened, focus, command, call, state, use, save, edit };
}

test("项目默认按最长路径匹配；指定、关闭、重开和恢复只影响目标会话及对应状态栏", async t => {
  const h = await host(t);
  assert.equal((await h.state()).activeExpert, null);
  await h.save({ id: "sub", name: "子项目", projectPaths: [child] });
  await h.save(analyst);
  const initial = await h.state();
  assert.equal(initial.mode, "auto");
  assert.equal(initial.activeExpert.id, "sub");
  assert.equal(initial.activeExplicit, false);
  assert.equal((await h.state(B)).activeExpert.id, analyst.id);
  assert.equal(h.chips.get(A).id, "expert-status");
  assert.match(h.chips.get(A).tooltip, /跟随项目.*子项目/);
  await h.use(A, "guide");
  const manual = await h.state(A);
  assert.equal(manual.mode, "manual");
  assert.equal(manual.activeExpert.id, "guide");
  assert.deepEqual(manual.projectDefaultExpertIds, ["sub"]);
  assert.match(h.chips.get(A).tooltip, /指定专家.*内置指导/);
  await h.call("clear-expert", { sessionId: A });
  assert.match(h.chips.get(A).text, /已关闭/);
  const reopened = await host(t);
  const off = await reopened.state(A);
  assert.equal(off.mode, "off");
  assert.equal(off.activeExpert, null);
  assert.equal(off.activeExplicit, true);
  assert.deepEqual(off.bindingValues, { [A]: null, [B]: "" });
  await reopened.call("follow-project", { sessionId: A });
  const restored = await reopened.state();
  assert.equal(restored.mode, "auto");
  assert.equal(restored.activeExpert.id, "sub");
  assert.equal(restored.bindingValues[A], "");
  assert.match(reopened.chips.get(B).tooltip, /跟随项目.*统计助手/);
});

test("项目团队在快选中可见，但不会计入显式会话绑定", async t => {
  const h = await host(t);
  await h.save({ id: "b", name: "乙", projectPaths: [child] });
  await h.save({ id: "a", name: "甲", projectPaths: [child] });
  await h.save(analyst);
  const state = await h.state(A);
  assert.equal(state.mode, "team");
  assert.equal(state.activeExplicit, false);
  assert.equal(state.activeExpert, null);
  assert.deepEqual(state.teamIds, ["a", "b"]);
  assert.deepEqual(state.projectDefaultExpertIds, ["a", "b"]);
  assert.deepEqual(state.loadedIds, []);
  assert.equal(state.activePolicy, "");
  assert.equal(state.bindingValues[A], "");
  assert.deepEqual(state.experts.find(e => e.id === "a").boundSessionIds, []);
  assert.match(h.chips.get(A).text, /专家组：2 位/);
  assert.match(h.chips.get(A).tooltip, /跟随项目.*按需加载.*甲、乙/);
  assert.equal((await h.state(B)).activeExpert.id, analyst.id);
  await h.use(A, "b");
  assert.equal((await h.state(A)).activeExplicit, true);
  await h.call("follow-project", { sessionId: A });
  assert.deepEqual((await h.state(A)).teamIds, ["a", "b"]);
  assert.equal((await h.state(A)).activeExplicit, false);
});

test("管理页查看另一会话不改变快选目标；焦点变化或丢失时拒绝过期操作", async t => {
  const h = await host(t);
  const picker = (name, args) => h.call(name, args, "expert-picker");
  const other = await h.state(B);
  assert.equal(other.activeSessionId, B);
  assert.equal(other.focusedSessionId, A);
  await h.command("expert-select", A);
  assert.deepEqual(h.opened, [{ id: "expert-picker", target: { sessionId: A } }]);
  const quick = await picker("get-state", { sessionId: B });
  assert.equal(quick.quick, true);
  assert.equal(quick.activeSessionId, A);
  await picker("use-expert", { sessionId: A, expertId: "guide" });
  h.focus(B);
  for (const name of ["clear-expert", "follow-project", "use-expert"]) {
    await assert.rejects(picker(name, { sessionId: A, expertId: "guide" }), /焦点/);
  }
  h.focus(null);
  assert.equal((await picker("get-state", { sessionId: A })).activeSessionId, null);
  await assert.rejects(picker("use-expert", { sessionId: B, expertId: "guide" }), /焦点/);
  assert.deepEqual((await h.state()).bindingValues, { [A]: "guide", [B]: "" });
});

test("两窗口异步提交同一修订：只接受一份，旧修订不能覆盖或删除新版本", async t => {
  const left = await host(t), right = await host(t);
  await left.save(analyst);
  const [a, b] = await Promise.all([left.state(), right.state()]);
  const results = await Promise.allSettled([
    left.edit(a.activeExpert, { name: "左窗口" }), right.edit(b.activeExpert, { name: "右窗口" }),
  ]);
  const saved = results.filter(r => r.status === "fulfilled");
  assert.equal(saved.length, 1);
  assert.match(results.find(r => r.status === "rejected").reason.message, /修改|变更|冲突/);
  assert.notEqual(saved[0].value.updatedAt, a.activeExpert.updatedAt);
  await assert.rejects(right.call("delete-expert", {
    expertId: analyst.id, expectedRevision: b.activeExpert.updatedAt,
  }), /变更/);
  assert.deepEqual((await right.state()).activeExpert, saved[0].value);
});

test("批量改绑先核对全部旧值；冲突不部分提交，差量解绑恢复项目且保留另一窗口的绑定", async t => {
  const h = await host(t), other = await host(t);
  await h.save(analyst);
  const owner = await h.save({ id: "owner", name: "手选" });
  await h.call("clear-expert", { sessionId: A });
  const { bindingValues } = await h.state();
  const changes = [A, B].map(sessionId => ({ sessionId, previous: bindingValues[sessionId], bind: true }));
  await other.use(B, "guide");
  await assert.rejects(h.edit(owner, { name: "不应写入" }, changes), /绑定已变化/);
  const failed = await h.state();
  assert.deepEqual(failed.bindingValues, { [A]: null, [B]: "guide" });
  assert.equal(failed.experts.find(x => x.id === owner.id).name, owner.name);
  await assert.rejects(h.edit(owner, {}, [{ sessionId: B, previous: "guide", bind: false }]), /其他专家/);
  const next = await h.edit(owner, {}, [changes[0]]);
  assert.deepEqual((await h.state()).bindingValues, { [A]: owner.id, [B]: "guide" });
  await h.edit(next, {}, [{ sessionId: A, previous: owner.id, bind: false }]);
  const state = await h.state();
  assert.equal(state.activeExpert.id, analyst.id);
  assert.deepEqual(state.bindingValues, { [A]: "", [B]: "guide" });
});

test("内置、自建、导入专家均可另存；副本编辑不抢绑定、不带记忆，重复及内置 ID 受保护", async t => {
  const h = await host(t);
  const source = await h.save(analyst);
  await h.use(A, source.id);
  await h.use(B, source.id);
  await h.call("save-memory", { ...selected(await h.state()), memory: { text: "原件的私有偏好" } });
  await h.call("favorite", { expertId: source.id, enabled: true });
  const pkg = await h.call("export-package", { expertId: source.id });
  const imported = await h.save((await h.call("import-package", pkg)).expert);
  const before = await h.state();
  for (const id of ["guide", source.id, imported.id]) {
    const base = before.experts.find(item => item.id === id);
    // 宿主的复制协议是用新 ID、空项目和无绑定变更另存，不提交 editingId。
    const copy = await h.save({ ...base, id: `copy-${id}`, name: `${base.name}副本`, projectPaths: [] });
    assert.equal(copy.builtin, false);
    assert.equal(copy.persona, base.persona);
    assert.deepEqual(copy.rules, base.rules);
    assert.deepEqual(copy.tasks, base.tasks);
    await h.edit(copy, { persona: "仅改副本" });
    const state = await h.state();
    assert.equal(state.experts.find(x => x.id === id).persona, base.persona);
    assert.deepEqual(state.experts.find(x => x.id === copy.id).boundSessionIds, []);
    assert.equal(state.activeExpert.id, source.id);
    assert.deepEqual(state.projectDefaultExpertIds, [source.id]);
    assert.deepEqual(state.bindingValues, before.bindingValues);
    assert.deepEqual(state.favorites, [source.id]);
    assert.deepEqual(state.recent, [source.id]);
  }
  await h.use(A, `copy-${source.id}`);
  assert.deepEqual((await h.call("memories", selected(await h.state()))).items, []);
  await assert.rejects(h.save({ ...analyst, id: "ANALYST" }), /相同 ID/);
  await assert.rejects(h.edit(source, { id: "renamed" }), /修改|ID/);
  await assert.rejects(h.save({ id: "bad id", name: "非法" }), /ID/);
  await h.call("delete-expert", { expertId: "guide" });
  await assert.rejects(h.save({ id: "GUIDE", name: "遮蔽内置" }), /内置/);
  assert.deepEqual((await h.state(B)).activeExpert, source);
});

test("草稿重开可恢复，过期写入和放弃均失败；草稿不修改生效配置或保存原始对话", async t => {
  const h = await host(t);
  const base = await h.save(analyst);
  const key = "draft-editor";
  const draft = {
    name: "未保存", editingId: base.id, expectedRevision: base.updatedAt, rulesText: "新规则",
    projectPaths: [child], mcpTools: [query, review], tasks: [weekly], boundSessionIds: [B], baseBindings: { [B]: "" },
  };
  const { revision } = await h.call("write-draft", { key, revision: 0, draft: { ...draft, transcript: "原始对话" } });
  await h.state(B);
  const reopened = await host(t);
  assert.deepEqual(await reopened.call("load-draft", { key }), { revision, draft });
  const newer = { ...draft, name: "另一窗口" };
  const next = await reopened.call("write-draft", { key, revision, draft: newer });
  for (const stale of [draft, null]) {
    await assert.rejects(h.call("write-draft", { key, revision, draft: stale }), /其他窗口/);
  }
  assert.deepEqual((await h.call("load-draft", { key })).draft, newer);
  assert.deepEqual((await h.state()).activeExpert, base);
  assert.equal((await h.state()).drafts[0].name, newer.name);
  await reopened.call("write-draft", { key, revision: next.revision, draft: null });
  await assert.rejects(h.call("load-draft", { key }), /移除/);
  assert.deepEqual((await h.state()).drafts, []);
});

test("收藏和最近使用跨窗口去重保序；自动匹配不计入，删除清理偏好并明确关闭", async t => {
  const h = await host(t);
  const base = await h.save(analyst);
  await h.call("favorite", { expertId: base.id, enabled: true });
  assert.deepEqual((await h.state()).recent, []);
  for (const id of [base.id, "guide", base.id]) await h.use(A, id);
  const next = await host(t);
  const state = await next.state();
  assert.deepEqual(state.favorites, [base.id]);
  assert.deepEqual(state.recent, [base.id, "guide"]);
  assert.equal(state.activeExpert.updatedAt, base.updatedAt);
  await next.call("delete-expert", { expertId: base.id, expectedRevision: base.updatedAt });
  const deleted = await h.state();
  assert.equal(deleted.mode, "off");
  assert.deepEqual(deleted.favorites, []);
  assert.deepEqual(deleted.recent, ["guide"]);
});

test("任务提及和预览均锁定会话、专家与修订；检查参数、精确权限和过期目标，不直接发送", async t => {
  const h = await host(t);
  const denied = { id: "audit", name: "审核", steps: ["核对工时"], mcpTools: [review] };
  const base = await h.save({ ...analyst, projectPaths: [child], tasks: [weekly, denied] });
  const state = await h.state();
  assert.match(state.activePolicy, /仅指定工具.*mcp__pts__query/);
  await assert.rejects(h.edit(base, { mcpServers: ["pts"] }), /整台/);
  await assert.rejects(h.edit(base, { allowAllMcp: true }), /全局/);
  const mentions = await h.command("expert-task", A, { query: "WEEK" });
  assert.deepEqual(mentions.map(item => item.id), [weekly.id]);
  assert.deepEqual(await h.command("expert-task", B), []);
  assert.deepEqual(await h.command("expert-task", null), []);
  const ref = { $expert: base.id, $revision: base.updatedAt };
  const params = text => {
    assert.match(text, /^\/expert-run weekly /);
    return JSON.parse(text.slice("/expert-run weekly ".length));
  };
  assert.deepEqual(params(mentions[0].insertText), { ...ref, 项目: "" });
  const args = { ...selected(state), updatedAt: base.updatedAt, taskId: weekly.id, values: { 项目: "示例" } };
  await assert.rejects(h.call("preview-task", { ...args, values: {} }), /必填.*项目/);
  await assert.rejects(h.call("preview-task", { ...args, taskId: denied.id, values: {} }), /mcp__pts__review/);
  const preview = await h.call("preview-task", args);
  assert.match(preview.text, /汇总 示例 的工时/);
  assert.deepEqual(params(preview.command), { ...ref, ...args.values });
  await h.edit(base, { tasks: [{ ...weekly, output: "改为表格" }] });
  await assert.rejects(h.call("preview-task", args), /已更新/);
  await h.use(A, "guide");
  await assert.rejects(h.call("preview-task", args), /已切换/);
  assert.deepEqual(await h.command("expert-task", A), []);
});

test("记忆由宿主复核项目与专家；仅跨项目项可共享，过期删除及切换后误写被拒绝", async t => {
  const h = await host(t);
  await h.save(analyst);
  const a = selected(await h.state(A)), b = selected(await h.state(B));
  const list = async target => (await h.call("memories", target)).items;
  const { item: local } = await h.call("save-memory", { ...a, memory: { text: "仅当前项目" } });
  const { item: shared } = await h.call("save-memory", { ...a, memory: { text: "该专家通用", scope: "expert" } });
  assert.deepEqual(await list(a), [local, shared]);
  assert.deepEqual(await list(b), [shared]);
  await assert.rejects(list({ ...a, projectPath: b.projectPath }), /已切换/);
  const { item: changed } = await h.call("save-memory", { ...a, memory: { ...local, enabled: false } });
  await assert.rejects(h.call("remove-memory", { ...a, id: local.id, updatedAt: local.updatedAt }), /冲突/);
  await h.call("remove-memory", { ...a, id: changed.id, updatedAt: changed.updatedAt });
  await h.use(A, "guide");
  await assert.rejects(h.call("save-memory", { ...a, memory: { text: "误写" } }), /已切换/);
  assert.deepEqual(await list(selected(await h.state(A))), []);
  await h.call("follow-project", { sessionId: A });
  assert.deepEqual(await list(a), [shared]);
});

test("分享包可跨空白环境预检，保留模板与待核对依赖，不传私有数据、不自动保存或绑定", async t => {
  const source = await host(t);
  await source.save({ ...analyst, allowAllSkills: true });
  await source.use(A, analyst.id);
  await source.call("save-memory", { ...selected(await source.state()), memory: { text: "项目私记" } });
  const { text } = await source.call("export-package", { expertId: analyst.id });
  assert.doesNotMatch(text, /项目私记|sess_alpha|projectPaths|boundSessionIds|updatedAt|createdAt/);
  assert.equal(text.includes(workspace), false);
  const peer = await host(t, newProfile());
  const { expert, warnings } = await peer.call("import-package", { text });
  assert.notEqual(expert.id, analyst.id);
  assert.equal(expert.allowAllSkills, false);
  assert.match(warnings.join("\n"), /待验证.*mcp__pts__query/);
  assert.deepEqual(expert.tasks, (await source.state()).activeExpert.tasks);
  const future = JSON.stringify({ ...JSON.parse(text), version: 999 });
  await assert.rejects(peer.call("import-package", { text: future }), /版本/);
  const preview = await peer.state();
  assert.equal(preview.experts.some(x => !x.builtin), false);
  assert.equal(preview.activeExpert, null);
  const saved = await peer.save({ ...expert, mcpTools: [] });
  assert.deepEqual(saved.mcpTools, []);
  assert.deepEqual(saved.tasks, expert.tasks);
  assert.equal((await peer.state()).activeExpert, null);
});

test("提炼先确认目标；运行时拒绝授权或授权期间失焦不访问会话，仍可手工预检候选", async t => {
  const h = await host(t);
  await h.save(analyst);
  const args = { ...selected(await h.state()), kind: "expert", confirmed: true };
  await assert.rejects(h.call("start-capture", { ...args, confirmed: false }), /确认/);
  await assert.rejects(h.call("start-capture", { ...args, ...selected(await h.state(B)) }), /目标/);
  assert.equal(h.ctx.grants.request.mock.callCount(), 0);
  // 直接模拟宿主拒绝，不根据真实插件清单是否声明 grants 跳过或改写断言。
  await assert.rejects(h.call("start-capture", args), /权限|授权/);
  assert.equal(h.ctx.grants.request.mock.callCount(), 1);
  h.ctx.grants.request = async () => {
    h.focus(B);
    return { granted: ["sessions.read", "sessions.write"] };
  };
  await assert.rejects(h.call("start-capture", args), /目标已变化/);
  const { prompt } = await h.call("capture-prompt", { kind: "expert" });
  assert.match(prompt, /JSON/);
  const text = JSON.stringify({ expert: { name: "手工候选", allowAllMcp: true } });
  const { expert } = await h.call("parse-candidate", { kind: "expert", text });
  assert.equal(expert.allowAllMcp, false);
  assert.equal((await h.state()).experts.some(x => x.id === expert.id), false);
});

test("旧版副本首次修改前可恢复，原始明确关闭和指定覆盖不丢失", async t => {
  const dir = process.env.ZCODE_PLUGIN_DATA;
  const legacy = {
    "experts/legacy.json": { id: "legacy", name: "旧版", mcpServers: ["pts"], mcpTools: [query] },
    [`sessions/${A}.json`]: { sessionId: A, expertId: "legacy" },
    [`sessions/${B}.json`]: { sessionId: B, expertId: null, explicit: true },
  };
  for (const [rel, value] of Object.entries(legacy)) {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value));
  }
  const h = await host(t);
  const before = await h.state(A);
  assert.equal(before.mode, "manual");
  assert.deepEqual(before.activeExpert.tasks, []);
  assert.equal((await h.state(B)).mode, "off");
  const copy = path.join(dir, "before-upgrade");
  assert.equal(fs.existsSync(copy), false);
  const edited = await h.edit(before.activeExpert, { name: "新版" });
  await h.edit(edited, { name: "再次保存" });
  await h.call("follow-project", { sessionId: A });
  await h.use(B, "guide");
  await h.call("clear-expert", { sessionId: B });
  for (const [rel, value] of Object.entries(legacy)) {
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(copy, rel), "utf8")), value);
  }
  const restored = await host(t, copy);
  assert.equal((await restored.state(A)).activeExpert.name, "旧版");
  assert.equal((await restored.state(B)).mode, "off");
});

test("快选批量应用、状态栏、跨窗口冲突、成员记忆与同名任务独立", async t => {
  const h = await host(t);
  const a = await h.save(analyst);
  const b = await h.save({ ...analyst, id: "other", name: "第二位", projectPaths: [] });
  const args = { sessionId: A, previous: JSON.stringify(""), expertIds: [b.id, a.id] };
  const apply = input => h.call("set-session-experts", input, "expert-picker");
  await apply(args);
  assert.match(h.chips.get(A).text, /专家组.*2 位/);
  const state = await h.state(A);
  assert.equal(state.activeExpert, null);
  assert.equal(state.mode, "team");
  assert.deepEqual(state.teamIds, [b.id, a.id]);
  assert.deepEqual(state.loadedIds, []);
  assert.deepEqual(state.sessionBindings, { [a.id]: [A], [b.id]: [A] });
  assert.equal((await h.state(B)).mode, "auto");
  await assert.rejects(apply(args), /绑定已变化/);
  const next = { ...args, previous: JSON.stringify(state.bindingValues[A]), expertIds: [a.id] };
  h.focus(B);
  await assert.rejects(apply(next), /焦点/);
  h.focus(A);
  const forMember = expertId => ({ ...selected(state), expertId });
  await assert.rejects(h.call("memories", forMember("")), /已切换/);
  await assert.rejects(h.call("memories", forMember("guide")), /已切换/);
  await h.call("save-memory", { ...forMember(a.id), memory: { text: "甲的偏好" } });
  assert.deepEqual((await h.call("memories", forMember(b.id))).items, []);
  assert.equal((await h.call("memories", forMember(a.id))).items.length, 1);
  const mentions = h.command("expert-task", A);
  assert.deepEqual(mentions.map(item => item.id), ["other:weekly", "analyst:weekly"]);
  const preview = { ...forMember(b.id), updatedAt: b.updatedAt, taskId: "weekly", values: { 项目: "示例" } };
  assert.match((await h.call("preview-task", preview)).command, /"\$expert":"other"/);
  await apply(next);
  assert.equal((await h.state(A)).activeExpert.id, a.id);
  await assert.rejects(h.call("preview-task", preview), /已切换/);
});

test("面板展示的加载顺序、工具策略与真实 Hook 运行记录一致", async t => {
  const h = await host(t);
  const a = await h.save(analyst);
  const b = await h.save({ id: "writer", name: "文案助手", mcpTools: [review] });
  await h.call("set-session-experts", { sessionId: A, previous: JSON.stringify(""), expertIds: [a.id, b.id] });
  const script = fileURLToPath(new URL("../scripts/expert-hook.mjs", import.meta.url));
  function hook(event, fields) {
    const text = execFileSync(process.execPath, [script, event], {
      cwd: child, encoding: "utf8", timeout: 5000,
      input: JSON.stringify({ cwd: child, session_id: A, ...fields }),
    });
    return text && JSON.parse(text).hookSpecificOutput.additionalContext;
  }
  const directory = hook("user-prompt", { prompt: "请先润色，再核对口径" });
  const token = /args 填 "([a-f0-9-]+) 专家ID"/.exec(directory)?.[1];
  assert.ok(token);
  for (const id of [b.id, a.id]) {
    const input = { tool_name: "Skill", tool_input: { skill: "zcode-expert:expert-load", args: `${token} ${id}` } };
    assert.equal(hook("pre-tool", input), "");
    assert.match(hook("post-tool", input), /本轮已加载/);
  }
  const quick = await h.call("get-state", {}, "expert-picker");
  assert.deepEqual(quick.teamIds, [a.id, b.id]);
  assert.deepEqual(quick.loadedIds, [b.id, a.id]);
  assert.ok(quick.activePolicy.includes(review));
  assert.ok(!quick.activePolicy.includes(query));
  assert.deepEqual((await h.state(B)).loadedIds, []);
  hook("user-prompt", { prompt: "普通问题" });
  assert.deepEqual((await h.state(A)).loadedIds, []);
});

test("快选仅读取聚焦会话，不带管理列表", async t => {
  const h = await host(t);
  const quick = await h.call("get-state", { sessionId: B }, "expert-picker");
  assert.deepEqual(quick.sessions.map(x => x.sessionId), [A]);
  for (const key of ["drafts", "projects", "customSkills", "librarySkills", "knownTools", "sources"]) {
    assert.deepEqual(quick[key], []);
  }
});
