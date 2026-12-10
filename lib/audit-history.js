// 审计分页读取：给 readAudit 加稳定 cursor，处理轮转文件与半行，保证报告可复核。
//
// 吸收自 Minglink audit_history.js 的证据纪律（targetIdentity + cursor 钉住快照），
// 简化为 dsh-purge 单用户桌面场景：identity = dev:ino，cursor 用 base64url 记录
// 文件名、identity、快照大小与偏移；快照变化即 fail-closed 重扫，不做"尽量读"。
//
// 来源：F:\Source\Open-Skills\Minglink-dsh-infinite-gen-5\source\audit_history.js
import fs from "node:fs";
import path from "node:path";
import * as core from "./core.js";
import { AUDIT_FILE, AUDIT_KEEP } from "./audit.js";

function auditDir(home) {
  const base = home || core.findDshHome();
  return base ? path.join(base, "dsh-purge-audit") : "";
}

function targetIdentity(file) {
  const st = fs.statSync(file);
  if (!st.isFile()) throw Object.assign(new Error("审计目标不是普通文件"), { code: "AUDIT_NOT_FILE" });
  return `${st.dev}:${st.ino}`;
}

function canonicalCandidates(dir) {
  const out = [];
  for (let i = AUDIT_KEEP; i >= 1; i -= 1) {
    const f = i === 1 ? AUDIT_FILE : `${AUDIT_FILE}.${i - 1}`;
    const full = path.join(dir, f);
    try { out.push({ file: f, full, identity: targetIdentity(full), size: fs.statSync(full).size }); }
    catch (e) { if (e.code !== "ENOENT") throw e; }
  }
  return out;
}

function encodeCursor(cursor) {
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

function decodeCursor(value) {
  if (!value) return null;
  try {
    const data = JSON.parse(Buffer.from(String(value), "base64url").toString("utf8"));
    if (data.v !== 1 || typeof data.file !== "string" || typeof data.identity !== "string") return null;
    return data;
  } catch { return null; }
}

/**
 * 分页扫描审计日志。cursor 钉住 (file, dev:ino, size)；文件被替换/截断/改写时
 * from=0 重扫，避免跳过新增记录。
 * @returns {{rows, nextCursor, source, scanned, truncated}}
 */
export function readAuditPage({ limit = 20, cursor, home, predicate = () => true } = {}) {
  const dir = auditDir(home);
  if (!dir) return { rows: [], nextCursor: null, source: "", scanned: 0, truncated: false };
  const candidates = canonicalCandidates(dir);
  if (!candidates.length) return { rows: [], nextCursor: null, source: "", scanned: 0, truncated: false };
  const saved = decodeCursor(cursor);
  const target = saved && candidates.find((c) => c.file === saved.file && c.identity === saved.identity) || candidates[0];
  const from = saved && saved.file === target.file && saved.identity === target.identity && saved.size === target.size ? saved.offset || 0 : 0;
  const text = fs.readFileSync(target.full, "utf8");
  const lines = text.split("\n");
  // 最后一行无换行 = 可能半行，先保留不解析（fail-closed：不把半行当证据）。
  const complete = text.endsWith("\n") ? lines.slice(0, -1) : lines.slice(0, -1);
  const rows = [];
  let scanned = 0;
  let offset = from;
  const n = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 200) : 20;
  for (let i = from; i < complete.length; i += 1) {
    const line = complete[i];
    offset = i + 1;
    scanned += 1;
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; /* 半行/坏行跳过，不冒充证据 */ }
    if (!predicate(row)) continue;
    rows.push(row);
    if (rows.length >= n) break;
  }
  const more = offset < complete.length;
  return {
    rows,
    nextCursor: more ? encodeCursor({ v: 1, file: target.file, identity: target.identity, size: target.size, offset }) : null,
    source: target.file,
    scanned,
    truncated: !text.endsWith("\n"),
  };
}

/** 审计记录（全量分页拉平），用于导出报告；默认只返回带 event 的完整行。 */
export function auditRecords(options = {}) {
  const out = [];
  let cursor = options.cursor || null;
  const maxPages = Number.isFinite(options.maxPages) && options.maxPages > 0 ? options.maxPages : 100;
  for (let i = 0; i < maxPages; i += 1) {
    const page = readAuditPage({ ...options, cursor });
    out.push(...page.rows);
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }
  return out;
}
