// reapply 二轮重打的纯函数回归测试（2026-12-09 施工项 1）。
//
// ★ 设计参照 realMisakaMikoto-dsh-purge 修复 7（Apache-2.0）：首轮 apply 后若有失败项，
//   等 400ms 只重打失败子集，报告按 patch_id 合并，仍失败则如实上报。
//   重试接线在 reapplyInstalled 内部（options.retryFailed !== false 时生效）；
//   这里钉住两个纯函数的行为，以及 rolled_back（patch_id=0）不误触发单条重试的语义。
import { test } from "node:test";
import assert from "node:assert/strict";
import { failedPatchIds, mergeApplyReports, REAPPLY_RETRY_DELAY_MS } from "../lib/reapply.js";

test("REAPPLY_RETRY_DELAY_MS 固定为 400ms（与修复 7 设计一致）", () => {
  assert.equal(REAPPLY_RETRY_DELAY_MS, 400);
});

test("failedPatchIds：patch_id 与 id 双字段都认，缺 id 的行跳过", () => {
  const ids = failedPatchIds({
    failed: [
      { patch_id: 12, status: "pattern_not_found" },
      { id: 27, status: "pending" },
      { status: "unknown" },
    ],
  });
  assert.deepEqual([...ids].sort((a, b) => a - b), [12, 27]);
});

test("failedPatchIds：rolled_back 行（patch_id=0）收集后查不到真实补丁，不构成重试", () => {
  // 整次事务回滚需要人看，盲目把全部补丁当"失败子集"重打是修复 7 明确避免的行为。
  const ids = failedPatchIds({ failed: [{ patch_id: 0, status: "rolled_back" }] });
  assert.equal(ids.size, 1);
  assert.ok(ids.has(0));
});

test("mergeApplyReports：二轮结果覆盖一轮失败行，未失败行原样保留", () => {
  const first = [
    { patch_id: 1, status: "applied" },
    { patch_id: 2, status: "pattern_not_found" },
    { patch_id: 3, status: "already" },
  ];
  const second = [{ patch_id: 2, status: "applied" }];
  const merged = mergeApplyReports(first, second);
  assert.equal(merged.length, 3);
  assert.equal(merged.find((r) => r.patch_id === 2).status, "applied");
  assert.equal(merged.find((r) => r.patch_id === 1).status, "applied");
  assert.equal(merged.find((r) => r.patch_id === 3).status, "already");
});

test("mergeApplyReports：二轮出现一轮没有的行也会并入", () => {
  const merged = mergeApplyReports(
    [{ patch_id: 1, status: "applied" }],
    [{ patch_id: 9, status: "already" }],
  );
  assert.equal(merged.length, 2);
});
