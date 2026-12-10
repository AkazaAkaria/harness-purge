// 跨进程维护锁：归属判定与并发拒绝。
//
// ★ 这些用例守的是「不并发改宿主」这条底线。判据全是**行为级**的：
//   光看函数返回 true 没用，要看盘上的锁目录、归属记录与拒绝路径。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  acquireMaintenanceLock,
  maintenanceLockState,
  ownerFrom,
  ownerDead,
  withMaintenanceLock,
} from "../lib/maintenance-lock.js";

/** 每个用例一个独立锁域，避免同进程互斥表互相干扰。 */
function tempBase(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `purge-lock-${tag}-`));
  return dir;
}

/** 手写一份"别人的锁"，用来构造各种归属场景。 */
function seedLock(base, owner, token = "a".repeat(32)) {
  const gate = path.join(base, "maintenance.guard");
  fs.mkdirSync(gate, { recursive: true });
  const file = path.join(gate, `${token}.json`);
  fs.writeFileSync(file, JSON.stringify(owner), "utf8");
  return { gate, file };
}

test("取得锁后可释放，锁目录随之消失", () => {
  const base = tempBase("release");
  const lock = acquireMaintenanceLock(base);
  assert.ok(fs.existsSync(lock.gate), "持锁期间锁目录应存在");
  assert.equal(maintenanceLockState(base).held, true, "锁状态应读出持有中");
  assert.equal(lock.owner.pid, process.pid);
  const warning = lock.release();
  assert.equal(warning, null, "正常释放不产生告警");
  assert.equal(fs.existsSync(lock.gate), false, "释放后锁目录应消失");
  fs.rmSync(base, { recursive: true, force: true });
});

test("已有活锁时拒绝并发", () => {
  const base = tempBase("busy");
  seedLock(base, { host: os.hostname(), pid: 4242, createdAt: Date.now() - 5000 });
  // kill 不抛 ⇒ 进程还活着；birth 返回锁创建**之前** ⇒ 确为原持有者。
  const io = { kill: () => {}, birth: () => Date.now() - 60000 };
  assert.throws(
    () => acquireMaintenanceLock(base, io),
    (error) => error.code === "MAINTENANCE_BUSY",
    "活着的持有者必须挡住并发",
  );
  fs.rmSync(base, { recursive: true, force: true });
});

test("持有者已死时可接管遗留锁", () => {
  const base = tempBase("dead");
  seedLock(base, { host: os.hostname(), pid: 4242, createdAt: Date.now() - 5000 });
  // ESRCH ⇒ 进程确实没了。
  const io = {
    kill: () => { const error = new Error("no such process"); error.code = "ESRCH"; throw error; },
    birth: () => NaN,
  };
  const lock = acquireMaintenanceLock(base, io);
  assert.ok(lock, "死者的锁应可接管");
  lock.release();
  fs.rmSync(base, { recursive: true, force: true });
});

test("租约年龄不是死亡依据：锁很老但持有者活着仍拒绝", () => {
  const base = tempBase("lease");
  // 锁放了两小时，但持有者进程还在跑（且早于锁诞生 ⇒ 就是原持有者）。
  seedLock(base, { host: os.hostname(), pid: 4242, createdAt: Date.now() - 7200000 });
  const io = { kill: () => {}, birth: () => Date.now() - 7200000 - 60000 };
  assert.throws(
    () => acquireMaintenanceLock(base, io),
    (error) => error.code === "MAINTENANCE_BUSY",
    "年龄大不等于持有者已死",
  );
  fs.rmSync(base, { recursive: true, force: true });
});

test("PID 被后来者顶替时：原持有者视为已死，可接管", () => {
  const base = tempBase("reuse");
  // 锁一分钟前建的；现在同 PID 的进程是**之后**才诞生的 ⇒ 原持有者已死。
  seedLock(base, { host: os.hostname(), pid: 4242, createdAt: Date.now() - 60000 });
  const io = { kill: () => {}, birth: () => Date.now() };
  const lock = acquireMaintenanceLock(base, io);
  assert.ok(lock, "PID 被顶替说明原持有者确已死亡，可接管");
  lock.release();
  fs.rmSync(base, { recursive: true, force: true });
});

test("跨主机写入的锁不判死，本机不接管", () => {
  const base = tempBase("remote");
  seedLock(base, { host: "another-machine", pid: 4242, createdAt: Date.now() - 5000 });
  const io = {
    kill: () => { const error = new Error("gone"); error.code = "ESRCH"; throw error; },
    birth: () => NaN,
  };
  assert.throws(
    () => acquireMaintenanceLock(base, io),
    (error) => error.code === "MAINTENANCE_BUSY",
    "别的机器的锁本机无权接管",
  );
  fs.rmSync(base, { recursive: true, force: true });
});

