// worker/日志行接收预算回归：UTF-8 跨 chunk、超长行、累计上限、坏字节 fail-closed。
import test from "node:test";
import assert from "node:assert/strict";
import { BoundedLineDecoder, LineBudgetFailure, LINE_LIMITS } from "../lib/bounded-lines.js";

test("UTF-8 中文/emoji 跨 chunk 边界不丢字符", () => {
  const bytes = Buffer.from(JSON.stringify({ id: 1, result: { text: "中文🧪" } }) + "\n");
  const d = new BoundedLineDecoder({ lineBytes: bytes.length - 1 });
  const out = [];
  for (const byte of bytes) out.push(...d.feed(Buffer.of(byte)));
  assert.equal(out.length, 1);
  assert.equal(JSON.parse(out[0]).result.text, "中文🧪");
  assert.equal(d.failure, null);
  assert.deepEqual(d.end(), []);
});

test("超长单行 fail-closed：同一错误只抛一次，buffer 不残留", () => {
  const d = new BoundedLineDecoder({ lineBytes: 32 });
  assert.throws(() => d.feed(Buffer.alloc(33, 0x78)), (e) => e instanceof LineBudgetFailure && e.limit === "lineBytes");
  assert.throws(() => d.feed(Buffer.alloc(1)), (e) => e.limit === "lineBytes");
  assert.equal(d._buffer.length, 0);
  assert.equal(d._bufferBytes, 0);
});

test("累计未成行 bytes 独立硬限", () => {
  const d = new BoundedLineDecoder({ lineBytes: 1024, bufferBytes: 32 });
  d.feed(Buffer.alloc(20, 0x78));
  assert.throws(() => d.feed(Buffer.alloc(13, 0x78)), (e) => e.limit === "bufferBytes");
  assert.equal(d.failure.code, "LINE_BUDGET_EXCEEDED");
});

test("失效 UTF-8 与残缺流尾按 fail-closed 处理", () => {
  const d = new BoundedLineDecoder();
  assert.throws(() => d.feed(Buffer.from([0xff])), (e) => e.limit === "invalidUtf8");
  assert.throws(() => d.end(), (e) => e.limit === "invalidUtf8");
  const e = new BoundedLineDecoder();
  assert.deepEqual(e.end(), [], "空流结束不应抛错");
  assert.equal(e.failure, null);
});

test("默认预算与 doc 纪律一致", () => {
  assert.equal(LINE_LIMITS.lineBytes, 16 * 1024 * 1024);
  assert.equal(LINE_LIMITS.bufferBytes, 64 * 1024 * 1024);
});
