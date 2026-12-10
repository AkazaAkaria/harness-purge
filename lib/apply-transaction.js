/**
 * [dsh-purge] 打补丁的写盘事务：一次 apply 要么全部落地，要么全部还原。
 *
 * 为什么需要它：applyPatches 逐条写 95 条补丁、每条改 1–3 个文件。第 40 条写失败时，
 * 前 39 条已经落盘，宿主停在「官方 + 39 条补丁」的混合态，而面板只会说「第 40 条错了」。
 * 语法闸门只挡「写出语法错误」，挡不住这种半写。
 *
 * 来源 realMisakaMikoto-dsh-purge/lib/update-transaction.js（MIT）。只取三个原语：
 *   captureFile  写前快照（原文 + sha256，幂等）
 *   sealFile     写后回读校验（磁盘内容必须等于我们打算写的内容）
 *   rollbackApply 逆序还原，还原前确认「当前内容 == 我们写进去的」，被别人改过就报冲突
 * 裁掉了整包替换（preparePayload / installPayload）、安装锁、git 流程、启动标记收养 ——
 * 那些是「换插件包」用的，这里只做「改宿主文件」。
 */
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { hostFs as fs } from "./extract-asar.js";
import { atomicWriteFile } from "./atomic-files.js";
import { realDestination, within } from "./path-boundary.js";
import { digest, writeJson } from "./update-transaction.js";

const TX_OWNER = "dsh-purge-apply-v1";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// 保留最近几份事务目录：commit 会当场删，回滚的留着给用户查。
const KEEP_TRANSACTIONS = 3;

const stat = (file) => {
  try { return fs.lstatSync(file); } catch (e) { if (e && e.code === "ENOENT") return null; throw e; }
};
const key = (value) => (process.platform === "win32" ? String(value).toLowerCase() : String(value));
const txJournal = (tx) => path.join(tx.dir, "journal.json");

function save(tx) {
  tx.updated_at = new Date().toISOString();
  writeJson(txJournal(tx), tx);
  return tx;
}

export function applyTransactionRoot(home) {
  const base = home && String(home).trim() ? String(home) : path.join(os.homedir(), ".dsh");
  return path.join(path.resolve(base), "dsh-purge", "apply-tx");
}

/** 只删 root 下形如 uuid 的目录，保留最近 keep 份。 */
export function pruneApplyTransactions(root, keep = KEEP_TRANSACTIONS) {
  let names;
  try { names = fs.readdirSync(root); } catch { return; }
  const dirs = names
    .filter((name) => UUID_RE.test(name))
    .map((name) => {
      const dir = path.join(root, name);
      let at = 0;
      try { at = fs.statSync(path.join(dir, "journal.json")).mtimeMs; } catch { /* 半截目录 */ }
      return { dir, at };
    })
    .sort((a, b) => b.at - a.at);
  for (const item of dirs.slice(keep)) {
    if (!within(root, item.dir)) continue;
    try { fs.rmSync(item.dir, { recursive: true, force: true }); } catch { /* 下次再清 */ }
  }
}

export function createApplyTransaction(aiBase, home) {
  const root = applyTransactionRoot(home);
  fs.mkdirSync(root, { recursive: true });
  pruneApplyTransactions(root);
  const id = randomUUID();
  const dir = path.join(root, id);
  fs.mkdirSync(dir, { recursive: true });
  const tx = {
    owner: TX_OWNER,
    id,
    dir,
    aiBase: path.resolve(aiBase),
    phase: "applying",
    created_at: new Date().toISOString(),
    files: [],
    // 快照文件名的单调序号。不能用 files.length：rollbackFrom 会把数组截短，
    // 截短后再 capture 就复用了旧名字，而写入用 flag:"wx" —— 直接 EEXIST，
    // 一条补丁被拦下会连锁到后面所有补丁。
    seq: 0,
  };
  return save(tx);
}

/**
 * 写前快照。同一文件在一个事务里只快照一次 —— 后面几次改写的 before 仍是官方原文。
 * @returns record | null（文件在事务目录里时返回 null，调用方应跳过事务）
 */
export function captureFile(tx, file) {
  const leaf = stat(path.resolve(file));
  if (leaf && leaf.isSymbolicLink()) throw new Error(`拒绝改写符号链接: ${file}`);
  const real = realDestination(file);
  if (within(tx.dir, real)) return null;
  const existing = tx.files.find((item) => key(item.path) === key(real));
  if (existing) return existing;

  const info = stat(real);
  if (info && !info.isFile()) throw new Error(`只能快照普通文件: ${real}`);
  // 老 journal 里没有 seq，用 files.length 兜底（它们当时没被截短过）。
  const seq = (Number.isInteger(tx.seq) ? tx.seq : tx.files.length) + 1;
  tx.seq = seq;
  const backup = path.join(tx.dir, "files", String(seq));
  const record = {
    path: real,
    backup: path.relative(tx.dir, backup),
    existed: Boolean(info),
    mode: info ? info.mode & 0o777 : undefined,
    before: null,
    after: null,
  };
  if (info) {
    const bytes = fs.readFileSync(real);
    record.before = digest(bytes);
    fs.mkdirSync(path.dirname(backup), { recursive: true });
    fs.writeFileSync(backup, bytes, { mode: 0o600, flag: "wx" });
    if (digest(fs.readFileSync(backup)) !== record.before) {
      throw new Error(`备份校验失败: ${real}`);
    }
  }
  tx.files.push(record);
  save(tx);
  return record;
}

