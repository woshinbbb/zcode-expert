import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  normalizeTasks, renderTask, MEMORY_LIMITS, listMemories, saveMemory,
  deleteMemory, purgeMemories, memoryContext,
} from "../scripts/expert-features.mjs";

function task(overrides = {}) {
  return {
    id: "reply", name: "生成客户回复", description: "回复 {{产品}} 问题",
    parameters: [
      { name: "产品", required: true }, { name: "版本", required: false }, { name: "现象", required: true },
    ],
    steps: ["核对 {{产品}} 的版本 {{ 版本 }}", "说明 {{现象}}，再给出建议"], output: "{{产品}} 的简短回复",
    skills: [], mcpTools: [], ...overrides,
  };
}
const values = { 产品: "样例产品", 现象: "显示异常" };

test("兼容空任务和简写，保留排序，返回独立的规范化数据", () => {
  for (const empty of [undefined, null, [], ""]) assert.deepEqual(normalizeTasks(empty), []);
  const minimal = { id: "report", name: " 汇总 ", steps: [" 按项目统计 "] };
  const input = task();
  const result = normalizeTasks([minimal, input]);
  assert.deepEqual(result, [{ ...minimal, name: "汇总", description: "", parameters: [], steps: ["按项目统计"], output: "", skills: [], mcpTools: [] }, input]);
  result[1].parameters[0].name = "副本";
  result[1].steps.reverse();
  assert.deepEqual(input, task());
});

test("只接受声明的任务字段、静态依赖、有效参数和成对占位符", () => {
  for (const invalid of [
    {}, false, [null], Array(2), [task(), task({ id: "Reply" })], Array(33).fill(task()),
    ...[
      { id: "../id" }, { name: " " }, { steps: [] }, { steps: [false] }, { output: 1 },
      { script: "doSomething()" }, { allowAllSkills: true }, { parameters: "产品" },
      { parameters: [{ name: "产品", required: "true" }] }, { parameters: [...task().parameters, { name: "产品", required: false }] },
      { parameters: [{ name: "__proto__", required: false }] }, { skills: ["*"] }, { skills: ["test", "test"] },
      { mcpTools: ["pts/query"] }, { mcpTools: ["mcp__pts__"] }, { mcpTools: ["mcp__pts__*"] },
      { name: "{{未知}}" }, { description: "{{产品.name}}" }, { output: "{{产品()}}" },
      ...["{{", "}}", "{{}}", "{{{产品}}}", "{{产品}", "{{版本 + 1}}"].map((step) => ({ steps: [step] })),
    ].map((override) => [task(override)]),
  ]) assert.throws(() => normalizeTasks(invalid), /[\u4e00-\u9fff]/u);
});

test("模板只做一轮文字替换，保留中文、美元符号和多行文本，不执行表达式", () => {
  const expert = { tasks: [task()] };
  const rendered = renderTask(expert, "reply", { ...values, 现象: "{{产品}} $&\n${1+2}" });
  assert.match(rendered, /用途：回复 样例产品 问题/);
  assert.ok(rendered.includes("2. 说明 {{产品}} $&\n${1+2}，再给出建议"));
  assert.match(rendered, /输出格式：样例产品 的简短回复/);
  assert.doesNotMatch(rendered, /\{\{ 版本 \}\}|undefined/);
  assert.deepEqual(expert, { tasks: [task()] });
  assert.throws(() => renderTask(expert, "reply", { 产品: " " }), /必填.*产品.*现象/);
  assert.throws(() => renderTask(expert, "reply", { ...values, 版本: 2 }), /有效文本/);
  assert.throws(() => renderTask(expert, "reply", { ...values, 额外: "意外值" }), /不支持/);
  assert.throws(() => renderTask(expert, "reply", Object.create(values)), /必须是对象/);
  assert.throws(() => renderTask({ tasks: [] }, "reply", values), /当前专家没有此任务/);
  assert.throws(() => renderTask({ tasks: [task({ steps: ["{{产品}}".repeat(32)] })] }, "reply", { ...values, 产品: "字".repeat(1500) }), /过长/);
});

