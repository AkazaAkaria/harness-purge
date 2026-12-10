/**
 * [dsh-purge] 更新事务辅助函数（仅通用基础件，不含 fork 特有元数据/git 流程）。
 * 来源: realMisakaMikoto-dsh-purge/lib/update-transaction.js；按当前仓实际需要裁剪。
 */
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";

const io = Object.fromEntries(Object.entries(fs).filter(([, value]) => typeof value === "function").map(([key, value]) => [key, value.bind(fs)]));
io.realpathSync = (fs.realpathSync.native || fs.realpathSync).bind(fs);

export const TERMINAL_PHASES = new Set(["verified", "rolled_back", "failed"]);
export const digest = (data) => createHash("sha256").update(data).digest("hex");
const key = (value) => process.platform === "win32" ? value.toLowerCase() : value;
const renameWait = new Int32Array(new SharedArrayBuffer(4));

export function within(root, candidate) {
  const rel = path.relative(key(path.resolve(root)), key(path.resolve(candidate)));
  return rel === "" || (!rel.startsWith(".." + path.sep) && rel !== ".." && !path.isAbsolute(rel));
}

export function readJson(file) {
  try { return JSON.parse(io.readFileSync(file, "utf8")); } catch { return null; }
}

export function renameJournal(from, to) {
  for (let attempt = 0; ; attempt++) {
    try { io.renameSync(from, to); return; }
    catch (error) {
      if (!["EPERM", "EBUSY", "EACCES"].includes(error.code) || attempt >= 10) throw error;
      Atomics.wait(renameWait, 0, 0, 20 * (attempt + 1));
    }
  }
}

export function writeJson(file, data) {
  io.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + "." + process.pid + "." + randomUUID() + ".tmp";
  io.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  const fd = io.openSync(tmp, "r+");
  try { io.fsyncSync(fd); } finally { io.closeSync(fd); }
  renameJournal(tmp, file);
}

function stat(file) {
  try { return io.lstatSync(file); } catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

export function realFile(file) {
  const absolute = path.resolve(file);
  const leaf = stat(absolute);
  if (!leaf) throw new Error("Missing file: " + absolute);
  if (leaf.isSymbolicLink()) throw new Error("Refusing a file link: " + absolute);
  let parent = path.dirname(absolute);
  const tail = [path.basename(absolute)];
  while (!stat(parent)) { tail.unshift(path.basename(parent)); parent = path.dirname(parent); }
  return path.join(io.realpathSync(parent), ...tail);
}

export function walkFiles(root, relative = "") {
  const full = path.join(root, relative);
  const info = stat(full);
  if (!info) return [];
  if (info.isSymbolicLink()) throw new Error("Refusing a payload link: " + full);
  if (info.isFile()) return [relative];
  if (!info.isDirectory()) throw new Error("Not a regular payload path: " + full);
  return io.readdirSync(full).sort().flatMap((name) => walkFiles(root, path.join(relative, name)));
}

export function alive(pid) {
  if (!(Number(pid) > 0)) return false;
  try { process.kill(Number(pid), 0); return true; } catch { return false; }
}

export function gitState(root) {
  const run = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trim();
  try { run("rev-parse", "--git-dir"); } catch { return null; }
  if (run("status", "--porcelain", "--untracked-files=normal")) throw new Error("Local edits exist; update stopped: " + root);
  return { root, sha: run("rev-parse", "HEAD") };
}
