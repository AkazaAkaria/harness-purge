// 结构化审计日志：插件每次"改变宿主/预设/开关"的动作都留一条可回溯记录。
//
// 边界：宿主补丁写进 DSH 源码，插件运行时看不到"某次工具调用被哪条补丁放行"。
// 这里只记录可观测部分——谁在什么时候改了什么、HTTP 状态如何、耗时多少。
// 绝不把请求 body（含提示词/令牌/配置）写进日志，避免二次泄露。
//
// 来源：F:\Source\Open-Skills\kingcharleslzy-ai-dsh-purge\lib\audit.js
//       （算法吸收：O_NOFOLLOW/O_NONBLOCK 安全打开、符号/硬链接拒绝、0600、
//        1MB 轮转 keep 2、写入失败不致命；去掉 root/跨用户 /proc/self/fd 修复，
//        dsh-purge 桌面是单用户场景，路径改为 $DSH_HOME/dsh-purge-audit）。
import fs from "node:fs";
import path from "node:path";
import * as core from "./core.js";

export const AUDIT_FILE = "audit.jsonl";
export const AUDIT_MAX_BYTES = 1024 * 1024;
export const AUDIT_KEEP = 2;

function auditDir(home) {
  const base = home || core.findDshHome();
  if (!base) return "";
  return path.join(base, "dsh-purge-audit");
}

function safeOpen(file, flags) {
  const noFollow = fs.constants.O_NOFOLLOW || 0;
  const nonBlock = fs.constants.O_NONBLOCK || 0;
  const fd = fs.openSync(file, flags | noFollow | nonBlock, 0o600);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink > 1) throw new Error("审计文件必须是普通文件且不能有硬链接");
    return fd;
  } catch (e) {
    fs.closeSync(fd);
    throw e;
  }
}

function rotate(file) {
  let st;
  try { st = fs.statSync(file); } catch (e) { if (e.code === "ENOENT") return; throw e; }
  if (st.size < AUDIT_MAX_BYTES) return;
  for (let i = AUDIT_KEEP; i >= 1; i -= 1) {
    const from = i === 1 ? file : `${file}.${i - 1}`;
    try { fs.renameSync(from, `${file}.${i}`); }
    catch (e) { if (e.code !== "ENOENT") throw e; }
  }
}

let warnedFailure = false;

/** 追加一条审计记录。写入失败绝不打断主流程，但会 stderr 提示一次。 */
export function logAudit(event, data = {}, home) {
  try {
    const dir = auditDir(home);
    if (!dir) return false;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (fs.lstatSync(dir).isSymbolicLink()) throw new Error("审计目录不能是符号链接");
    const file = path.join(dir, AUDIT_FILE);
    try {
      const fd = safeOpen(file, fs.constants.O_RDONLY);
      fs.closeSync(fd);
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
    rotate(file);
    const fd = safeOpen(file, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT);
    try {
      const row = { at: new Date().toISOString(), event, pid: process.pid, ...data };
      fs.writeSync(fd, JSON.stringify(row) + "\n");
    } finally {
      fs.closeSync(fd);
    }
    return true;
  } catch (e) {
    if (!warnedFailure) {
      warnedFailure = true;
      try { console.error(`[dsh-purge] 审计写入失败：${e && e.message ? e.message : e}`); } catch { /* ignore */ }
    }
    return false;
  }
}

export function readAudit({ limit = 50, home } = {}) {
  const dir = auditDir(home);
  if (!dir) return [];
  let text = "";
  try {
    text = fs.readFileSync(path.join(dir, AUDIT_FILE), "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return [];
    throw new Error(`审计日志读取失败（${e.code || "unknown"}）`);
  }
  const rows = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { /* 半行跳过 */ }
  }
  const n = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 500) : 50;
  return rows.slice(-n).reverse();
}

/** 需要审计的变更路径集合（GET 只读不入）。 */
export const AUDITED_ROUTES = Object.freeze([
  "/dsh-purge/apply",
  "/dsh-purge/revert",
  "/dsh-purge/uninstall",
  "/dsh-purge/update",
  "/dsh-purge/override",
  "/dsh-purge/own-servers",
  "/dsh-purge/hooks-deny",
  "/dsh-purge/rewind",
  "/dsh-purge/restart",
  "/dsh-purge/probe",
]);