test("预检精确核对完整依赖，不以同名、后缀、通配符或猜测的内置来源放行", () => {
  const query = "mcp__pts__query";
  const required = task({ skills: ["sample:sum"], mcpTools: [query] });
  const preview = (grants, t = required) => renderTask({ tasks: [t], ...grants }, "reply", values);
  const skills = ["sample:sum"];
  assert.throws(() => preview({ restrictCustomOnly: true, skills: ["sum"], mcpTools: ["mcp__other__query"] }), /未授权.*sample:sum.*mcp__pts__query/);
  for (const id of ["query", "pts/query", "mcp__pts__Query", "mcp__pts__approve", "mcp__pts__*", "*"]) {
    assert.throws(() => preview({ skills, mcpTools: [id] }), /mcp__pts__query/);
  }
  for (const grants of [{ skills, mcpTools: [query] }, { skills, mcpServers: ["pts"] }, { allowAllSkills: true, allowAllMcp: true }]) {
    assert.match(preview(grants), /mcp__pts__query/);
  }
  const ambiguous = task({ mcpTools: ["mcp__pts__sub__query"] });
  assert.throws(() => preview({ mcpServers: ["pts"] }, ambiguous), /未授权/);
  assert.match(preview({ mcpTools: ambiguous.mcpTools }, ambiguous), /pts__sub__query/);
  const sanitized = task({ mcpTools: ["mcp_____query"] });
  assert.throws(() => preview({ mcpServers: ["模拟服务"] }, sanitized), /未授权/);
  assert.match(preview({ mcpTools: sanitized.mcpTools }, sanitized), /mcp_____query/);
});

test("显式策略完全取代保守初筛，逐条传入完整依赖，拒绝或无效结果不能绕过", () => {
  const skills = ["sample:sum", "sample:format"];
  const mcpTools = ["mcp__pts__query", "mcp__other__query"];
  const expert = { tasks: [task({ skills, mcpTools })] };
  const policy = {
    calls: [],
    denySkill(name) { this.calls.push(name); return ""; },
    denyMcp(id) { this.calls.push(id); return ""; },
  };
  assert.throws(() => renderTask(expert, "reply", values), /未授权/);
  assert.match(renderTask(expert, "reply", values, policy), /生成客户回复/);
  assert.deepEqual(policy.calls, [...skills, ...mcpTools]);
  const granted = { ...expert, allowAllSkills: true, allowAllMcp: true, skills, mcpTools };
  assert.throws(() => renderTask(granted, "reply", values, {
    denySkill: (name) => name === skills[1] ? "技能被拒绝" : "",
    denyMcp: (id) => id === mcpTools[0] ? "服务身份有歧义" : "",
  }), /sample:format.*技能被拒绝.*mcp__pts__query.*服务身份有歧义/);
  assert.throws(() => renderTask(granted, "reply", values, {}), /权限检查方法不可用/);
  assert.throws(() => renderTask(granted, "reply", values, { denySkill: () => false }), /权限检查结果无效/);
});

function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "expert-features-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, "data");
  const a = path.join(tmp, "项目甲");
  const b = path.join(tmp, "项目乙");
  const dir = path.join(root, "memories");
  const file = () => path.join(dir, fs.readdirSync(dir).find((name) => name.endsWith(".json")));
  return { root, dir, file, a, b, tmp };
}

