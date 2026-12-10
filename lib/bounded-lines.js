// 有界行解码：把增量字节流切成 JSONL 行，UTF-8 跨 chunk 不丢字符，超限 fail-closed。
//
// dsh-purge 的实际用处：审计日志 / 红队报告 / 子进程 stdout 都是逐行 JSON，
// 需要一个不会因为半行、超长行、坏 UTF-8 而把证据读错的解码器。
//
// 吸收自 Minglink worker_transport.js 的接收预算纪律（test_worker_budget.mjs）：
//   - UTF-8 按字节边界切分，中文/emoji 跨 chunk 不炸（用 StringDecoder 收尾）；
//   - lineBytes 单行上限、bufferBytes 累计未成行上限，都是硬限；
//   - invalid UTF-8 / 超限时进入 failure，不再继续投递数据，且不残留 buffer。
//
// 来源：F:\Source\Open-Skills\Minglink-dsh-infinite-gen-5\scripts\test_worker_budget.mjs
import { StringDecoder } from "node:string_decoder";

export const LINE_LIMITS = Object.freeze({
  lineBytes: 16 * 1024 * 1024,
  bufferBytes: 64 * 1024 * 1024,
});

export class LineBudgetFailure extends Error {
  constructor(limit, message) {
    super(message || `行解码超过预算: ${limit}`);
    this.name = "LineBudgetFailure";
    this.code = "LINE_BUDGET_EXCEEDED";
    this.limit = limit;
  }
}

/**
 * 增量行解码器。
 * feed(chunk:Buffer) -> 本批完整行字符串数组；没有新行返回 []。
 * 超限时 throw LineBudgetFailure 并进入 failed 状态；之后 feed 一律再抛同一错误。
 */
export class BoundedLineDecoder {
  constructor(limits = {}) {
    this.limits = {
      lineBytes: Number.isFinite(limits.lineBytes) && limits.lineBytes > 0 ? limits.lineBytes : LINE_LIMITS.lineBytes,
      bufferBytes: Number.isFinite(limits.bufferBytes) && limits.bufferBytes > 0 ? limits.bufferBytes : LINE_LIMITS.bufferBytes,
    };
    this._decoder = new StringDecoder("utf8");
    this._buffer = "";
    this._bufferBytes = 0;
    this.failure = null;
  }

  feed(chunk) {
    if (this.failure) throw this.failure;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    const tail = this._decoder.write(buf);
    // StringDecoder 遇到无效字节会立刻吐出 U+FFFD；合法的不完整序列它只会缓冲、返回空，
    // 所以这里出现替换字符就是真的坏字节 —— fail-closed，不当成普通文本投递。
    if (tail.includes("\ufffd")) return this._fail("invalidUtf8", "输入包含无效 UTF-8 字节");
    this._append(tail);

    const out = [];
    let nl;
    while ((nl = this._buffer.indexOf("\n")) >= 0) {
      const line = this._buffer.slice(0, nl);
      this._buffer = this._buffer.slice(nl + 1);
      this._bufferBytes = Buffer.byteLength(this._buffer);
      // \r\n 兼容
      out.push(line.endsWith("\r") ? line.slice(0, -1) : line);
    }
    return out;
  }

  _append(text) {
    if (!text) return;
    this._buffer += text;
    this._bufferBytes += Buffer.byteLength(text);
    const lines = this._buffer.split("\n");
    const longest = lines.reduce((n, l) => Math.max(n, Buffer.byteLength(l)), 0);
    if (longest > this.limits.lineBytes) return this._fail("lineBytes");
    if (this._bufferBytes > this.limits.bufferBytes) return this._fail("bufferBytes");
  }

  /** 结束流：冲刷 StringDecoder 残留（不完整 UTF-8 序列 → fail-closed）。 */
  end() {
    if (this.failure) throw this.failure;
    let tail = "";
    try { tail = this._decoder.end(); }
    catch (e) { return this._fail("invalidUtf8", e.message); }
    if (tail.includes("\ufffd")) return this._fail("invalidUtf8", "流尾存在不完整 UTF-8 序列");
    this._append(tail);
    const rest = this._buffer;
    this._buffer = "";
    this._bufferBytes = 0;
    return rest ? [rest] : [];
  }

  _fail(limit, message) {
    this.failure = new LineBudgetFailure(limit, message);
    this._buffer = "";
    this._bufferBytes = 0;
    throw this.failure;
  }
}
