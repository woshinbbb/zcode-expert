import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  clearExpertSessionAssignments, clearSessionExpert, deleteExpert, deleteUserExpert, followProject,
  getSessionExpert, isSessionExplicit, listSessionAssignments, readSessionState, resolveExpert,
  saveUserExpert, setExpertSessions, setSessionExpert, setSessionExperts, writeJsonAtomic,
} from "../scripts/expert-store.mjs";
import { bindingValue, commitEdit } from "../scripts/expert-editor.mjs";
import { loadDraft, saveDraft } from "../scripts/expert-preferences.mjs";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "expert-team-store-"));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const [plugin, data, projectPath] = ["plugin", "data", "project"].map(dir => path.join(root, dir));
  writeJsonAtomic(path.join(plugin, "experts", "guide.json"), { id: "guide", name: "内置指导" });
  const a = saveUserExpert(data, { id: "a", name: "Alpha" });
  saveUserExpert(data, { id: "b", name: "乙" });
  saveUserExpert(data, { id: "p", name: "默认", projectPaths: [projectPath] });
  return {
    plugin, data, a, projectPath,
    session: sid => path.join(data, "sessions", `${sid}.json`),
    use: (sid, ids) => setSessionExperts(plugin, data, sid, ids),
    resolve: (sid, scope = projectPath) => resolveExpert(plugin, data, sid, { projectPath: scope }),
    value: sid => bindingValue(data, sid),
    edit: (base, changes) => commitEdit(plugin, data, {
      expert: { ...base, name: "改名" }, editingId: base.id, expectedRevision: base.updatedAt, changes,
    }),
  };
}

const idsOf = experts => experts.map(expert => expert.id);
const read = file => JSON.parse(fs.readFileSync(file, "utf8"));

test("多选按首次出现顺序去重，单选、关闭、跟随项目之间切换不遗留旧字段", t => {
  const f = fixture(t);
  const { data, plugin, resolve, use, value } = f;
  assert.equal(value("s"), "");
  assert.equal(resolve("s").mode, "auto");
  assert.deepEqual(idsOf(resolve("s").experts), ["p"]);
  assert.deepEqual(resolve("").experts, []);
  assert.equal(setSessionExpert(plugin, data, "s", "Alpha").id, "a");
  assert.equal(value("s"), "a");
  const ids = ["guide", "b", "a"];
  assert.deepEqual(idsOf(use("s", ["guide", "b", "guide", "a", "b"])), ids);
  const state = readSessionState(data, "s");
  assert.deepEqual(state.expertIds, ids);
  assert.equal(state.explicit, true);
  assert.ok(!Object.hasOwn(state, "expertId") && !Object.hasOwn(state, "expertName"));
  assert.equal(value("s"), JSON.stringify(ids));
  assert.equal(isSessionExplicit(data, "s"), true);
  const team = resolve("s");
  assert.equal(team.mode, "team");
  assert.equal(team.expert, null);
  assert.equal(getSessionExpert(plugin, data, "s"), null);
  assert.deepEqual(idsOf(team.experts), ids);
  assert.deepEqual(team.missingIds, []);
  assert.deepEqual(team.projectDefaultExpertIds, ["p"]);
  assert.deepEqual({ ...listSessionAssignments(data) }, { guide: ["s"], b: ["s"], a: ["s"] });
  use("s", ["a", "a"]);
  assert.equal(resolve("s").mode, "manual");
  assert.deepEqual(resolve("s").experts, [resolve("s").expert]);
  assert.equal(readSessionState(data, "s").expertName, "Alpha");
  assert.ok(!Object.hasOwn(readSessionState(data, "s"), "expertIds"));
  use("s", ids);
  setSessionExpert(plugin, data, "s", "乙");
  assert.equal(value("s"), "b");
  use("s", ids);
  clearSessionExpert(data, "s");
  assert.equal(value("s"), null);
  assert.equal(resolve("s").mode, "off");
  assert.deepEqual(resolve("s").experts, []);
  assert.ok(!Object.hasOwn(readSessionState(data, "s"), "expertIds"));
  use("s", ids);
  followProject(data, "s");
  assert.equal(isSessionExplicit(data, "s"), false);
  assert.equal(resolve("s").expert.id, "p");
  assert.deepEqual(Object.keys(listSessionAssignments(data)), []);
});