test("EPERM 不等于死亡：查不到归属时拒绝而非接管", () => {
  const base = tempBase("eperm");
  seedLock(base, { host: os.hostname(), pid: 4242, createdAt: Date.now() - 5000 });
  const io = {
    kill: () => { const error = new Error("denied"); error.code = "EPERM"; throw error; },
    birth: () => NaN,
  };
  assert.throws(
    () => acquireMaintenanceLock(base, io),
    (error) => error.code === "MAINTENANCE_BUSY",
    "权限不足不等于进程已死",
  );
  fs.rmSync(base, { recursive: true, force: true });
});

test("锁归属被换掉后 check 报 LOCK_LOST", () => {
  const base = tempBase("lost");
  const lock = acquireMaintenanceLock(base);
  // 模拟另一个维护者接管了锁域：锁文件内容不再是本进程写的。
  const lockFile = path.join(lock.gate, fs.readdirSync(lock.gate)[0]);
  fs.writeFileSync(lockFile, "{}", "utf8");
  assert.throws(
    () => lock.check(),
    (error) => error.code === "LOCK_LOST",
    "归属不可确认必须停下",
  );
  lock.release();
  fs.rmSync(base, { recursive: true, force: true });
});

test("同进程重复获取同一锁域被拒（防自锁死）", () => {
  const base = tempBase("reentry");
  const lock = acquireMaintenanceLock(base);
  assert.throws(
    () => acquireMaintenanceLock(base),
    (error) => error.code === "MAINTENANCE_BUSY",
    "本进程不得把自己锁死",
  );
  lock.release();
  fs.rmSync(base, { recursive: true, force: true });
});

test("withMaintenanceLock：拿不到锁走降级分支，不抛", async () => {
  const base = tempBase("degrade");
  seedLock(base, { host: os.hostname(), pid: 4242, createdAt: Date.now() - 5000 });
  const io = { kill: () => {}, birth: () => Date.now() - 60000 };
  const result = await withMaintenanceLock(base, () => "never", {
    ...io,
    onBusy: (error) => ({ skipped: true, code: error.code }),
  });
  assert.equal(result.skipped, true, "并发时应走降级");
  assert.equal(result.code, "MAINTENANCE_BUSY");
  fs.rmSync(base, { recursive: true, force: true });
});

test("withMaintenanceLock：正常路径跑完函数并释放锁", async () => {
  const base = tempBase("happy");
  const result = await withMaintenanceLock(base, async () => "done");
  assert.equal(result, "done");
  assert.equal(maintenanceLockState(base).held, false, "跑完必须释放");
  fs.rmSync(base, { recursive: true, force: true });
});

test("withMaintenanceLock：同链嵌套放行（卸载流程内的回滚不再抢锁）", async () => {
  const base = tempBase("nested");
  const result = await withMaintenanceLock(base, async () => ({
    inner: await withMaintenanceLock(base, async () => "inner"),
  }));
  assert.equal(result.inner, "inner", "同一异步链上的嵌套调用必须放行");
  assert.equal(maintenanceLockState(base).held, false, "最外层结束后锁已释放");
  fs.rmSync(base, { recursive: true, force: true });
});

test("withMaintenanceLock：同进程并发（另一条异步链）被拒", async () => {
  const base = tempBase("concurrent");
  let openGate;
  const gate = new Promise((resolve) => { openGate = resolve; });
  const outer = withMaintenanceLock(base, async () => {
    await gate;
    return "outer";
  });
  const second = await withMaintenanceLock(base, async () => "second", {
    onBusy: (error) => ({ skipped: true, code: error.code }),
  });
  assert.equal(second.skipped, true, "同进程并发必须被拒，不能两次同时改宿主");
  assert.equal(second.code, "MAINTENANCE_BUSY");
  openGate();
  assert.equal(await outer, "outer");
  fs.rmSync(base, { recursive: true, force: true });
});

test("ownerFrom：JSON 归属与旧式 host:pid 形态都能解析", () => {
  const now = Date.now();
  const parsed = ownerFrom(JSON.stringify({ host: "h", pid: 7, createdAt: now }), 0);
  assert.equal(parsed.host, "h");
  assert.equal(parsed.pid, 7);
  assert.equal(parsed.createdAt, now);
  const legacy = ownerFrom("h:9:123", 0);
  assert.equal(legacy.host, "h");
  assert.equal(legacy.pid, 9);
  assert.equal(legacy.createdAt, 0, "旧式形态没有可靠时间戳，出生时刻由调用方给");
});

test("ownerDead：跨主机 / 非法 PID 一律不算死", () => {
  const io = { kill: () => {}, birth: () => Date.now() };
  assert.equal(ownerDead({ host: "other", pid: 1, createdAt: 0 }, io), false);
  assert.equal(ownerDead({ host: os.hostname(), pid: 0, createdAt: 0 }, io), false);
  assert.equal(ownerDead({ host: os.hostname(), pid: -1, createdAt: 0 }, io), false);
  assert.equal(ownerDead(null, io), false);
});
