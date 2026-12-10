// lib/patch-matrix.js 回归：目标解析、状态优先级、safe diff、聚合。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const imp = (rel) => import(pathToFileURL(path.join(import.meta.dirname, "..", rel)).href);

function tmpHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "patch-mx-"));
  fs.mkdirSync(path.join(home, "dsh-purge"), { recursive: true });
  return home;
}

function writeConfig(home, obj) {
  const file = path.join(home, "dsh-purge", "patch-matrix.json");
  fs.writeFileSync(file, typeof obj === "string" ? obj : JSON.stringify(obj));
  return file;
}

function writeOverrides(home, obj) {
  fs.writeFileSync(path.join(home, "dsh-purge", "patch-overrides.json"), JSON.stringify(obj));
}

// 可控的小补丁表：一条 replacements、一条 patterns、一条 retired、一条 disabled。
const SAMPLE = [
  {
    id: 1, name: "REPL", replacements: [
      { pattern: "alpha", replace: "A" },
      { pattern: /beta/gi, replace: "B" },
    ],
  },
  { id: 2, name: "PAT", patterns: ["gamma"], replace: "C" },
  { id: 3, name: "RET", retired: true, replacements: [{ pattern: "delta", replace: "D" }] },
  { id: 4, name: "OFF", disabled: true, replacements: [{ pattern: "eps", replace: "E" }] },
];

test("无 home / 无配置用默认目标，状态 declared", async () => {
  const m = await imp("lib/patch-matrix.js");
  m.clearMatrixCache();
  assert.deepEqual(m.DEFAULT_TARGETS, ["0.2.2-rc.3", "0.2.2-rc.4", "0.2.2-rc.5"]);
  const rows = m.buildPatchMatrix({ patches: SAMPLE });
  assert.ok(rows.length > 0);
  assert.ok(rows.every((r) => m.DEFAULT_TARGETS.includes(r.dsh_target)));
  assert.ok(rows.every((r) => [m.STATUS.DECLARED, m.STATUS.NA].includes(r.status)));
  // 普通补丁 declared；retired/disabled 补丁即使无实测也落 na。
  assert.ok(rows.filter((r) => r.patch_id === 1 || r.patch_id === 2)
    .every((r) => r.status === m.STATUS.DECLARED));
  assert.ok(rows.filter((r) => r.patch_id === 3 || r.patch_id === 4)
    .every((r) => r.status === m.STATUS.NA));
  assert.equal(rows.filter((r) => r.patch_id === 1).length, 2 * m.DEFAULT_TARGETS.length);
});

test("显式 targets 优先于配置目标", async () => {
  const m = await imp("lib/patch-matrix.js");
  const home = tmpHome();
  m.clearMatrixCache();
  writeConfig(home, { targets: ["9.9.9"] });
  const rows = m.buildPatchMatrix({ home, targets: ["ONE", "TWO"], patches: SAMPLE });
  const targets = [...new Set(rows.map((r) => r.dsh_target))];
  assert.deepEqual(targets, ["ONE", "TWO"]);
});

test("配置 targets 在缺省时生效，空目标回退默认", async () => {
  const m = await imp("lib/patch-matrix.js");
  const home = tmpHome();
  m.clearMatrixCache();
  writeConfig(home, { targets: ["rcX", "", 42, "rcY"] });
  const rows = m.buildPatchMatrix({ home, patches: SAMPLE });
  assert.deepEqual([...new Set(rows.map((r) => r.dsh_target))], ["rcX", "rcY"]);
  m.clearMatrixCache();
  writeConfig(home, { targets: [] });
  const rows2 = m.buildPatchMatrix({ home, patches: SAMPLE });
  assert.deepEqual([...new Set(rows2.map((r) => r.dsh_target))], m.DEFAULT_TARGETS);
});

test("hits 表按 target/id/index 落状态，非法键与状态被过滤", async () => {
  const m = await imp("lib/patch-matrix.js");
  const home = tmpHome();
  m.clearMatrixCache();
  writeConfig(home, {
    targets: ["T"],
    hits: {
      T: {
        "1": { "0": "hit", "1": "miss", "9": "hit", x: "hit" },
        __proto__: { "0": "hit" },
        "2": { "0": "bogus" },
      },
    },
  });
  const cfg = m.readMatrixConfig(home);
  // "9" 是合法数字键，读配置时不丢弃；只是 SAMPLE 里没有 index 9，不会进矩阵行。
  assert.deepEqual(cfg.hits.T, { "1": { "0": "hit", "1": "miss", "9": "hit" } });
  const rows = m.buildPatchMatrix({ home, patches: SAMPLE });
  const byKey = new Map(rows.map((r) => [`${r.patch_id}/${r.pattern_key}`, r.status]));
  assert.equal(byKey.get("1/0"), "hit");
  assert.equal(byKey.get("1/1"), "miss");
  assert.equal(byKey.get("2/0"), "declared"); // bogus 状态被丢弃
});