/** 写后回读校验：磁盘上必须真的是我们写的那份内容，否则这一条不算落地。 */
export function sealFile(tx, record, content) {
  if (!record) return;
  const bytes = Buffer.isBuffer(content) ? content : Buffer.from(String(content), "utf8");
  const info = stat(record.path);
  if (!info || !info.isFile()) throw new Error(`写入后文件消失: ${record.path}`);
  const actual = digest(fs.readFileSync(record.path));
  const expected = digest(bytes);
  if (actual !== expected) {
    // 磁盘上不是我们想写的内容（截断、杀软改写、并发覆盖）。
    // 但文件确实被我们动过了，必须把「实际落盘值」记成 after：
    // 否则回滚时 expected 为 null，current 既不是 before 也不等于 null，
    // 会被判成「外部修改」而拒绝还原 —— 恰好在最该救的场景（写坏了）不救。
    record.after = actual;
    record.seal_mismatch = true;
    save(tx);
    throw new Error(`写入回读不一致（期望 ${expected.slice(0, 12)} 实际 ${actual.slice(0, 12)}）: ${record.path}`);
  }
  record.after = actual;
  record.pending = false;
  save(tx);
}

/** 逆序还原一组 record。冲突规则见 rollbackApply。 */
async function restoreRecords(tx, records) {
  const restored = [];
  const errors = [];
  for (const record of [...records].reverse()) {
    try {
      const info = stat(record.path);
      const current = info && info.isFile() ? digest(fs.readFileSync(record.path)) : null;
      if (current === record.before) { restored.push(record.path); continue; }
      const expected = record.after ?? null;
      if (current !== expected) {
        errors.push([record.path, "回滚冲突：文件在写入之后被外部修改，未覆盖"]);
        continue;
      }
      if (record.existed) {
        const backup = path.resolve(tx.dir, record.backup);
        if (!within(path.join(tx.dir, "files"), backup)) throw new Error("备份路径越界");
        if (stat(backup)?.isSymbolicLink()) throw new Error("备份被换成了符号链接");
        const bytes = fs.readFileSync(backup);
        if (digest(bytes) !== record.before) throw new Error("备份校验失败");
        await atomicWriteFile(record.path, bytes, "utf8", { mode: record.mode });
      } else if (info) {
        fs.unlinkSync(record.path);
      }
      restored.push(record.path);
    } catch (e) {
      errors.push([record.path, String((e && e.message) || e)]);
    }
  }
  return { restored, errors };
}

/**
 * 只还原 mark 之后写入的文件，并把这些记录从事务里摘掉。
 * 用于「一条多文件补丁写了一半、后面的文件被闸门拦下」：把这一条自己的半成品收回去，
 * 但不牵连同一次 apply 里其它已经正确落地的补丁。
 */
export async function rollbackFrom(tx, mark) {
  if (!tx || !Number.isInteger(mark) || mark < 0 || mark >= tx.files.length) {
    return { restored: [], errors: [] };
  }
  const dropped = tx.files.slice(mark);
  const out = await restoreRecords(tx, dropped);
  tx.files = tx.files.slice(0, mark);
  tx.partial_rollbacks = (tx.partial_rollbacks || 0) + 1;
  save(tx);
  // 快照文件已经没用了，顺手清掉省磁盘。删失败也不影响正确性：
  // 新快照用的是单调 seq，不会复用这些名字。
  for (const record of dropped) {
    try {
      const backup = path.resolve(tx.dir, record.backup);
      if (within(path.join(tx.dir, "files"), backup)) fs.rmSync(backup, { force: true });
    } catch { /* 留给 prune */ }
  }
  return out;
}

/**
 * 逆序还原。冲突规则：
 *   当前内容 == 原文            → 已经还原，跳过（可能是我们没写成，或外部已还原）
 *   当前内容 == 我们写进去的    → 用备份写回
 *   其它                        → 文件在我们之后被外部改过，不覆盖，记为冲突
 */
export async function rollbackApply(tx) {
  const { restored, errors } = await restoreRecords(tx, tx.files);
  tx.phase = errors.length ? "rollback_incomplete" : "rolled_back";
  tx.rolled_back_at = new Date().toISOString();
  tx.rollback_errors = errors;
  save(tx);
  return { restored, errors, dir: tx.dir };
}

/** 全部落地：标记 verified 并删掉快照。删不掉就留给下次 prune。 */
export function commitApply(tx) {
  tx.phase = "verified";
  save(tx);
  try { fs.rmSync(tx.dir, { recursive: true, force: true }); } catch { /* prune 兜底 */ }
}
