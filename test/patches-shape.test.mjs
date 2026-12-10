// 补丁表结构与顺序的回归测试。
// 顺序即应用顺序，改动这里必须同时说明为什么不会改变宿主行为。
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ALL_PATCHES,
  PATCHES,
  CODE_PATCHES,
  ENGINE_PATCHES,
  NEW_TOOL_PATCHES,
} from "../lib/patches/index.js";

// 拆分前（lib/core.js 内联时代）的补丁 id 顺序，冻结在此。
const EXPECTED_ORDER = [
  1, 2, 3, 4, 43, 76, 70, 73, 71, 5, 6, 7,
  8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19,
  21, 22, 23, 24, 25, 26, 80, 28, 32, 29, 30, 31,
  33, 34, 35, 36, 37, 92, 38, 39, 40, 42, 45, 46,
  47, 48, 49, 50, 51, 52, 53, 54, 55, 74, 66, 83,
  84, 67, 68, 69, 72, 56, 77, 75, 57, 58, 59, 60,
  61, 62, 63, 64, 65, 78, 82, 85, 86, 87, 88, 89,
  90, 91, 93, 94, 95, 96, 97, 98, 99, 100, 101,
];

test("补丁总数固定为 95 条", () => {
  assert.equal(ALL_PATCHES.length, 95);
});

test("四个模块的条数与分组一致", () => {
  assert.equal(PATCHES.length, 10);
  assert.equal(CODE_PATCHES.length, 3);
  assert.equal(ENGINE_PATCHES.length, 8);
  assert.equal(NEW_TOOL_PATCHES.length, 74);
  assert.equal(
    PATCHES.length + CODE_PATCHES.length + ENGINE_PATCHES.length + NEW_TOOL_PATCHES.length,
    ALL_PATCHES.length,
  );
});

test("应用顺序与拆分前逐条一致", () => {
  assert.deepEqual(ALL_PATCHES.map((p) => p.id), EXPECTED_ORDER);
});

test("补丁 id 唯一", () => {
  const ids = ALL_PATCHES.map((p) => p.id);
  assert.equal(new Set(ids).size, ids.length);
});

test("每条补丁具备必需字段", () => {
  for (const p of ALL_PATCHES) {
    assert.equal(typeof p.id, "number", `id 必须是数字: ${p.name}`);
    assert.equal(typeof p.name, "string", `缺 name: id ${p.id}`);
    assert.ok(typeof p.layer === "string" && p.layer.length > 0, `缺 layer: id ${p.id}`);
    assert.ok(p.file !== undefined, `缺 file: id ${p.id}`);
    assert.ok(
      p.replacements !== undefined || (p.patterns !== undefined && p.replace !== undefined),
      `既无 replacements 也无 patterns+replace: id ${p.id}`,
    );
  }
});

test("replacements 的每一项都有 pattern 与 replace", () => {
  for (const p of ALL_PATCHES) {
    for (const [i, r] of (p.replacements ?? []).entries()) {
      assert.ok(r.pattern !== undefined, `id ${p.id} replacements[${i}] 缺 pattern`);
      assert.ok(r.replace !== undefined, `id ${p.id} replacements[${i}] 缺 replace`);
    }
  }
});

test("补丁对象不在模块之间复用引用", () => {
  const all = [...PATCHES, ...CODE_PATCHES, ...ENGINE_PATCHES, ...NEW_TOOL_PATCHES];
  assert.equal(new Set(all).size, all.length);
});

test("文档 docs/patch-order.md 的顺序与代码一致", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const doc = fs.readFileSync(path.join(import.meta.dirname, "..", "docs", "patch-order.md"), "utf8");
  const docIds = [...doc.matchAll(/^\| \d+ \| (\d+) \|/gm)].map((m) => Number(m[1]));
  assert.deepEqual(docIds, EXPECTED_ORDER, "改了补丁顺序或增删补丁后需重跑 npm run patch-order");
});