test("overridden 优先于 hits 与声明状态，且改变 pattern 指纹", async () => {
  const m = await imp("lib/patch-matrix.js");
  const home = tmpHome();
  m.clearMatrixCache();
  writeConfig(home, { targets: ["T"], hits: { T: { "1": { "0": "miss" } } } });
  writeOverrides(home, { "1": { "0": { pattern: "alpha-v2" } } });
  const rows = m.buildPatchMatrix({ home, patches: SAMPLE });
  const row = rows.find((r) => r.patch_id === 1 && r.pattern_key === "0");
  assert.equal(row.status, m.STATUS.OVERRIDDEN);
  assert.equal(row.overridden, true);
  const baseRows = m.buildPatchMatrix({ patches: SAMPLE, targets: ["T"] });
  const base = baseRows.find((r) => r.patch_id === 1 && r.pattern_key === "0");
  assert.notEqual(row.pattern_sha256_12, base.pattern_sha256_12);
});

test("retired / disabled 补丁落 na，即使 hits 声明 hit 也保留实测", async () => {
  const m = await imp("lib/patch-matrix.js");
  const home = tmpHome();
  m.clearMatrixCache();
  writeConfig(home, { targets: ["T"], hits: { T: { "3": { "0": "hit" } } } });
  const rows = m.buildPatchMatrix({ home, patches: SAMPLE });
  const byId = (id) => rows.find((r) => r.patch_id === id);
  assert.equal(byId(3).status, "hit"); // 实测优先于 na
  assert.equal(byId(4).status, "na"); // 无实测时 retired/disabled → na
});

test("patternEntriesOf：replacements 优先、patterns 回退、regex 标记", async () => {
  const m = await imp("lib/patch-matrix.js");
  const repl = m.patternEntriesOf(SAMPLE[0]);
  assert.deepEqual(repl.map((e) => e.index), ["0", "1"]);
  assert.equal(repl[0].kind, "string");
  assert.equal(repl[1].kind, "regex");
  const pat = m.patternEntriesOf(SAMPLE[1]);
  assert.deepEqual(pat.map((e) => e.index), ["0"]);
  assert.equal(pat[0].kind, "array");
});

test("matrixKey 唯一，matrixDiff 报 added/removed/changed/clean", async () => {
  const m = await imp("lib/patch-matrix.js");
  const a = [
    { patch_id: 1, pattern_key: "0", dsh_target: "T", status: "hit", pattern_sha256_12: "aaa" },
    { patch_id: 2, pattern_key: "0", dsh_target: "T", status: "declared", pattern_sha256_12: "bbb" },
  ];
  const b = [
    { ...a[0] },
    { ...a[1], status: "hit" },
    { patch_id: 3, pattern_key: "0", dsh_target: "T", status: "declared", pattern_sha256_12: "ccc" },
  ];
  assert.equal(m.matrixKey(a[0]), "1/0@T");
  const d1 = m.matrixDiff(a, b);
  assert.equal(d1.added.length, 1);
  assert.equal(d1.removed.length, 0);
  assert.equal(d1.changed.length, 1);
  assert.equal(d1.clean, false);
  const d2 = m.matrixDiff(b, a);
  assert.equal(d2.removed.length, 1);
  const d3 = m.matrixDiff(a, a.map((r) => ({ ...r })));
  assert.equal(d3.clean, true);
});

test("summarizeMatrix 按 target/status 聚合", async () => {
  const m = await imp("lib/patch-matrix.js");
  const rows = m.buildPatchMatrix({ patches: SAMPLE, targets: ["T1", "T2"] });
  const s = m.summarizeMatrix(rows);
  assert.equal(s.total, rows.length);
  assert.deepEqual(s.byTarget, { T1: 5, T2: 5 });
  assert.equal(Object.values(s.byStatus).reduce((a, b) => a + b, 0), rows.length);
});

test("坏 JSON / 超大配置回退空，不抛错", async () => {
  const m = await imp("lib/patch-matrix.js");
  const home = tmpHome();
  m.clearMatrixCache();
  writeConfig(home, "{not json");
  assert.deepEqual(m.readMatrixConfig(home), { targets: [], hits: {} });
  m.clearMatrixCache();
  writeConfig(home, "x".repeat(131073));
  assert.deepEqual(m.readMatrixConfig(home), { targets: [], hits: {} });
  m.clearMatrixCache();
  assert.deepEqual(m.readMatrixConfig(tmpHome()), { targets: [], hits: {} });
});
