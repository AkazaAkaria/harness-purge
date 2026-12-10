// 换包看护标记：**盘上有标记 ≠ 还在看着**。
//
// ★ 这组用例守的是 D1 纪律（吸收自宿主布局证据纪律）：
//   旧写法只看文件年龄，超过 30 分钟不管死活直接清掉标记 ⇒
//   看护进程还在跑时第二个实例会再排一个，两个进程抢同一个 app.asar。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readRenamePending, scheduleAsarRenameWhenIdle } from "../lib/desktop.js";

function tempDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `purge-rename-${tag}-`));
}

test("readRenamePending：持有者还活着 ⇒ 标记有效", () => {
  const dir = tempDir("alive");
  const lock = path.join(dir, "x.rename-pending");
  fs.writeFileSync(
    lock,
    JSON.stringify({ schema: 1, host: os.hostname(), pid: process.pid, createdAt: Date.now() }),
    "utf8",
  );
  const state = readRenamePending(lock);
  assert.equal(state.pending, true, "活着的持有者必须让标记继续有效");
  assert.equal(state.stale, false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("readRenamePending：持有者已死 ⇒ 标记该清掉", () => {
  const dir = tempDir("dead");
  const lock = path.join(dir, "x.rename-pending");
  fs.writeFileSync(
    lock,
    JSON.stringify({ schema: 1, host: os.hostname(), pid: 999999999, createdAt: Date.now() }),
    "utf8",
  );
  const state = readRenamePending(lock);
  assert.equal(state.pending, false, "死掉的持有者留下的标记不算数");
  assert.equal(state.stale, true, "要允许清掉重做");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("readRenamePending：旧格式（只有时间戳）按年龄兜底", () => {
  const dir = tempDir("legacy");
  const lock = path.join(dir, "x.rename-pending");
  fs.writeFileSync(lock, `${Date.now()}\n`, "utf8");
  const state = readRenamePending(lock);
  assert.equal(state.pending, true, "刚写的旧格式标记仍在有效期内");
  assert.equal(state.stale, false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("readRenamePending：读不出持有者的旧标记超过有效期 ⇒ 该清掉", () => {
  const dir = tempDir("legacy-old");
  const lock = path.join(dir, "x.rename-pending");
  fs.writeFileSync(lock, `${Date.now()}\n`, "utf8");
  const old = new Date(Date.now() - 31 * 60 * 1000);
  fs.utimesSync(lock, old, old);
  const state = readRenamePending(lock);
  assert.equal(state.pending, false);
  assert.equal(state.stale, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("readRenamePending：没有标记 ⇒ 既不 pending 也不 stale", () => {
  const dir = tempDir("none");
  const state = readRenamePending(path.join(dir, "missing.rename-pending"));
  assert.equal(state.pending, false);
  assert.equal(state.stale, false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("scheduleAsarRenameWhenIdle：已有活标记时不再排队第二个看护进程", () => {
  const dir = tempDir("skip");
  const asar = path.join(dir, "app.asar");
  fs.writeFileSync(asar, "x", "utf8");
  const lock = `${asar}.rename-pending`;
  fs.writeFileSync(
    lock,
    JSON.stringify({ schema: 1, host: os.hostname(), pid: process.pid, createdAt: Date.now() }),
    "utf8",
  );
  const result = scheduleAsarRenameWhenIdle({ exe: path.join(dir, "DSH Desktop.exe"), asar });
  assert.equal(result.pending, true);
  assert.equal(result.already, true, "已有活标记时不得再排一个看护进程");
  // 标记内容不该被这次调用改写（改写就等于把别人的持有者信息抹了）。
  const raw = JSON.parse(fs.readFileSync(lock, "utf8"));
  assert.equal(raw.pid, process.pid);
  fs.rmSync(dir, { recursive: true, force: true });
});