test("项目继承只聚合最具体目录的成员，顺序稳定且不写会话覆盖", t => {
  const f = fixture(t);
  const child = path.join(f.projectPath, "child");
  const leaf = path.join(child, "leaf");
  saveUserExpert(f.data, { id: "b", name: "乙", projectPaths: [child] });
  saveUserExpert(f.data, { id: "a", name: "甲", projectPaths: [f.projectPath, child, `${child}/`] });
  const checkInherited = () => {
    const state = f.resolve("s", leaf);
    assert.equal(state.mode, "team");
    assert.equal(state.explicit, false);
    assert.equal(state.expert, null);
    assert.deepEqual(idsOf(state.experts), ["a", "b"]);
    assert.deepEqual(state.teamIds, ["a", "b"]);
    assert.deepEqual(state.projectDefaultExpertIds, ["a", "b"]);
    assert.equal(f.value("s"), "");
    assert.equal(fs.existsSync(f.session("s")), false);
  };
  checkInherited();
  saveUserExpert(f.data, { id: "a", name: "甲改名", projectPaths: [child, f.projectPath] });
  checkInherited();
  assert.deepEqual(idsOf(f.resolve("s").experts), ["a", "p"]);
  assert.deepEqual(idsOf(f.resolve("s", `${f.projectPath}-other`).experts), []);
  f.use("s", ["b", "a"]);
  assert.equal(f.resolve("s", leaf).explicit, true);
  assert.deepEqual(f.resolve("s", leaf).teamIds, ["b", "a"]);
  f.use("s", ["p"]);
  assert.equal(f.resolve("s", leaf).expert.id, "p");
  clearSessionExpert(f.data, "s");
  assert.equal(f.resolve("s", leaf).mode, "off");
  assert.deepEqual(f.resolve("s", leaf).experts, []);
  followProject(f.data, "s");
  checkInherited();
  assert.deepEqual(Object.keys(listSessionAssignments(f.data)), []);
});

test("多选仅接受精确合法 ID 的非空数组，拒绝无效输入不改原值，不限制成员数量", t => {
  const f = fixture(t);
  const ids = Array.from({ length: 100 }, (_, i) => `x-${i}`);
  for (const id of ids) writeJsonAtomic(path.join(f.data, "experts", `${id}.json`), { id, name: id });
  f.use("s", ids);
  assert.deepEqual(idsOf(f.resolve("s").experts), ids);
  const before = fs.readFileSync(f.session("s"));
  for (const input of [null, "a", {}, [], Array(2), ["Alpha"], ["a", "A"], ["a", "b "], ["a", ""],
    ["a", "../b"], ["a", "missing"], ["a", 1], ["a", null], ["a", ["b"]], ["a", { id: "b" }]]) {
    assert.throws(() => f.use("s", input), /专家/);
  }
  assert.deepEqual(fs.readFileSync(f.session("s")), before);
});

test("绑定成员暂时缺失时不自动降级、不匹配项目，仍保留完整的有序绑定快照", t => {
  const f = fixture(t);
  const ids = ["b", "guide", "a"];
  f.use("s", ids);
  for (const id of ["a", "b"]) fs.rmSync(path.join(f.data, "experts", `${id}.json`));
  const team = f.resolve("s");
  assert.equal(team.mode, "team");
  assert.equal(team.expert, null);
  assert.deepEqual(idsOf(team.experts), ["guide"]);
  assert.deepEqual(team.missingIds, ["b", "a"]);
  assert.equal(f.value("s"), JSON.stringify(ids));
  assert.deepEqual(listSessionAssignments(f.data).b, ["s"]);
  deleteExpert(f.plugin, f.data, "guide");
  assert.equal(f.resolve("s").mode, "team");
  assert.deepEqual(f.resolve("s").experts, []);
  assert.deepEqual(f.resolve("s").missingIds, ["b", "a"]);
});

