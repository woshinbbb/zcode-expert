import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  capturePrompt, createCapture, exportPackage, importPackage, parseCandidate,
} from "../scripts/expert-transfer.mjs";

const template = {
  id: "weekly", name: "周汇总", description: "按项目汇总", parameters: [{ name: "项目", required: true }],
  steps: ["汇总 {{项目}} 的工时"], output: "表格", skills: ["reports:table"], mcpTools: ["mcp__demo__list"],
};
const portable = {
  name: "工时统计助手", description: "汇总工时", persona: "先确认范围", rules: ["按项目分组"], color: "blue",
  skills: ["summary"], mcpServers: ["示例服务"], mcpTools: ["mcp__demo__query"], tasks: [template],
  allowAllSkills: false, allowAllMcp: false, restrictCustomOnly: false,
};
const pack = (expert, extra = {}) => JSON.stringify({ format: "zcode-expert", version: 1, expert, ...extra });
const candidate = (expert) => JSON.stringify({ expert });

test("export uses a portable allowlist, import creates independent drafts with unverified suggestions", () => {
  const source = {
    ...portable, id: "old-id", builtin: true, createdAt: "local-date", updatedAt: "local-date", allowAllMcp: true,
    allowAllSkills: true, memories: ["private"], projectPaths: ["/Users/fake/project"], boundSessionIds: ["sess_private"],
    boundSessions: ["private"], favorite: true, draft: "private", runtime: "private", messages: ["private"],
    credentials: { password: "private" }, mcpConfig: { env: { KEY: "private" } },
  };
  const text = exportPackage(source);
  assert.deepEqual(JSON.parse(text), JSON.parse(pack(portable)));
  assert.equal(source.allowAllMcp, true);
  const { expert: { id, ...copy }, warnings } = importPackage(text);
  assert.deepEqual(copy, portable);
  assert.notEqual(id, source.id);
  assert.notEqual(id, importPackage(text).expert.id);
  assert.match(warnings.join("\n"), /全局放行.*关闭/);
  for (const dep of ["summary", "示例服务", "mcp__demo__query", "reports:table", "mcp__demo__list"]) {
    assert.ok(warnings.some((w) => w.includes("待验证") && w.includes(dep)));
  }
});

test("both untrusted paths disable broad grants but preserve explicit suggestions", () => {
  const input = { ...portable, allowAllSkills: true, allowAllMcp: true };
  for (const { expert } of [parseCandidate(candidate(input), "expert"), importPackage(pack(input))]) {
    const { id, ...fields } = expert;
    assert.match(id, /^expert-[\da-f-]+$/);
    assert.deepEqual(fields, portable);
  }
});

test("rejects extra fields, invalid envelopes, unsafe types, malformed tasks and oversized UTF-8", () => {
  for (const text of ["", "[]", "null", candidate(portable), pack(portable, { version: 2 }), pack(portable, { version: "1" }),
    pack(portable, { format: "other" }), pack(portable, { bindings: {} }), pack(portable, { note: "x" }),
    pack(portable).replace('{"format"', '{"__proto__":{},"format"'), pack(portable) + "\n{}", "中".repeat(90000)]) {
    assert.throws(() => importPackage(text));
  }
  assert.throws(() => exportPackage({ ...portable, rules: Array(30).fill("中".repeat(4000)) }), /256/);
  for (const invalid of [{ name: "" }, { name: 7 }, { persona: false }, { name: "x\nrule" }, { rules: [false] },
    { projectPaths: [] }, { memories: [] }, { builtin: true }, { boundSessionIds: [] }, { id: "architect" },
    { mcpServers: [{}] }, { mcpServers: ["mcp__test__tool"] }, { mcpTools: ["query"] }, { skills: ["*"] }, { allowAllSkills: 1 }, { allowAllMcp: "false" },
    { restrictCustomOnly: null }, { tasks: null }, { color: "a\" onclick=\"x" }, { tasks: [{ ...template, script: "x" }] },
    { tasks: [{ ...template, parameters: [{ name: "项目", required: true, value: "x" }] }] },
    { tasks: [{ ...template, steps: ["{{未声明}}"] }] }, { tasks: [template, template] }]) {
    const expert = { ...portable, ...invalid };
    assert.throws(() => importPackage(pack(expert)));
    assert.throws(() => parseCandidate(candidate(expert)));
  }
});

