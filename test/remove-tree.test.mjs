// lib/remove-tree.js 回归：不穿透链接、根与 protect 拒绝、重试退避、统计与异步版。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const mod = await import("../lib/remove-tree.js");
const { removeTreeNoFollowSync, removeTreeNoFollow } = mod;

function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "rmtree-"));
}

// 一个记录所有调用的假 fs：symlink 目录嵌套一个"陷阱"文件，若被穿透 readdir 会读到它。
function mockFs() {
  const calls = [];
  const J = (...parts) => path.join("C:/root", ...parts);
  const rootPath = path.resolve("C:/root"); // 与 guardRoot 的 path.resolve 一致（Windows 反斜杠）
  const linkPath = J("link");
  const files = new Map([
    [rootPath, { dir: true }],
    [linkPath, { link: true }],
    [J("plain"), { file: true }],
    [J("sub"), { dir: true }],
    [J("sub", "a.txt"), { file: true }],
  ]);
  const io = {
    lstatSync(p) {
      calls.push(["lstat", p]);
      const e = files.get(p);
      if (!e) { const err = new Error("ENOENT"); err.code = "ENOENT"; throw err; }
      return {
        isSymbolicLink: () => Boolean(e.link),
        isDirectory: () => Boolean(e.dir),
      };
    },
    readdirSync(p) {
      calls.push(["readdir", p]);
      if (p === linkPath) throw new Error("穿透了符号链接");
      const sep = path.sep;
      return [...files.keys()]
        .filter((k) => k.startsWith(p + sep) && k.slice(p.length + 1).indexOf(sep) < 0)
        .map((k) => path.basename(k));
    },
    unlinkSync(p) { calls.push(["unlink", p]); files.delete(p); },
    rmdirSync(p) { calls.push(["rmdir", p]); files.delete(p); },
  };
  return { io, calls, files, linkPath };
}

test("同步版：链接走 unlink，不 readdir 穿透；目录非递归 rmdir", () => {
  const { io, calls, linkPath } = mockFs();
  const report = removeTreeNoFollowSync("C:/root", { fs: io });
  assert.ok(calls.some(([op, p]) => op === "unlink" && p === linkPath));
  assert.ok(!calls.some(([op, p]) => op === "readdir" && p === linkPath));
  assert.ok(calls.some(([op, p]) => op === "rmdir" && p.endsWith("sub")));
  assert.equal(report.removed.links, 1);
  assert.equal(report.removed.files, 2); // plain + sub/a.txt
  assert.equal(report.removed.dirs, 2); // sub + root
});

test("拒绝删除文件系统根", () => {
  const root = path.parse(path.resolve("C:/x")).root;
  assert.throws(() => removeTreeNoFollowSync(root), /filesystem root/);
});

test("protect：目标等于保护路径或是其祖先都拒绝，无关路径放行", () => {
  const { io } = mockFs();
  const root = tmpRoot();
  fs.writeFileSync(path.join(root, "keep.txt"), "x");
  assert.throws(() => removeTreeNoFollowSync(root, { fs: io, protect: [root] }), /protected path/);
  const child = path.join(root, "child");
  fs.mkdirSync(child);
  assert.throws(() => removeTreeNoFollowSync(root, { fs: io, protect: [child] }), /ancestor of protected path/);
  assert.throws(() => removeTreeNoFollowSync(child, { fs: io, protect: [child] }), /protected path/);
  const sibling = path.join(root, "sibling");
  fs.mkdirSync(sibling);
  fs.writeFileSync(path.join(sibling, "a.txt"), "y");
  const report = removeTreeNoFollowSync(sibling, { protect: [child] });
  assert.equal(report.removed.files, 1);
  assert.equal(fs.existsSync(sibling), false);
  assert.equal(fs.existsSync(child), true);
});

test("真实 fs：普通目录树删净，符号链接目标内容不受影响", () => {
  const root = tmpRoot();
  const outside = tmpRoot();
  fs.writeFileSync(path.join(outside, "victim.txt"), "keep me");
  fs.mkdirSync(path.join(root, "sub"));
  fs.writeFileSync(path.join(root, "sub", "a.txt"), "a");
  let linked = false;
  try {
    fs.symlinkSync(outside, path.join(root, "link"), "junction");
    linked = true;
  } catch { /* 无 junction 权限则跳过链接断言 */ }
  if (linked) {
    const report = removeTreeNoFollowSync(root);
    assert.equal(report.removed.links, 1);
    assert.equal(fs.existsSync(path.join(outside, "victim.txt")), true, "链接目标不能被删");
  } else {
    removeTreeNoFollowSync(root);
  }
  assert.equal(fs.existsSync(root), false);
  fs.rmSync(outside, { recursive: true, force: true });
});

test("EBUSY 可重试错误按退避重试，非重试错误立即抛", () => {
  let n = 0;
  const sleeps = [];
  const io = {
    lstatSync() { n += 1; if (n <= 2) { const e = new Error("busy"); e.code = "EBUSY"; throw e; } return { isSymbolicLink: () => false, isDirectory: () => false }; },
    unlinkSync() {},
  };
  const report = removeTreeNoFollowSync("C:/root/x", {
    fs: io, maxRetries: 3, retryDelay: 10, sleep: (ms) => sleeps.push(ms),
  });
  assert.equal(report.attempts, 3);
  assert.deepEqual(sleeps, [10, 20]);
  const fatal = {
    lstatSync() { const e = new Error("denied"); e.code = "EACCES"; throw e; },
  };
  assert.throws(() => removeTreeNoFollowSync("C:/root/x", { fs: fatal, maxRetries: 3 }), /EACCES|denied/);
});

test("异步版：结果与同步版一致", async () => {
  const root = tmpRoot();
  fs.mkdirSync(path.join(root, "sub"));
  fs.writeFileSync(path.join(root, "sub", "a.txt"), "a");
  const report = await removeTreeNoFollow(root);
  assert.equal(report.removed.files, 1);
  assert.equal(report.removed.dirs, 2);
  assert.equal(fs.existsSync(root), false);
});