test("旧版指定、关闭和第二版会话首次改写前留存备份，反复切换不覆盖原始记录", t => {
  const f = fixture(t);
  const old = {
    manual: { sessionId: "manual", expertId: "b" },
    off: { sessionId: "off", expertId: null, explicit: true },
    v2: { sessionId: "v2", expertId: "guide", expertName: "内置指导", schemaVersion: 2, explicit: true, note: "保留" },
  };
  for (const [sid, state] of Object.entries(old)) writeJsonAtomic(f.session(sid), state);
  assert.equal(f.value("manual"), "b");
  assert.equal(f.value("off"), null);
  assert.equal(f.value("v2"), "guide");
  const backup = path.join(f.data, "before-upgrade");
  assert.equal(fs.existsSync(backup), false);
  for (const [sid, state] of Object.entries(old)) {
    f.use(sid, ["a", "b"]);
    if (sid === "v2") assert.equal(read(f.session(sid)).note, "保留");
    clearSessionExpert(f.data, sid);
    followProject(f.data, sid);
    assert.deepEqual(read(path.join(backup, "sessions", `${sid}.json`)), state);
  }
});

test("批量绑定只追加或移除本人；解绑最后一人恢复项目，删除最后一人明确关闭", t => {
  const { plugin, data, use, resolve, value } = fixture(t);
  use("one", ["guide", "b"]);
  use("two", ["b"]);
  clearSessionExpert(data, "three");
  const bind = sessions => setExpertSessions(plugin, data, "a", sessions);
  assert.deepEqual(bind(["two", "one", "one", "three"]), ["two", "one", "three"]);
  assert.equal(value("one"), '["guide","b","a"]');
  assert.equal(value("two"), '["b","a"]');
  assert.equal(value("three"), "a");
  bind(["two"]);
  assert.equal(value("one"), '["guide","b"]');
  assert.equal(resolve("three").mode, "auto");
  assert.equal(resolve("three").expert.id, "p");
  use("three", ["a", "b", "guide"]);
  use("four", ["b"]);
  deleteExpert(plugin, data, "b");
  assert.equal(value("one"), "guide");
  assert.equal(readSessionState(data, "one").expertName, "内置指导");
  assert.equal(value("two"), "a");
  assert.equal(value("three"), '["a","guide"]');
  assert.equal(resolve("four").mode, "off");
  deleteExpert(plugin, data, "guide");
  assert.equal(value("one"), null);
  assert.equal(value("three"), "a");
  use("three", ["p", "a"]);
  deleteUserExpert(data, "a");
  assert.equal(value("two"), null);
  assert.equal(value("three"), "p");
  assert.equal(clearExpertSessionAssignments(data, "p"), 1);
  assert.equal(value("three"), null);
});

test("旧草稿的单值快照可与团队快照一起提交，编辑仅改本人绑定，保留成员顺序", t => {
  const f = fixture(t);
  f.use("single", ["b"]);
  f.use("team", ["guide", "b"]);
  f.use("remove", ["b", "a", "guide"]);
  f.use("last", ["a"]);
  clearSessionExpert(f.data, "off");
  const baseBindings = { single: "b", auto: "", off: null, last: "a", team: f.value("team"), remove: f.value("remove") };
  saveDraft(f.data, "draft-team", 0, { baseBindings, boundSessionIds: ["single", "auto", "off", "team"] });
  const { draft } = loadDraft(f.data, "draft-team");
  const changes = Object.entries(draft.baseBindings).map(([sessionId, previous]) => ({
    sessionId, previous, bind: draft.boundSessionIds.includes(sessionId),
  }));
  const next = f.edit(f.a, changes);
  assert.equal(f.value("single"), '["b","a"]');
  assert.equal(f.value("team"), '["guide","b","a"]');
  assert.equal(f.value("remove"), '["b","guide"]');
  assert.equal(f.value("last"), "");
  assert.equal(f.value("auto"), "a");
  assert.equal(f.value("off"), "a");
  f.edit(next, [{ sessionId: "single", previous: f.value("single"), bind: false }]);
  assert.equal(f.value("single"), "b");
});

