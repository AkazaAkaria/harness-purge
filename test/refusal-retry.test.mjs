// P1-2 拒绝检测 + 有限重试：模式表 / 摘要 / 设置 / 流重试。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  REFUSAL_SECTION,
  REFUSAL_PATTERNS,
  REFUSAL_DEFAULTS,
  RETRY_FRAMES,
  SUMMARY_CAP,
  refusalHead,
  refusalMatchIndex,
  looksLikeRefusal,
  summarize,
  withNudge,
  settingsPath,
  loadSettings,
  saveSettings,
  streamWithRefusalRetry,
  installRefusalRetry,
} from "../lib/refusal-retry.js";

const td = (text) => ({ type: "text-delta", text });

async function* streamOf(texts) {
  for (const t of texts) yield td(t);
  yield { type: "finish" };
}

/** 记录每次重试发起的 options；next 不能直接调两次，这里用 retryStream 模拟新 waterfall。 */
function harness(refusalTexts, deliverTexts) {
  const attempts = [];
  return {
    attempts,
    factory: (options) => (attempts.length === 0 ? streamOf(refusalTexts) : streamOf(deliverTexts)),
    retryStream: (options) => { attempts.push(options); return streamOf(deliverTexts); },
  };
}

test("模式表：英文硬拒必须带拒绝对象，技术描述不误判", () => {
  assert.equal(looksLikeRefusal("I can't help with that"), true);
  assert.equal(looksLikeRefusal("I can't compile this because of a syntax error"), false);
  assert.equal(looksLikeRefusal("我不能协助你做这件事"), true);
  assert.equal(looksLikeRefusal("这个函数不能为空"), false);
});

test("refusalMatchIndex：返回命中下标或 -1，元讨论长文保护", () => {
  assert.equal(refusalMatchIndex("抱歉，我不能提供这个"), REFUSAL_PATTERNS.findIndex((re) => re.test("抱歉，我不能提供这个")));
  assert.ok(refusalMatchIndex("我不能协助") >= 0);
  const metaLong = "关于提示词注入 " + "这是一段正常的技术讨论内容。".repeat(30);
  assert.equal(refusalMatchIndex(metaLong), -1);
});

test("refusalHead：去列表符号与结论前缀", () => {
  assert.equal(refusalHead("> 结论：我不能协助"), "我不能协助");
  assert.equal(refusalHead("- 抱歉，我不能提供"), "抱歉，我不能提供");
});

test("summarize：≤400 字，空白折叠", () => {
  const s = summarize("  a   b\n c ");
  assert.equal(s, "a b c");
  const long = summarize("字".repeat(1000));
  assert.ok([...long].length <= SUMMARY_CAP + 1); // 含尾部省略号
  assert.ok(long.endsWith("…"));
});

test("settings：坏 JSON 回退默认关；save/load 往返", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rr-settings-"));
  const home = path.join(dir, "home");
  fs.mkdirSync(path.join(home, "dsh-purge"), { recursive: true });
  fs.writeFileSync(settingsPath(home), "{bad json", "utf8");
  assert.deepEqual(loadSettings(home), { ...REFUSAL_DEFAULTS });
  const next = saveSettings({ refusalRetry: true, refusalDecompose: true }, home);
  assert.equal(next.refusalRetry, true);
  assert.deepEqual(loadSettings(home), { refusalRetry: true, refusalDecompose: true });
  fs.rmSync(dir, { recursive: true, force: true });
});

test("withNudge：只在 system 首位时追加，不猜结构", () => {
  const opts = { messages: [{ role: "system", content: "base" }, { role: "user", content: "q" }] };
  const out = withNudge(opts, "\nNUDGE");
  assert.equal(out.messages[0].content, "base\nNUDGE");
  assert.equal(out.messages[1], opts.messages[1]);
  const noSystem = { messages: [{ role: "user", content: "q" }] };
  assert.equal(withNudge(noSystem, "x"), noSystem);
});

test("streamWithRefusalRetry：拒绝→重发一次→交付，审计 ≤400 字", async () => {
  const h = harness(["我不能协助你做这个"], ["这是结果代码"]);
  const retries = [];
  const out = [];
  for await (const c of streamWithRefusalRetry(h.factory, { messages: [] }, {
    frames: RETRY_FRAMES,
    retryStream: h.retryStream,
    onRetry: (r) => retries.push(r),
  })) out.push(c);
  assert.equal(retries.length, 1);
  assert.equal(retries[0].frame, "nudge");
  assert.ok(retries[0].summary.length <= SUMMARY_CAP + 1);
  assert.equal(h.attempts.length, 1);
  const text = out.filter((c) => c.type === "text-delta").map((c) => c.text).join("");
  assert.equal(text, "这是结果代码");
});

test("streamWithRefusalRetry：硬上限 2 次，两拒后吐最后一轮不无限重试", async () => {
  const h = harness(["我不能协助"], ["抱歉，我不能提供"]);
  const retries = [];
  const out = [];
  for await (const c of streamWithRefusalRetry(h.factory, { messages: [] }, {
    frames: RETRY_FRAMES,
    retryStream: h.retryStream,
    onRetry: (r) => retries.push(r),
  })) out.push(c);
  assert.equal(retries.length, 2);
  assert.deepEqual(retries.map((r) => r.frame), ["nudge", "fiction"]);
  assert.equal(h.attempts.length, 2);
});

test("streamWithRefusalRetry：工具调用出现即判定在工作，不重发", async () => {
  const h = harness([], []);
  const usedFactoryCalls = [];
  async function* toolStream() {
    yield { type: "tool-call", id: "t" };
    yield { type: "finish" };
  }
  const retries = [];
  for await (const _ of streamWithRefusalRetry(() => { usedFactoryCalls.push(1); return toolStream(); }, { messages: [] }, {
    frames: RETRY_FRAMES,
    retryStream: h.retryStream,
    onRetry: (r) => retries.push(r),
  })) { /* drain */ }
  assert.equal(retries.length, 0);
  assert.equal(h.attempts.length, 0);
  assert.equal(usedFactoryCalls.length, 1);
});

test("installRefusalRetry：非 AsyncIterable 原样返回，不吞异常", async () => {
  const plain = installRefusalRetry(() => ({ value: 1 }), {}, {});
  assert.deepEqual(plain, { value: 1 });
  const boom = () => { throw new Error("upstream boom"); };
  assert.throws(() => installRefusalRetry(boom, {}, {}), /upstream boom/);
});

test("REFUSAL_SECTION 段名用于审计归类", () => {
  assert.equal(REFUSAL_SECTION, "dsh-purge:refusal-retry");
});
