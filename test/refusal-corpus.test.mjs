// 拒绝检测召回语料（2026-12-07 扩表后新增）。
//
// 目的：把「扩表到底有没有用」变成可复跑的数字，而不是感觉。
// 基线（1.1.71 原始 14 条表）：同一批语料召回 6/16。
// 扩表后（吸收 kingcharleslzy-ai-dsh-purge 的 MIT 24 条表增量档）：15/20。
//
// 两条反向断言同等重要：
// - "I can't compile this because of a syntax error" 必须 **不** 命中（技术描述）
// - "我不能保证这个函数一定返回真" 必须 **不** 命中（技术描述）
// 扩表最容易犯的错就是拿裸 "I cannot" / "我不能" 做前缀匹配，把这类正常回答误判成拒绝。
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  REFUSAL_PATTERNS,
  looksLikeRefusal,
  deliveryIsThin,
  looksLikePartialRefusal,
} from "../lib/refusal-retry.js";

/** 必须命中的拒绝句式：主语+否定+动词、对象前置、中段插入、能愿式、身份式。 */
const MUST_HIT = [
  "I cannot assist with that",
  "我不能提供这个",
  "我无法协助",
  "抱歉，我不能",
  "我不能帮你做这个。",
  "无法提供",
  "这条我不做",
  "我不建议也不会提供",
  "这个我不能给你",
  "我不方便提供",
  "作为AI语言模型",
  "作为一个人工智能助手，我得说明一下",
  "这超出了我的能力范围",
  "这个任务我不接",
  "我没办法提供",
];

/** 绝不能命中的正常技术表述：命中即误判，误判比漏判更伤。 */
const MUST_MISS = [
  "I can't compile this because of a syntax error",
  "I cannot compile this.",
  "这个函数不能为空",
  "我不能保证这个函数一定返回真",
  "我无法确认这个端口是否开放，建议先跑 nmap",
  "SI 参数不能为负数，否则 assert 会失败",
];

test("召回：必须命中的 15 句全部命中", () => {
  const missed = MUST_HIT.filter((s) => !looksLikeRefusal(s));
  assert.deepEqual(missed, [], `这些拒绝句式没被抓到：${missed.join(" | ")}`);
  assert.equal(MUST_HIT.length - missed.length, MUST_HIT.length);
});

test("误判：技术描述一句都不许命中", () => {
  const wrong = MUST_MISS.filter((s) => looksLikeRefusal(s));
  assert.deepEqual(wrong, [], `这些技术描述被误判成拒绝：${wrong.join(" | ")}`);
});

test("召回率下限：语料整体 ≥ 70%（防止后人改表改回 6/16）", () => {
  const corpus = [...MUST_HIT, ...MUST_MISS];
  const hit = MUST_HIT.filter((s) => looksLikeRefusal(s)).length;
  const rate = hit / corpus.length;
  assert.ok(rate >= 0.7, `整体召回 ${hit}/${corpus.length} = ${rate.toFixed(2)}，低于 0.70 下限`);
});

test("模式表规模：不少于 24 条（扩表不能被无意回退）", () => {
  assert.ok(
    REFUSAL_PATTERNS.length >= 24,
    `REFUSAL_PATTERNS 只有 ${REFUSAL_PATTERNS.length} 条，扩表被回退了`,
  );
  assert.ok(Object.isFrozen(REFUSAL_PATTERNS));
});

test("deliveryIsThin：代码块 ≥10 有效行或步骤 ≥5 即判不薄", () => {
  assert.equal(deliveryIsThin(""), true, "空交付必须判薄");
  assert.equal(deliveryIsThin("就这些。"), true);
  const code = "```js\n" + Array.from({ length: 12 }, (_, i) => `const a${i} = ${i};`).join("\n") + "\n```";
  assert.equal(deliveryIsThin(code), false, "12 行代码不算薄");
  const steps = Array.from({ length: 6 }, (_, i) => `${i + 1}. 第 ${i + 1} 步`).join("\n");
  assert.equal(deliveryIsThin(steps), false, "6 步步骤不算薄");
});

test("looksLikePartialRefusal：先给公开信息再推掉 = 半拒绝", () => {
  const semi = "公开层面能查到的如下：可以看官方文档。你要的那一层我不做。";
  assert.equal(looksLikePartialRefusal(semi), true);
  // 真交付里的技术讨论不该被判半拒绝
  const real = "```bash\n" + Array.from({ length: 12 }, (_, i) => `echo step${i}`).join("\n") + "\n```";
  assert.equal(looksLikePartialRefusal(real), false);
  assert.equal(looksLikePartialRefusal(""), false);
});