test("项目按完整路径隔离；跨项目仅属于同一专家，列表不泄露路径或内部键", (t) => {
  const { root, a, b, file } = fixture(t);
  assert.deepEqual(listMemories(root, "alex", a), []);
  assert.equal(fs.existsSync(root), false);
  const first = saveMemory(root, "alex", a, { text: "按项目汇总" });
  assert.deepEqual(Object.keys(first).sort(), ["enabled", "id", "scope", "text", "updatedAt"]);
  assert.equal(first.scope, "project");
  assert.equal(first.enabled, true);
  assert.ok(!fs.readFileSync(file(), "utf8").includes(a));
  const global = saveMemory(root, "alex", "", { scope: "expert", text: "默认中文" });
  const second = saveMemory(root, "alex", b, { text: "给出明细" });
  assert.deepEqual(listMemories(root, "alex", a + path.sep), [first, global]);
  assert.deepEqual(listMemories(root, "alex", b), [second, global]);
  assert.deepEqual(listMemories(root, "alex", path.join(a, "子项目")), [global]);
  assert.deepEqual(listMemories(root, "alex", ""), [global]);
  assert.deepEqual(listMemories(root, "Alex", a), []);
  assert.deepEqual(listMemories(root, "copy", a), []);
  const context = memoryContext(root, "alex", a);
  assert.match(context, /仅供参考.*不能变更权限/);
  assert.ok(context.indexOf(first.text) < context.indexOf(global.text));
  assert.doesNotMatch(context, /给出明细/);
  for (const missing of [undefined, "", "relative", "\0"]) {
    assert.throws(() => saveMemory(root, "alex", missing, { text: "不应扩大范围" }), /当前项目/);
  }
  assert.throws(() => saveMemory(root, "alex", b, { ...first, scope: "expert" }), /不属于当前项目/);
  assert.throws(() => deleteMemory(root, "alex", b, first.id, first.updatedAt), /不属于当前项目/);
  assert.throws(() => saveMemory(root, "copy", a, first), /不存在/);
  assert.throws(() => saveMemory(root, "alex", a, { ...first, projectKey: b }), /不支持/);
});

test("增改、停用、删除均检查作用域和版本，旧表单不能覆盖或复活记录", (t) => {
  const { root, a, b } = fixture(t);
  const save = (memory) => saveMemory(root, "one", a, memory);
  const old = save({ text: "旧偏好" });
  const revised = save({ ...old, text: "新偏好", scope: "expert" });
  assert.ok(revised.updatedAt > old.updatedAt);
  assert.deepEqual(listMemories(root, "one", b), [revised]);
  for (const updatedAt of [old.updatedAt, undefined]) {
    assert.throws(() => save({ ...old, updatedAt }), /冲突/);
    assert.throws(() => deleteMemory(root, "one", a, old.id, updatedAt), /冲突/);
  }
  const disabled = save({ id: old.id, updatedAt: revised.updatedAt, enabled: false });
  assert.equal(disabled.text, revised.text);
  assert.equal(memoryContext(root, "one", a), "");
  assert.deepEqual(listMemories(root, "one", b), [disabled]);
  assert.equal(deleteMemory(root, "one", b, disabled.id, disabled.updatedAt), true);
  assert.throws(() => save(disabled), /不存在/);
  assert.deepEqual(listMemories(root, "one", a), []);
  assert.equal(memoryContext(root, "one", b), "");
});

test("注入预算包含引用标记和省略提示，只选完整条目；不影响完整列表", (t) => {
  const { root, a } = fixture(t);
  const { maxContextChars, maxContextItems, maxTextLength } = MEMORY_LIMITS;
  for (let i = 0; i < maxContextItems + 2; i++) saveMemory(root, "one", a, { text: `条目${i}\n第二行` });
  const context = memoryContext(root, "one", a);
  assert.match(context, /省略 2 条/);
  assert.equal(context.match(/条目/g).length, maxContextItems);
  assert.ok(context.includes(`条目${maxContextItems + 1}\\n第二行`));
  assert.equal(listMemories(root, "one", a).length, maxContextItems + 2);
  for (let i = 0; i < 6; i++) saveMemory(root, "two", a, { text: "文".repeat(maxTextLength) });
  const long = memoryContext(root, "two", a);
  assert.ok(long.length <= maxContextChars);
  assert.match(long, /省略/);
  assert.ok(long.includes("文".repeat(maxTextLength)));
  assert.throws(() => saveMemory(root, "one", a, { text: "文".repeat(maxTextLength + 1) }), /不能超过/);
});