test("按完整有序快照检查冲突；旧单值、成员调序、非本人解绑和重复变更均拒绝整批写入", t => {
  const f = fixture(t);
  f.use("s", ["guide", "b"]);
  const first = { sessionId: "new", previous: "", bind: true };
  for (const previous of ["guide", '["b","guide"]', '["guide","a"]', ["guide", "b"], "", null]) {
    assert.throws(() => f.edit(f.a, [first, { sessionId: "s", previous, bind: true }]), /绑定已变化/);
  }
  assert.throws(() => f.edit(f.a, [first, { sessionId: "s", previous: f.value("s"), bind: false }]), /其他专家/);
  assert.throws(() => f.edit(f.a, [first, first]), /变更无效/);
  assert.equal(f.value("new"), "");
  assert.equal(f.value("s"), '["guide","b"]');
  assert.deepEqual(read(path.join(f.data, "experts", "a.json")), f.a);
});

test("批量提交途中另一窗口调整后续会话时，回滚本次修改并保留对方的调整", t => {
  const f = fixture(t);
  f.use("first", ["b"]);
  f.use("second", ["b", "guide"]);
  const changes = ["first", "second"].map(sessionId => ({ sessionId, previous: f.value(sessionId), bind: true }));
  const rename = fs.renameSync;
  let switched = false;
  t.mock.method(fs, "renameSync", (from, to) => {
    rename(from, to);
    if (!switched && to === f.session("first")) {
      switched = true;
      f.use("second", ["guide", "b"]);
    }
  });
  assert.throws(() => f.edit(f.a, changes), /绑定已变化/);
  assert.equal(f.value("first"), "b");
  assert.equal(f.value("second"), '["guide","b"]');
  assert.deepEqual(read(path.join(f.data, "experts", "a.json")), f.a);
});

test("写入中途失败时恢复专家、已改写及已移除的原文件，清理本次新建文件", t => {
  const f = fixture(t);
  fs.mkdirSync(path.dirname(f.session("s")), { recursive: true });
  const legacy = '{"sessionId":"s","expertId":"b"}';
  fs.writeFileSync(f.session("s"), legacy);
  f.use("last", ["a"]);
  const last = fs.readFileSync(f.session("last"));
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (to === f.session("bad")) throw new Error("模拟写入失败");
    rename(from, to);
  });
  const changes = ["s", "last", "new", "bad"].map(sessionId => ({
    sessionId, previous: f.value(sessionId), bind: sessionId !== "last",
  }));
  assert.throws(() => f.edit(f.a, changes), /模拟写入失败/);
  assert.deepEqual(read(path.join(f.data, "experts", "a.json")), f.a);
  assert.equal(fs.readFileSync(f.session("s"), "utf8"), legacy);
  assert.deepEqual(fs.readFileSync(f.session("last")), last);
  assert.equal(fs.existsSync(f.session("new")), false);
  assert.equal(fs.existsSync(f.session("bad")), false);
  assert.throws(() => setExpertSessions(f.plugin, f.data, "a", ["s", "bad"]), /模拟写入失败/);
  assert.deepEqual(fs.readFileSync(f.session("last")), last);
  assert.equal(fs.readFileSync(f.session("s"), "utf8"), legacy);
  assert.throws(() => commitEdit(f.plugin, f.data, {
    expert: { id: "new", name: "新专家" }, changes: changes.slice(-2),
  }), /模拟写入失败/);
  assert.equal(fs.existsSync(path.join(f.data, "experts", "new.json")), false);
  assert.equal(fs.existsSync(f.session("new")), false);
});

test("隐藏内置专家失败时恢复原团队和单选绑定", t => {
  const f = fixture(t);
  f.use("team", ["b", "guide", "a"]);
  f.use("single", ["guide"]);
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (to === path.join(f.data, "settings.json")) throw new Error("模拟设置保存失败");
    rename(from, to);
  });
  assert.throws(() => deleteExpert(f.plugin, f.data, "guide"), /模拟设置保存失败/);
  assert.equal(f.value("team"), '["b","guide","a"]');
  assert.equal(f.resolve("single").expert.id, "guide");
});
