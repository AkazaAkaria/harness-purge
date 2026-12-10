// 补丁「软成功 / 就绪」判据的回归测试。
//
// ★ 起因：#3（SCOPE_INTRO）在面板上报「还有 1 项代码补丁没对上当前版本」，
//   但它自己的注释写着「本条退休：pattern 不命中时按 na 处理，不再刷 drifted 红字」。
//   实测（见 docs/patch-soft-verdict-alignment.md）：
//     patchStatus(aiBase)[3]          = "na"      ← 状态页路径：已经是「不适用」
//     isPatchResultSoftOk(skipped, #3) = false     ← apply 路径：却判成硬失败
//   两条判定源对同一条补丁给出相反结论 ⇒ 面板红字停不下来。
//
// ★ 这组用例同时钉住**方向**：只有显式声明「当前版本不需要」的补丁才享受跳过；
//   没声明的普通补丁仍然算失败（补洞只能放宽这一类，不能把真漂移一起洗掉）。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  isPatchResultSoftOk,
  patchStatusReady,
  summarizeApplyReport,
} from "../lib/core.js";
import { ALL_PATCHES } from "../lib/patches/index.js";

/** 造一条最小补丁：只有 replacements，没有 optional / settleWhenAbsent 等声明。 */
function plainPatch(over = {}) {
  return {
    id: 9001,
    name: "PROBE_PLAIN",
    file: "probe",
    replacements: [{ pattern: "const ORIGINAL = 1;", replace: "const ORIGINAL = 2;" }],
    ...over,
  };
}

const SELF_MARKED = plainPatch({
  id: 9002,
  replacements: [{ pattern: "  // [dsh-purge] mine\n  const X = 1;", replace: "  const X = 2;" }],
});

test("isPatchResultSoftOk：settleWhenAbsent 的补丁判 skipped 时是软成功（#3 回归）", () => {
  const p = plainPatch({ id: 9003, settleWhenAbsent: true });
  assert.equal(isPatchResultSoftOk({ patch_id: p.id, status: "skipped" }, p), true);
});

test("isPatchResultSoftOk：silentWhenMissing 的补丁判 skipped 时是软成功", () => {
  const p = plainPatch({ id: 9004, silentWhenMissing: true });
  assert.equal(isPatchResultSoftOk({ patch_id: p.id, status: "skipped" }, p), true);
});

test("isPatchResultSoftOk：optional 与自标记型撤销补丁仍是软成功（既有行为不回归）", () => {
  assert.equal(isPatchResultSoftOk({ patch_id: 9005, status: "skipped" }, plainPatch({ id: 9005, optional: true })), true);
  assert.equal(isPatchResultSoftOk({ patch_id: SELF_MARKED.id, status: "skipped" }, SELF_MARKED), true);
});

test("isPatchResultSoftOk：★没声明「当前版本不需要」的普通补丁判 skipped 仍然算失败", () => {
  // 方向性断言：补洞只放宽显式声明过的那一类，不能把普通补丁的失败一起洗掉。
  assert.equal(isPatchResultSoftOk({ patch_id: 9001, status: "skipped" }, plainPatch()), false);
});

test("isPatchResultSoftOk：drifted 仍是软成功、strictFiles 的 pattern_not_found 仍是失败（既有行为不回归）", () => {
  assert.equal(isPatchResultSoftOk({ patch_id: 9001, status: "drifted" }, plainPatch()), true);
  assert.equal(
    isPatchResultSoftOk({ patch_id: 9006, status: "pattern_not_found" }, plainPatch({ id: 9006, strictFiles: true })),
    false,
  );
});

test("patchStatusReady：skipped 只在「当前版本不需要」时才算就绪", () => {
  assert.equal(patchStatusReady("skipped", plainPatch({ id: 9007, settleWhenAbsent: true })), true);
  assert.equal(patchStatusReady("skipped", plainPatch({ id: 9008, silentWhenMissing: true })), true);
  assert.equal(patchStatusReady("skipped", plainPatch()), false, "普通补丁的 skipped 不该算就绪");
});

test("summarizeApplyReport：settleWhenAbsent 的补丁不落 failed，落 soft", () => {
  const p = plainPatch({ id: 9009, settleWhenAbsent: true });
  const sum = summarizeApplyReport([{ patch_id: p.id, name: p.name, status: "skipped" }], [p]);
  assert.deepEqual(sum.failed.map((r) => r.patch_id), []);
  assert.deepEqual(sum.soft.map((r) => r.patch_id), [p.id]);
});

test("真实 #3（SCOPE_INTRO）：settleWhenAbsent 已声明 ⇒ 不再被算成失败", () => {
  const p3 = ALL_PATCHES.find((p) => p.id === 3);
  assert.ok(p3, "#3 必须仍在补丁清单里");
  assert.equal(p3.settleWhenAbsent, true, "#3 声明的退休语义还在");
  // apply 路径把这类补丁归成 skipped；这一步不得再判成硬失败。
  assert.equal(isPatchResultSoftOk({ patch_id: 3, name: p3.name, status: "skipped" }, p3), true);
  const sum = summarizeApplyReport([{ patch_id: 3, name: p3.name, status: "skipped" }], ALL_PATCHES);
  assert.deepEqual(sum.failed.map((r) => r.patch_id), [], "#3 不该再出现在 failed 列表里");
});

test("真实 #3：状态页判 na（当前版本不适用），apply 侧判软成功 —— 两条路径不再互相打脸", () => {
  const p3 = ALL_PATCHES.find((p) => p.id === 3);
  assert.equal(patchStatusReady("na", p3), false, "na 表示不适用于当前宿主，本就不算就绪");
  // 关键一致性：状态页说「不适用」，apply 侧不许说「失败」。
  assert.equal(isPatchResultSoftOk({ patch_id: 3, status: "skipped" }, p3), true);
});

test("集成：真实桌面宿主上 #3 判 na 且不进 failed（宿主不存在时跳过）", () => {
  const aiBase = "D:/software_tools/DeepSeek Harness/resources/app/dsh/node_modules/@deepseek-ai";
  const target = `${aiBase}/dsh-agent-instructions/lib/index.js`;
  if (!fs.existsSync(target)) return; // 无宿主可验时不硬失败
  const p3 = ALL_PATCHES.find((p) => p.id === 3);
  const row = { patch_id: 3, name: p3.name, status: "skipped" };
  assert.equal(isPatchResultSoftOk(row, p3), true);
  const sum = summarizeApplyReport([row], ALL_PATCHES);
  assert.deepEqual(sum.failed.map((r) => r.patch_id), []);
});
