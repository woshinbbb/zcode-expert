import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { clearSessionExpert, setSessionExpert, setSessionExperts } from "../scripts/expert-store.mjs";
import { saveMemory } from "../scripts/expert-features.mjs";
import { listKnownTools } from "../scripts/expert-policy.mjs";
import { listCustomMcpSources } from "../scripts/expert-sources.mjs";
import { preferences } from "../scripts/expert-preferences.mjs";

const hook = fileURLToPath(new URL("../scripts/expert-hook.mjs", import.meta.url));
const query = "mcp__pts__query";
const review = "mcp__pts__review";
function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
}
function expanded(action, arg = "") {
  const file = new URL(`../commands/expert-${action}.md`, import.meta.url);
  return fs.readFileSync(file, "utf8").replace(/^---\n[\s\S]*?\n---\n/, "").trim()
    .replaceAll("$ARGUMENTS", () => arg);
}
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "expert-hook-"));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const [home, plugin, data, cwd, other] = ["home", "plugin", "data", "project", "other"].map((x) => path.join(root, x));
  const child = path.join(cwd, "child");
  for (const dir of [home, plugin, data, child, path.join(cwd, ".git"), path.join(other, ".git")]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const env = {
    HOME: home, USERPROFILE: home, TMPDIR: root, ZCODE_PLUGIN_ROOT: plugin, ZCODE_PLUGIN_DATA: data,
    ZCODE_SESSION_DB_PATH: path.join(home, "no-sessions"), ZCODE_TASKS_DB_PATH: path.join(home, "no-tasks"),
  };
  function invoke(mode, input) {
    const result = spawnSync(process.execPath, [hook, mode], {
      cwd, env, encoding: "utf8", timeout: 5000,
      input: JSON.stringify({ cwd, session_id: "first", ...input }),
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    if (!result.stdout) return "";
    const response = JSON.parse(result.stdout);
    assert.deepEqual(Object.keys(response), ["hookSpecificOutput"]);
    const out = response.hookSpecificOutput;
    if (mode === "post-tool") {
      assert.deepEqual(out, { hookEventName: "PostToolUse", additionalContext: out.additionalContext });
      assert.ok(out.additionalContext);
      return out.additionalContext;
    }
    if (mode === "pre-tool") {
      assert.deepEqual(out, { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: out.permissionDecisionReason });
      assert.ok(out.permissionDecisionReason);
      return out.permissionDecisionReason;
    }
    assert.deepEqual(out, { hookEventName: mode === "session-start" ? "SessionStart" : "UserPromptSubmit", additionalContext: out.additionalContext });
    assert.ok(out.additionalContext);
    return out.additionalContext;
  }
  return {
    home, plugin, data, cwd, child, other,
    expert: (id, fields = {}) => write(path.join(data, "experts", `${id}.json`), {
      id, name: id.toUpperCase(), persona: `人设-${id}`, rules: [`规则-${id}`], ...fields,
    }),
    choose: (id) => setSessionExpert(plugin, data, "first", id),
    start: (source, extra) => invoke("session-start", { source, ...extra }),
    ask: (prompt = "正常提问", extra) => invoke("user-prompt", { prompt, ...extra }),
    pre: (tool_name, extra) => invoke("pre-tool", { tool_name, ...extra }),
    post: (tool_name, extra) => invoke("post-tool", { tool_name, ...extra }),
  };
}

const loader = (directory, id) => {
  const token = /args 填 "([a-f0-9-]+) 专家ID"/.exec(directory)?.[1];
  assert.ok(token, directory);
  return { tool_input: { skill: "zcode-expert:expert-load", args: `${token} ${id}` } };
};

test("专家组只注入简介，成功加载后才有主专家权限；追加、重复与跨轮均隔离", t => {
  const f = fixture(t);
  f.expert("a", { description: "负责汇总", restrictCustomOnly: false, mcpTools: [query], skills: ["summary"] });
  f.expert("b", { description: "负责复核", restrictCustomOnly: false, mcpTools: [review], skills: ["check"] });
  saveMemory(f.data, "a", f.cwd, { text: "甲的项目偏好" });
  saveMemory(f.data, "b", f.cwd, { text: "乙的项目偏好" });
  saveMemory(f.data, "b", f.other, { text: "其他项目偏好" });
  assert.match(f.ask(expanded("team", "a,b,a")), /已绑定 2 位/);
  for (const prompt of [f.start("resume"), f.ask("一加一是多少？"), f.ask("/expert-list")]) {
    assert.match(prompt, /负责汇总[\s\S]*负责复核/);
    assert.doesNotMatch(prompt, /人设-|规则-|项目偏好|mcp__pts__/);
  }
  const turn = f.ask("先汇总，再检查结果");
  const a = loader(turn, "a"), b = loader(turn, "b");
  assert.match(f.pre(query), /尚未加载/);
  assert.equal(f.pre("Skill", a), "");
  assert.match(f.pre(query), /尚未加载/);
  assert.match(f.post("Skill", { ...a, tool_response: { isError: true } }), /未加载/);
  assert.match(f.pre(query), /尚未加载/);
  const first = f.post("Skill", a);
  assert.match(first, /主专家[\s\S]*人设-a[\s\S]*甲的项目偏好/);
  assert.doesNotMatch(first, /人设-b|乙的项目偏好/);
  assert.equal(f.pre(query), "");
  assert.match(f.pre(review), /未授权/);
  assert.equal(f.pre("Skill", b), "");
  const second = f.post("Skill", b);
  assert.match(second, /补充专家[\s\S]*人设-b[\s\S]*乙的项目偏好/);
  assert.doesNotMatch(second, /甲的项目偏好|其他项目偏好|mcp__pts__review/);
  assert.doesNotMatch(f.post("Skill", a), /人设-|偏好/);
  assert.equal(f.pre(query), "");
  assert.match(f.pre(review), /未授权/);
  assert.equal(f.pre("Skill", { tool_input: { skill: "summary" } }), "");
  assert.match(f.pre("Skill", { tool_input: { skill: "check" } }), /未授权/);
  const next = f.ask("只复核即可");
  assert.doesNotMatch(next, /人设-|偏好/);
  assert.match(f.post("Skill", a), /未加载/);
  assert.match(f.pre("Skill", a), /轮次/);
  assert.match(f.pre(query), /尚未加载/);
  assert.match(f.post("Skill", loader(next, "b")), /主专家[\s\S]*人设-b/);
  assert.equal(f.pre(review), "");
  assert.match(f.pre(query), /未授权/);
  const runs = path.join(f.data, "runs");
  for (const file of fs.readdirSync(runs)) assert.doesNotMatch(fs.readFileSync(path.join(runs, file), "utf8"), /偏好|人设-|只复核/);
});

test("项目继承团队按需加载，补充专家不扩权，切换绑定来源使旧轮失效", t => {
  const f = fixture(t);
  f.expert("a", { description: "负责汇总", projectPaths: [f.cwd], restrictCustomOnly: false, mcpTools: [query] });
  f.expert("b", { description: "负责复核", projectPaths: [f.cwd], restrictCustomOnly: false, mcpTools: [review] });
  const first = f.start("startup");
  assert.match(first, /本轮专家目录[\s\S]*负责汇总[\s\S]*负责复核/);
  assert.doesNotMatch(first, /人设-|mcp__pts__/);
  assert.match(f.pre(query), /尚未加载/);
  assert.match(f.post("Skill", loader(first, "a")), /主专家/);
  assert.match(f.post("Skill", loader(first, "b")), /补充专家/);
  assert.equal(f.pre(query), "");
  assert.match(f.pre(review), /未授权/);
  setSessionExperts(f.plugin, f.data, "first", ["a", "b"]);
  assert.match(f.pre(query), /下一轮/);
  assert.match(f.ask("/expert-list"), /A、B（手动绑定.*按需加载）/);
  assert.match(f.ask("/expert-off"), /已关闭/);
  assert.match(f.ask("/expert-auto"), /已恢复跟随项目 · A、B（按需加载）/);
  assert.match(f.ask("/expert-list"), /A、B（跟随项目.*按需加载）/);
  assert.equal(fs.existsSync(path.join(f.data, "sessions", "first.json")), false);
  assert.match(f.ask("/expert-ask b,a 请复核"), /主专家[\s\S]*人设-b[\s\S]*补充专家[\s\S]*人设-a/);
  assert.equal(f.pre(review), "");
  assert.match(f.pre(query), /未授权/);
});

test("点名校验全部成员，未绑定、跨会话、过期及普通 Skill 均不能加载", t => {
  const f = fixture(t);
  for (const id of ["a", "b", "c"]) f.expert(id, { restrictCustomOnly: false });
  assert.equal(f.ask("示例：\n/expert-team a,b"), "");
  const directory = f.ask("/expert-team a,b");
  assert.match(f.pre("Skill", loader(directory, "c")), /已绑定/);
  assert.match(f.pre("Skill", { ...loader(directory, "a"), session_id: "other" }), /已绑定/);
  assert.equal(f.post("Skill", { tool_input: { skill: "other:expert-load", args: "a" } }), "");
  assert.match(f.ask("/expert-team a,missing"), /未更改/);
  assert.match(f.ask("/expert-ask a,c 问题"), /点名失败/);
  assert.doesNotMatch(f.ask("/expert-ask a,c 问题"), /人设-/);
  const result = f.ask(expanded("ask", "b,a 比较方案"));
  assert.match(result, /主专家[\s\S]*人设-b[\s\S]*补充专家[\s\S]*人设-a[\s\S]*比较方案/);
  assert.doesNotMatch(f.ask("普通提问"), /人设-/);
  assert.match(f.ask("/expert-ask a 单独问"), /人设-a/);
  saveMemory(f.data, "a", f.cwd, { text: "新偏好" });
  assert.match(f.pre(query), /下一轮/);
  const current = f.ask();
  f.expert("b", { allowAllMcp: true });
  assert.match(f.pre("Skill", loader(current, "b")), /下一轮/);
  assert.match(f.ask("/expert-off"), /撤销/);
  assert.equal(f.pre(review), "");
  assert.match(f.ask("/expert-use a"), /人设-a/);
  assert.match(f.pre("Skill", loader(current, "a")), /已绑定/);
});

test("多专家同名任务不猜测，预检通过后只加载指定成员", t => {
  const f = fixture(t);
  const task = { id: "weekly", name: "周报", steps: ["整理数据"] };
  f.expert("a", { tasks: [task], updatedAt: "v1" });
  f.expert("b", { tasks: [task, { ...task, id: "daily" }], updatedAt: "v2" });
  f.ask("/expert-team a,b");
  assert.match(f.ask("/expert-run weekly"), /同名任务/);
  assert.match(f.ask('/expert-run weekly {"$expert":"c"}'), /未执行/);
  assert.match(f.ask('/expert-run weekly {"$expert":"b","$revision":"v1"}'), /版本已变化/);
  const output = f.ask('/expert-run weekly {"$expert":"b","$revision":"v2"}');
  assert.match(output, /人设-b[\s\S]*整理数据/);
  assert.doesNotMatch(output, /人设-a/);
  assert.match(f.ask("/expert-run daily"), /人设-b[\s\S]*整理数据/);
});

test("启动、恢复、清空、压缩均完整注入；切换、实际编辑和适用记忆只重发一次", (t) => {
  const f = fixture(t);
  f.expert("a", { projectPaths: [f.cwd] });
  f.expert("b");
  for (const source of ["startup", "resume", "clear", "compact"]) {
    assert.match(f.start(source), /人设-a[\s\S]*规则-a/);
  }
  assert.equal(fs.existsSync(path.join(f.data, "sessions")), false);
  assert.doesNotMatch(f.ask(), /人设-a/);
  f.choose("b");
  assert.match(f.ask(), /取代[\s\S]*人设-b[\s\S]*规则-b/);
  assert.doesNotMatch(f.ask(), /人设-b/);
  f.expert("b", { color: "red", updatedAt: "2026-01-02T00:00:00Z" });
  assert.doesNotMatch(f.ask(), /人设-b/);
  f.expert("b", { rules: ["只说三句话"] });
  assert.match(f.ask(), /人设-b[\s\S]*只说三句话/);
  saveMemory(f.data, "b", f.other, { text: "另一项目的偏好" });
  assert.doesNotMatch(f.ask(), /人设-b|另一项目的偏好/);
  const memory = saveMemory(f.data, "b", f.cwd, { text: "按项目汇总" });
  assert.match(f.ask(), /人设-b[\s\S]*按项目汇总/);
  assert.doesNotMatch(f.ask(), /按项目汇总/);
  saveMemory(f.data, "b", f.cwd, { ...memory, enabled: false });
  const disabled = f.ask();
  assert.match(disabled, /人设-b/);
  assert.doesNotMatch(disabled, /按项目汇总/);
  assert.match(f.ask(`\r\n${expanded("use", "a").replaceAll("\n", "\r\n")}`), /人设-a[\s\S]*已为当前会话激活专家/);
  assert.match(f.ask("正常提问", { session_id: "second" }), /人设-a/);
  assert.deepEqual(preferences(f.data).recent, ["a"]);
});

test("指定 → 关闭 → 重开 → 跟随最具体项目；无匹配项目可以后续生效", (t) => {
  const f = fixture(t);
  f.expert("a", { projectPaths: [f.cwd] });
  f.expert("b", { projectPaths: [f.child] });
  f.expert("c");
  const child = { cwd: f.child };
  assert.match(f.ask("/expert-use c", child), /人设-c/);
  assert.match(f.ask(expanded("list"), child), /当前专家：C（指定专家）[\s\S]*项目默认专家 ID：b/);
  assert.match(f.ask(expanded("off"), child), /撤销[\s\S]*已关闭/);
  assert.equal(f.start("resume", child), "");
  assert.equal(f.ask("继续", child), "");
  assert.equal(f.pre(review, child), "");
  assert.match(f.ask(expanded("auto"), child), /人设-b[\s\S]*跟随项目 · B/);
  assert.equal(fs.existsSync(path.join(f.data, "sessions", "first.json")), false);
  assert.match(f.ask("/expert-auto", { cwd: f.other }), /撤销[\s\S]*跟随项目 · 无/);
  assert.equal(f.ask("继续", { cwd: f.other }), "");
  f.expert("b", { projectPaths: [f.other] });
  assert.match(f.ask("继续", { cwd: f.other }), /人设-b/);
  assert.deepEqual(preferences(f.data).recent, ["c"]);
});

test("只接受独立命令或完整展开，聊天、标记样例、重复名称均不切换", (t) => {
  const f = fixture(t);
  f.expert("a");
  f.expert("b", { name: "同名" });
  f.expert("c", { name: "同名" });
  f.ask("/expert-use a");
  for (const prompt of [
    "请解释\n/expert-off", "/expert-off\n这是一段示例", "示例：【expert-command:off】",
    "【expert-command:off】\n其他聊天", "```\n/expert-use b\n```", "/expert-auto 示例",
    `${expanded("off")}\n附带内容`, "【expert-command:capture】\n/expert-use b", "/expert-use b\n/expert-off",
  ]) {
    assert.match(f.ask(prompt), /当前会话专家：A/);
  }
  assert.match(f.ask("/expert-use 同名"), /歧义/);
  assert.deepEqual(preferences(f.data).recent, ["a"]);
  assert.match(f.ask("/expert-list"), /当前专家：A/);
});

test("严格模式匹配完整 ID，保留旧整台授权，允许时不代替宿主批准", (t) => {
  const f = fixture(t);
  const strict = { restrictCustomOnly: false, mcpTools: [query] };
  f.expert("a", strict);
  f.choose("a");
  assert.equal(f.pre(query), ""); // old clients: no turn record
  assert.match(f.pre(review), /未授权/);
  assert.match(f.start("startup"), /仅指定工具：mcp__pts__query/);
  for (const id of [review, "mcp__other__query", "mcp__pts__Query", "mcp__PTS__query", "mcp__pts__new", "mcp__other__mcp__pts__query", "mcp__plugin_x_pts__query", "mcp__broken"]) {
    assert.ok(f.pre(id), id);
  }
  assert.equal(f.pre("Read"), "");
  assert.ok(f.pre("Skill", { tool_input: { skill: "builtin:known" } }));
  f.expert("a", { ...strict, mcpServers: ["pts"] });
  const legacy = f.ask();
  assert.match(legacy, /整台服务：pts/);
  assert.doesNotMatch(legacy, /仅指定工具/);
  assert.equal(f.pre(review), "");
  assert.ok(f.pre("mcp__plugin_x_pts__review"));
  f.expert("a", { ...strict, allowAllMcp: true });
  f.ask();
  assert.equal(f.pre("mcp__other__query"), "");
  f.expert("a", strict);
  f.ask();
  assert.ok(f.pre(review));
});

test("默认模式：自定义来源与兼容回退、插件放行、无目录的同服务部分授权、归一化歧义", (t) => {
  const f = fixture(t);
  // listCustomMcpSources is the one direct caller of os.homedir in this process.
  const home = process.env.HOME;
  process.env.HOME = f.home;
  t.after(() => { if (home === undefined) delete process.env.HOME; else process.env.HOME = home; });
  write(path.join(f.home, ".agents", "mcp.json"), { mcpServers: { fallback: {} } });
  write(path.join(f.cwd, ".agents", "mcp.json"), { mcpServers: { old: {} } });
  assert.deepEqual(listCustomMcpSources(f.cwd).map((item) => item.name).sort(), ["fallback", "old"]);
  write(path.join(f.home, ".zcode", "cli", "config.json"), { mcp: { servers: { common: {}, other: {} } } });
  write(path.join(f.cwd, "zcode.json"), { mcp: { servers: { common: {}, 致用: {} } } });
  write(path.join(f.cwd, ".zcode", "skills", "mine", "SKILL.md"), "---\nname: custom\n---\n");
  assert.deepEqual(Object.fromEntries(listCustomMcpSources(f.child).map((s) => [s.name, s.source])), {
    common: "user", other: "user", 致用: "workspace",
  });
  const chinese = "mcp_____query";
  f.expert("a", { mcpTools: [query, chinese] });
  f.choose("a");
  f.start("startup");
  assert.equal(f.pre(query), "");
  assert.ok(f.pre(review));
  assert.ok(f.pre("mcp__other__query"));
  assert.equal(f.pre("mcp__plugin_demo__query"), "");
  assert.equal(f.pre(chinese), "");
  assert.ok(f.pre("mcp_____audit"));
  assert.equal(f.pre("Skill", { tool_input: { skill: "builtin:custom" } }), "");
  assert.match(f.pre("Skill", { tool_input: { skill: "custom" } }), /未授权 Skill/);
  write(path.join(f.cwd, ".zcode", "config.json"), { mcp: { servers: { 另一台: {} } } });
  assert.match(f.ask(), /暂停授权/);
  assert.match(f.pre(chinese), /歧义/);
  assert.equal(f.pre(query), "");
});

test("切换、授权扩大或关闭后旧轮次不可借用新授权；检测后切回也须等下一轮", (t) => {
  const f = fixture(t);
  f.expert("a", { restrictCustomOnly: false, mcpTools: [query] });
  f.expert("b", { allowAllMcp: true });
  f.ask("/expert-use a");
  f.choose("b");
  assert.match(f.pre(review), /下一轮/);
  f.choose("a");
  assert.match(f.pre(query), /下一轮/);
  f.ask();
  assert.equal(f.pre(query), "");
  assert.match(f.pre(review), /未授权/);
  f.expert("a", { allowAllMcp: true });
  assert.match(f.pre(review), /下一轮/);
  f.ask();
  assert.equal(f.pre(review), "");
  clearSessionExpert(f.data, "first");
  assert.match(f.pre("Skill", { tool_input: { skill: "x" } }), /下一轮/);
  assert.match(f.ask(), /撤销/);
  assert.equal(f.pre(review), "");
  assert.equal(f.ask(), "");
});

test("无法取消会话覆盖时报告失败；破损的轮次记录不当作首次调用", (t) => {
  const f = fixture(t);
  const binding = path.join(f.data, "sessions", "first.json");
  fs.mkdirSync(binding, { recursive: true }); // rmSync must not recursively discard unexpected data
  write(path.join(binding, "preserve"), "not a binding");
  const note = f.ask("/expert-auto");
  assert.match(note, /切换失败/);
  assert.doesNotMatch(note, /已恢复跟随/);
  assert.ok(fs.existsSync(path.join(binding, "preserve")));
  fs.rmSync(binding, { recursive: true });
  f.expert("a", { allowAllMcp: true });
  f.ask("/expert-use a");
  const dir = path.join(f.data, "runs");
  const runs = fs.readdirSync(dir);
  assert.equal(runs.length, 1);
  write(path.join(dir, runs[0]), "{");
  assert.match(f.pre(query), /下一轮/);
  assert.match(f.ask(), /人设-a/);
  assert.equal(f.pre(query), "");
});

test("可见服务身份不唯一时，快捷任务与工具执行拒绝同一依赖", (t) => {
  const f = fixture(t);
  const tool = "mcp_____query";
  const task = { id: "query", name: "查数据", steps: ["返回摘要"], mcpTools: [tool] };
  f.expert("a", { mcpTools: [tool], tasks: [task] });
  f.ask("/expert-use a");
  const config = path.join(f.cwd, ".zcode", "config.json");
  write(config, { mcp: { servers: { 甲: {}, 乙: {} } } });
  assert.match(f.pre(tool), /下一轮/);
  const note = f.ask("/expert-run query");
  assert.match(note, /快捷任务未执行[\s\S]*歧义/);
  assert.doesNotMatch(note, /返回摘要/);
  assert.match(f.pre(tool), /歧义/);
  write(config, { mcp: { servers: { 甲: {} } } });
  assert.match(f.ask("/expert-run query"), /【快捷任务】查数据/);
  assert.equal(f.pre(tool), "");
});

test("观察只记完整 MCP 名称，按项目隔离，不记参数、结果或提示词", (t) => {
  const f = fixture(t);
  f.expert("a", { restrictCustomOnly: false });
  f.ask("/expert-use a");
  f.ask("仅在提示中出现的内容");
  const input = { tool_input: { value: "仅在参数中出现的内容" }, tool_response: "仅在结果中出现的内容" };
  assert.ok(f.pre(query, input));
  f.pre(query, input);
  f.pre("mcp__bad");
  f.pre("Skill", { tool_input: { skill: "mine" } });
  f.pre(review, { cwd: f.other, session_id: "second" });
  assert.deepEqual(listKnownTools(f.data, f.cwd), [query]);
  assert.deepEqual(listKnownTools(f.data, f.other), [review]);
  assert.deepEqual(listKnownTools(f.data, ""), []);
  for (const file of fs.readdirSync(f.data, { recursive: true })) {
    const absolute = path.join(f.data, file);
    if (fs.statSync(absolute).isFile()) assert.doesNotMatch(fs.readFileSync(absolute, "utf8"), /仅在.*中出现的内容/);
  }
});

test("快捷任务只渲染当前专家经依赖校验的模板，拒绝错误参数和过期预览", (t) => {
  const f = fixture(t);
  const task = {
    id: "reply", name: "回复", parameters: [{ name: "product", required: true }],
    steps: ["核对{{product}}再回复"], output: "三句话", skills: ["plugin:docs"], mcpTools: [query],
  };
  const fields = { updatedAt: "v1", tasks: [task], mcpTools: [query] };
  f.expert("a", fields);
  f.expert("b", fields);
  const args = 'reply {"product":"示例 产品","$expert":"a","$revision":"v1"}';
  assert.match(f.ask("/expert-run reply"), /没有生效的专家/);
  f.ask("/expert-use a");
  assert.match(f.ask(expanded("run", args)), /【快捷任务】回复[\s\S]*核对示例 产品再回复/);
  assert.match(f.ask("/expert-run reply"), /必填参数：product/);
  assert.match(f.ask("/expert-run reply {}{}"), /JSON 对象/);
  assert.match(f.ask("/expert-run reply []"), /JSON 对象/);
  assert.match(f.ask("/expert-run missing"), /没有此任务/);
  assert.doesNotMatch(f.ask(`示例：\n/expert-run ${args}`), /【快捷任务】/);
  assert.match(f.ask('/expert-run reply {"product":"/expert-off"}'), /核对\/expert-off再回复/);
  assert.match(f.ask("/expert-list"), /当前专家：A/);
  f.ask("/expert-use b");
  assert.match(f.ask(`/expert-run ${args}`), /版本已变化/);
  f.expert("b", { ...fields, updatedAt: "v2", restrictCustomOnly: false, mcpTools: [] });
  assert.match(f.ask(`/expert-run ${args.replace('"a"', '"b"')}`), /版本已变化/);
  const denied = f.ask('/expert-run reply {"product":"示例"}');
  assert.match(denied, /快捷任务未执行/);
  assert.match(denied, /plugin:docs/);
  assert.match(denied, /mcp__pts__query/);
  assert.doesNotMatch(denied, /核对示例再回复/);
});