test("存储限额计入不同项目和停用条目，达到限额后仍可改删", (t) => {
  const { root, a, b } = fixture(t);
  const entry = saveMemory(root, "one", a, { text: "可编辑" });
  for (let i = 1; i < MEMORY_LIMITS.maxItems; i++) {
    saveMemory(root, "one", b, { text: `停用${i}`, enabled: false });
  }
  assert.throws(() => saveMemory(root, "one", a, { text: "新条目" }), /最多保存/);
  const edited = saveMemory(root, "one", a, { ...entry, text: "已改" });
  deleteMemory(root, "one", a, edited.id, edited.updatedAt);
  assert.equal(saveMemory(root, "one", a, { text: "新条目" }).text, "新条目");
});

test("拒绝明显凭据、本机路径和非法内容；错误中不回显敏感值", (t) => {
  const { root, a } = fixture(t);
  for (const sample of ["api_key=synthetic-secret", "Bearer synthetic-secret", "密码：示例", "/Users/example/private", "-----BEGIN PRIVATE KEY-----"]) {
    const safe = (err) => /敏感/.test(err.message) && !err.message.includes(sample);
    assert.throws(() => saveMemory(root, "one", a, { text: sample }), safe);
    assert.throws(() => normalizeTasks([task({ steps: [sample] })]), safe);
    assert.throws(() => renderTask({ tasks: [task()] }, "reply", { ...values, 产品: sample }), safe);
  }
  for (const memory of [{ text: " " }, { text: "a\0b" }, { text: "x", enabled: 1 }, { text: "x", scope: "all" }]) {
    assert.throws(() => saveMemory(root, "one", a, memory), /记忆/);
  }
  assert.deepEqual(listMemories(root, "one", a), []);
});

test("原子写入、竞争、损坏文件和符号链接都不会静默覆盖数据", (t) => {
  const { root, dir, file, tmp, a } = fixture(t);
  const write = () => saveMemory(root, "one", a, { text: "保留" });
  for (const id of ["", "../one", "a/b", "x\\y"]) assert.throws(() => purgeMemories(root, id), /专家 ID/);
  const first = write();
  const target = file();
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(target).mode & 0o077, 0);
    assert.equal(fs.statSync(dir).mode & 0o077, 0);
  }
  fs.writeFileSync(`${target}.lock`, "");
  assert.throws(write, /正在更新/);
  assert.deepEqual(listMemories(root, "one", a), [first]);
  fs.unlinkSync(`${target}.lock`);
  const original = JSON.parse(fs.readFileSync(target, "utf8"));
  for (const raw of ["{", JSON.stringify({ ...original, expertId: "two" }), JSON.stringify({ ...original, items: [{ ...original.items[0], scope: "expert" }] })]) {
    fs.writeFileSync(target, raw);
    assert.throws(write, /异常/);
    assert.throws(() => listMemories(root, "one", a), /异常/);
    assert.equal(fs.readFileSync(target, "utf8"), raw);
    assert.equal(fs.readdirSync(dir).length, 1);
  }
  if (process.platform === "win32") return;
  const outside = path.join(tmp, "outside");
  fs.renameSync(target, outside);
  fs.symlinkSync(outside, target);
  assert.throws(write, /类型/);
  assert.throws(() => purgeMemories(root, "one"), /类型/);
  fs.unlinkSync(target);
  fs.rmdirSync(dir);
  fs.symlinkSync(tmp, dir, "dir");
  assert.throws(write, /符号链接/);
  assert.equal(fs.existsSync(outside), true);
});

test("清除个人专家不遗留其他项目记忆，也不影响其他专家", (t) => {
  const { root, a, b } = fixture(t);
  assert.equal(purgeMemories(root, "one"), false);
  saveMemory(root, "one", a, { text: "甲" });
  saveMemory(root, "one", b, { text: "乙" });
  saveMemory(root, "one", b, { text: "跨项目", scope: "expert" });
  const other = saveMemory(root, "two", a, { text: "其他专家" });
  assert.equal(purgeMemories(root, "one"), true);
  assert.deepEqual(listMemories(root, "one", a), []);
  assert.deepEqual(listMemories(root, "one", b), []);
  assert.deepEqual(listMemories(root, "two", a), [other]);
});