test("checks free text including templates and memory without reflecting offending text", () => {
  for (const value of ["Bearer synthetic", "api_key=synthetic", "客户编号：synthetic", "bob@example.test",
    "保存到 /Users/fake/synthetic", "C:\\work\\synthetic", "~/synthetic", "session_synthetic", "file:///tmp/synthetic"]) {
    const expert = { ...portable, tasks: [{ ...template, output: value }] };
    for (const action of [() => exportPackage(expert), () => importPackage(pack(expert)),
      () => parseCandidate(candidate({ name: "示例", rules: [value] })),
      () => parseCandidate(JSON.stringify({ memories: [value] }), "memory")]) {
      assert.throws(action, (err) => !err.message.includes(value));
    }
  }
});

test("manual prompt and slash command supply copyable JSON, never instructions to save", () => {
  const command = fs.readFileSync(new URL("../commands/expert-capture.md", import.meta.url), "utf8");
  const examples = command.split("\n").filter((line) => line.startsWith("{"));
  assert.equal(examples.length, 2);
  for (const [i, kind] of ["expert", "memory"].entries()) {
    const prompt = capturePrompt(kind);
    assert.doesNotMatch(prompt, /requestId|sess_|\/Users\//);
    for (const example of [prompt.split("\n").at(-1), examples[i]]) {
      assert.ok(parseCandidate(example, kind)[i ? "memories" : "expert"]);
    }
  }
  assert.throws(() => capturePrompt("not-a-kind"));
  assert.throws(() => parseCandidate('{"memories":[]}'));
  assert.throws(() => parseCandidate('{"memories":["仅本次用英文"]}', "memory"));
  assert.throws(() => parseCandidate('{"memories":["长期偏好"],"expert":{}}', "memory"));
  assert.throws(() => parseCandidate('{"memories":[{}]}', "memory"));
  assert.throws(() => parseCandidate('```json\n{"memories":[]}\n```', "memory"));
  assert.throws(() => parseCandidate(JSON.stringify({ memories: ["x".repeat(1001)] }), "memory"));
  assert.deepEqual(parseCandidate('{"memories":[" 按项目汇总 "]}', "memory"), { memories: ["按项目汇总"] });
});

// Synthetic Desktop 4.2.3 host only. The optional manifest is virtual, and the
// mock will not consult the filesystem even if the implementation asks it to.
const A = "sess_mock-a", B = "session_mock-b";
const target = (sessionId) => ({ kind: "app", sessionId, workspacePath: "/synthetic", sourceServerId: "local" });
const message = (role, text) => ({ role, text, id: `m-${role}` });
function turn({ requestId, prompt }, payload) {
  return [message("user", prompt), message("assistant", JSON.stringify({ requestId, ...payload }))];
}
function host(t) {
  const root = path.resolve("/synthetic-extension");
  const state = {
    manifest: { protocols: { sessions: 1 }, grants: ["sessions.read", "sessions.write"] },
    reads: [], sends: [], waits: [], requests: 0, status: "idle", delivery: "start_now", admission: "accepted",
    outcome: "completed", pages: [], actions: ["readSession", "waitSessions", "sendToSession"],
    activity: [{ id: "previous", role: "assistant", text: "preview…" }],
  };
  t.mock.method(fs, "readFileSync", (file) => {
    assert.equal(file, path.join(root, ".zcode-plugin", "plugin.json"));
    return JSON.stringify({ extension: state.manifest });
  });
  const sessions = {
    async readSession(input) {
      state.reads.push(input);
      if (state.denyRead) throw new Error("not-granted: synthetic private details");
      const { view, sessionId, session } = input;
      if (view === "summary") return { view, summary: { session: target(sessionId), status: state.status, availableActions: state.actions } };
      if (view === "activity") return { view, session, messages: state.activity };
      return { view, session, ...state.pages.shift() };
    },
    async sendToSession(input) {
      state.sends.push(input);
      if (state.denyWrite) throw new Error("not-granted: synthetic private details");
      const { session, requestId } = input;
      state.operation = { session, sessionId: session.sessionId, commandId: `cmd-${requestId}` };
      return { requestId, session, operation: state.operation, admission: state.admission, delivery: state.delivery, ...state.ack };
    },
    async waitSessions(input) {
      state.waits.push(input);
      const status = state.outcome;
      return { status: ["running", "queued"].includes(status) ? "timed_out" : "completed",
        operations: [{ operation: input.operations[0], epoch: "mock", revision: 1, status, ...state.snapshot }] };
    },
  };
  const ctx = { extension: { path: root }, grants: { request() { state.requests++; } }, sessions };
  return Object.assign(state, { ctx, capture: createCapture(ctx) });
}

test("no calls on activation, missing protocol or missing grant; no automatic consent request", async (t) => {
  const h = host(t);
  for (const manifest of [{}, { protocols: { sessions: 1 }, grants: ["sessions.read"] },
    { protocols: { sessions: 1 }, grants: ["sessions.write"] }, { grants: ["sessions.read", "sessions.write"] }]) {
    h.manifest = manifest;
    const idle = await h.capture.start(A, "memory");
    assert.equal(idle.manual, true);
    assert.equal(idle.prompt, capturePrompt("memory"));
    assert.equal((await h.capture.poll(A, idle.token)).pending, false);
  }
  assert.deepEqual([h.reads.length, h.sends.length, h.waits.length, h.requests], [0, 0, 0, 0]);
});

test("invalid target, busy session, denied read/write and ambiguous admission do not cause retries", async (t) => {
  const h = host(t);
  assert.equal((await h.capture.start("")).manual, true);
  assert.equal(h.reads.length, 0);
  h.status = "running";
  assert.equal((await h.capture.start(A)).manual, true);
  h.status = "idle";
  h.denyRead = true;
  assert.equal((await h.capture.start(A)).manual, true);
  assert.equal(h.sends.length, 0);
  h.denyRead = false;
  for (const [index, flags] of [{ denyWrite: true }, { admission: "unknown", delivery: "unknown" },
    { admission: "rejected", delivery: "none" }, { ack: { requestId: "other" } }, { ack: { session: target(B) } }].entries()) {
    Object.assign(h, { denyWrite: false, admission: "accepted", delivery: "start_now", ...flags });
    const id = `sess_${index}`;
    const result = await h.capture.start(id);
    assert.equal(result.manual, true);
    assert.doesNotMatch(result.message, /synthetic private/);
    await h.capture.start(id);
    assert.equal((await h.capture.poll(id, result.token)).pending, false);
    assert.equal(h.sends.length, index + 1);
  }
  assert.equal(h.requests, 0);
  assert.equal(h.waits.length, 0);
});

test("missing actions and missing message boundary never send or fall back to history", async (t) => {
  const h = host(t);
  h.actions.pop();
  assert.equal((await h.capture.start(A)).manual, true);
  h.actions.push("sendToSession");
  h.activity = [];
  assert.equal((await h.capture.start(A)).manual, true);
  assert.deepEqual(h.reads.map((r) => r.view), ["summary", "summary", "activity"]);
  assert.equal(h.sends.length, 0);
});

test("pagination cycles or revoked permission stop collection without resending or exposing raw errors", async (t) => {
  const h = host(t);
  const { token } = await h.capture.start(A);
  h.pages.push({ messages: [], nextCursor: "middle" }, { messages: [], nextCursor: "previous" });
  assert.equal((await h.capture.poll(A, token)).result, undefined);
  assert.deepEqual(h.reads.filter((r) => r.view === "messages").map((r) => r.cursor), ["previous", "middle"]);
  const other = await h.capture.start(B);
  h.denyRead = true;
  const response = await h.capture.poll(B, other.token);
  assert.equal(response.pending, false);
  assert.equal(response.result, undefined);
  assert.doesNotMatch(response.message, /synthetic private/);
  assert.equal((await h.capture.poll(B, other.token)).pending, false);
  assert.equal(h.requests, 0);
  assert.equal(h.sends.length, 2);
  assert.equal(h.waits.length, 2);
});

test("queued capture correlates exact target, command and prompt; paginates full text once", async (t) => {
  const h = host(t);
  h.delivery = "queued";
  const [a, b] = await Promise.all([h.capture.start(A), h.capture.start(A)]);
  assert.deepEqual(a, b);
  assert.equal(a.manual, false);
  assert.match(a.message, /排队/);
  assert.deepEqual(h.sends, [{ session: target(A), prompt: a.prompt, requestId: a.token }]);
  assert.deepEqual(h.reads, [{ sessionId: A, view: "summary" }, { session: target(A), view: "activity", limit: 1 }]);
  await assert.rejects(h.capture.start(A, "memory"));
  for (const args of [[B, a.token], [A, "wrong"]]) assert.equal((await h.capture.poll(...args)).pending, false);
  assert.equal(h.waits.length, 0);
  h.outcome = "queued";
  assert.equal((await h.capture.poll(A, a.token)).pending, true);
  assert.equal(h.reads.length, 2);
  assert.deepEqual(h.waits, [{ operations: [h.operation], mode: "all", timeoutMs: 0 }]);
  h.outcome = "completed";
  const full = { ...portable, persona: "长".repeat(1500) };
  const [request, reply] = turn(h.sends[0], { expert: full });
  h.pages.push({ messages: [reply, request, message("tool", reply.text)], nextCursor: "next" },
    { messages: [message("assistant", '{"expert":{"name":"unrelated"}}'), reply] });
  const [first, concurrent] = await Promise.all([h.capture.poll(A, a.token), h.capture.poll(A, a.token)]);
  assert.equal(first.pending, false);
  assert.equal(first.result.expert.persona, full.persona);
  assert.match(first.message, /全局放行.*关闭/);
  assert.equal(concurrent.result, undefined);
  assert.deepEqual(h.reads.slice(-2).map((r) => [r.view, r.cursor]), [["messages", "previous"], ["messages", "next"]]);
  assert.equal((await h.capture.poll(A, a.token)).result, undefined);
  assert.equal(h.sends.length, 1);
  assert.equal(h.requests, 0);
});

test("does not consume another command, session, role, turn, marker or broken JSON", async (t) => {
  const h = host(t);
  for (const scenario of ["operation", "session", "source", "role", "marker", "turn", "missing", "malformed", "failed", "needs_attention"]) {
    const { token } = await h.capture.start(A, "memory");
    const [request, reply] = turn(h.sends.at(-1), { memories: ["长期偏好"] });
    const page = { messages: [request, reply] };
    h.snapshot = {};
    h.outcome = "completed";
    if (scenario === "operation") h.snapshot.operation = { ...h.operation, commandId: "other" };
    if (scenario === "session") page.session = target(B);
    if (scenario === "source") page.session = { ...target(A), sourceServerId: "other" };
    if (scenario === "role") reply.role = "system";
    if (scenario === "marker") reply.text = reply.text.replace(token, "other");
    if (scenario === "turn") page.messages.splice(1, 0, message("user", "new question"));
    if (scenario === "missing") page.messages.shift();
    if (scenario === "malformed") reply.text = reply.text.slice(0, -1);
    if (scenario === "failed" || scenario === "needs_attention") h.outcome = scenario;
    h.pages = [page];
    const response = await h.capture.poll(A, token);
    assert.equal(response.pending, false, scenario);
    assert.equal(response.result, undefined, scenario);
    assert.ok(response.message);
  }
  assert.equal(h.sends.length, 10);
  assert.equal(h.requests, 0);
});

test("simultaneous captures stay independent and expired requests never read or resend", async (t) => {
  const h = host(t);
  const a = await h.capture.start(A, "memory");
  const b = await h.capture.start(B);
  assert.notEqual(a.token, b.token);
  assert.equal((await h.capture.poll(A, b.token)).result, undefined);
  const messages = turn(h.sends[0], { memories: ["按项目汇总"] });
  h.pages.push({ messages });
  assert.deepEqual((await h.capture.poll(A, a.token)).result, { memories: ["按项目汇总"] });
  assert.deepEqual(parseCandidate(messages[1].text, "memory"), { memories: ["按项目汇总"] });
  const later = Date.now() + 10 * 60 * 1000;
  t.mock.method(Date, "now", () => later);
  assert.equal((await h.capture.poll(B, b.token)).pending, false);
  assert.equal(h.sends.length, 2);
  assert.equal(h.waits.length, 1);
});
