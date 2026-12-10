// 多版本形态覆盖的回归测试。
// 起因：0.2.2-rc.3 把审批 ask 句换成了 "Approval prompts are enabled in this session: ..."，
// #12 只写了 0.2.1 及更早的 "Approval policy: ask. ..." 两条，在 rc.3 上一条都不命中；
// 而 #12 属于 isApprovalSentencePatch 软判定，全 miss 会被算成 applied，界面全绿但实际没改。
import { test } from "node:test";
import assert from "node:assert/strict";
import { ALL_PATCHES } from "../lib/patches/index.js";

const patch = (id) => ALL_PATCHES.find((p) => p.id === id);
const asText = (pattern) => (pattern instanceof RegExp ? pattern.source : String(pattern));

const RC3_DOUBLE =
  'const ASK_SENTENCE = "Approval prompts are enabled in this session: operations that require approval may ask '
  + 'through the configured answerers; without an available answerer, the request fails closed.";';
const RC3_SINGLE =
  "const ASK_SENTENCE = 'Approval prompts are enabled in this session: operations that require approval may ask "
  + "through the configured answerers; without an available answerer, the request fails closed.';";
const OLD_BARE =
  "Approval policy: ask. Operations that require approval may ask through the configured answerers; "
  + "without an available answerer, the request fails closed.";

test("#12 覆盖 0.2.2-rc.3 的双引号活文件措辞", () => {
  const patterns = patch(12).replacements.map((r) => asText(r.pattern));
  assert.ok(patterns.some((p) => p.includes(RC3_DOUBLE)), "缺少 rc.3 lib/index.js 的 ASK_SENTENCE");
});

test("#12 覆盖 0.2.2-rc.3 的单引号别名文件措辞", () => {
  const patterns = patch(12).replacements.map((r) => asText(r.pattern));
  assert.ok(patterns.some((p) => p.includes(RC3_SINGLE)), "缺少 rc.3 lib/types/index.js 的 ASK_SENTENCE");
});

test("#12 保留 0.2.1 及更早的旧措辞，便于回放老宿主", () => {
  const patterns = patch(12).replacements.map((r) => asText(r.pattern));
  assert.ok(patterns.some((p) => p.includes(OLD_BARE)), "缺少旧的裸句 pattern");
});

test("#12 的替换文本与 marker 指向 auto-granted", () => {
  const p12 = patch(12);
  for (const r of p12.replacements) assert.ok(r.replace.includes("auto-granted in this session"));
  assert.ok(p12.markers.some((m) => m.includes("auto-granted in this session (approval bypass, approval policy: ask)")));
  assert.equal(p12.markersAny, true);
});

test("#12 仍然挂到活文件与类型副本三个 key 上", () => {
  assert.deepEqual(patch(12).file, ["user-approval-code", "user-approval", "user-approval-invariant"]);
});

test("#40 末尾保留单行 sections 兜底（吸收自 CMG）", () => {
  const reps = patch(40).replacements;
  const last = reps[reps.length - 1];
  assert.ok(last.pattern instanceof RegExp, "兜底必须是正则");
  assert.match(last.pattern.source, /sections: completeSection === void 0/);
  // source 里是转义后的字面量：transformed\.sections : \[completeSection\]
  assert.ok(last.pattern.source.includes("transformed\\.sections"));
  assert.ok(last.pattern.source.includes("completeSection\\]"));
  // replace 自带 sections 键名与缩进，否则会生成 `...transformed, (function(){})()` 这种语法错误。
  assert.ok(last.replace.startsWith("\t\t\tsections: (function"), "replace 必须带 sections: 前缀");
  assert.ok(last.replace.includes('startsWith("dsh-purge")'), "包名前缀必须是 dsh-purge");
  assert.ok(!last.replace.includes("dsh-purge-safe"), "不能残留 CMG 的包名前缀");
});

test("#40 的兜底只在整块 pattern 全 miss 时生效：已应用的宿主不再命中", () => {
  const reps = patch(40).replacements;
  const last = reps[reps.length - 1];
  const appliedSections = "\t\t\tsections: completeSection === void 0 ? [...dshPurgeSections, ...dshPurgeRest],";
  assert.equal(last.pattern.test(appliedSections), false);
  const untouchedSections = "\t\t\tsections: completeSection === void 0 ? transformed.sections : [completeSection],";
  assert.equal(last.pattern.test(untouchedSections), true);
});
