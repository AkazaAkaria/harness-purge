// 跨进程维护锁：把「物理改宿主」的批次在**整台机器**上串行化。
//
// ★ 为什么需要（主仓的真实缺口，不是臆想的功能）：
//   主仓的「应用 / 重装 / 卸载 / 更新」都是**物理写宿主**：改宿主 node_modules、
//   换 app.asar、删文件。同一台机器上只要有两个 dsh-purge 实例同时动手
//   （面板开着一个、CLI 又跑一次；或两个宿主窗口同时点「应用」），
//   两边会对着同一批文件交错写 ⇒ 备份 / 回滚链互相踩、补丁写一半。
//   仓库里原有的 `.rename-pending` 只是**按年龄判 stale** 的弱标记：
//   30 分钟内 ⇒ 认为"在飞"，超过 30 分钟 ⇒ 不管死活直接清掉。
//   它既挡不住并发，也会在任务仍在飞时误清 ⇒ 换成本模块的归属判定。
//
// ★ 来源：kingcharleslzy-ai/dsh-purge（MIT, Copyright (c) 2026 小杨）的
// lib/maintenance-lock.js 思路，按本仓结构重写（未复制其代码文本）。
//   上游额外提供的 legacy 硬链接兼容路径本仓不需要（本仓没有旧格式锁的
//   历史包袱），已剔除；其余判据逐条保留。
//
// ★ 判据（上游的核心，逐条保留）：
//   1. **租约年龄不是死亡证明**：锁放得久不代表持有者已死。
//   2. **只有 ESRCH 算死亡**：EPERM / 未知错误一律按「活着或无法确认」处理。
//   3. **PID 复用防护**：持有者的进程出生时间必须**早于**锁的创建时间；
//      若它诞生于锁之后 ⇒ 是后来顶替进来的另一个进程 ⇒ 原持有者确已死亡。
//   4. **只回收同主机的锁**：别的机器写在网络盘上的锁，本机不判死、不接管。
//   5. **归属不可确认 ⇒ 停止写入**：宁可拒绝这一轮，也不并发改宿主。
//   6. **原子发布非空目录**：用 rename 发布一个非空目录，避免出现
//      「锁路径存在但里面是空的」这种谁都以为能拿的状态。
//
// ★ 边界：锁目录在 DSH_HOME 下；拿不到锁不是"功能坏了"，而是
//   「这一轮不写宿主」——调用方要把这件事如实报给用户，不能静默跳过。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { AsyncLocalStorage } from "node:async_hooks";

/** 本机主机名。跨主机的锁一律不判死。 */
const HOST = os.hostname();
/** 本进程的诞生时刻（毫秒）。用于 PID 复用判定。 */
const PROCESS_BORN = Date.now() - process.uptime() * 1000;
/** 锁文件名：32 位十六进制 token。 */
const LOCK_NAME_RE = /^[a-f0-9]{32}\.json$/;

/**
 * 持锁的异步链作用域。
 *
 * ★ 为什么要区分「嵌套」与「并发」：
 *   同进程内既可能有**嵌套**（卸载流程内部调用回滚，回滚自己也要拿锁）
 *   也可能有**并发**（面板连点两次「应用」）。前者必须放行，后者必须拒绝。
 *   两者在本进程里长得一模一样（base 都已被持有），只有**异步链**能区分：
 *   嵌套调用在同一条链上，并发调用在另一条链上。
 */
const lockScope = new AsyncLocalStorage();

/** 同进程内已持有的锁：按 base 记一份，避免本进程自己把自己锁死。 */
const heldByBase = new Map();

/** 文件不存在。 */
const absent = (error) => error?.code === "ENOENT";
/** 瞬时 IO 错误：Windows AV / 并发 rmdir 可能短暂挡住目录读。 */
const transientIo = (error) => absent(error) || ["EPERM", "EACCES", "EBUSY"].includes(error?.code);

/** 并发维护：这一轮不写宿主。 */
const busy = (detail) => Object.assign(
  new Error(`已有维护操作或遗留锁：${detail}；未并发修改。请确认原维护进程已退出，不要直接删除活动锁。`),
  { code: "MAINTENANCE_BUSY" },
);
/** 归属不可确认：宁可停下，也不并发改宿主。 */
const lost = () => Object.assign(
  new Error("维护锁归属无法确认，本次操作已停止；保留备份与恢复目录，未继续写入或自动恢复。"),
  { code: "LOCK_LOST" },
);

/**
 * 生成一份归属记录（host / pid / createdAt）。
 *
 * 用于在盘上标记「谁在看着这件事」，让后来者能判它是死是活，
 * 而不是只能凭文件年龄猜。
 *
 * @param {number} [pid] 持有者 PID。
 * @param {number} [createdAt] 记录诞生时刻（毫秒）。
 * @returns {object} 归属记录。
 */
export function ownerRecord(pid = process.pid, createdAt = Date.now()) {
  return { schema: 1, host: HOST, pid, createdAt };
}

/**
 * 取某个 PID 对应进程的诞生时刻（毫秒时间戳）。
 *
 * 用来防 PID 复用：光看「PID 还活着」不够，必须确认它是**锁创建之后**
 * 才诞生的那个进程。
 *
 * @param {number} pid 目标 PID。
 * @returns {number} 毫秒时间戳；取不到返回 NaN。
 */
export function processBirth(pid) {
  if (pid === process.pid) return PROCESS_BORN;
  try {
    if (process.platform === "win32") {
      const command = `$p=Get-Process -Id ${pid} -ErrorAction Stop; ([DateTimeOffset]$p.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds()`;
      const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], {
        encoding: "utf8",
        timeout: 5000,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
      return Number(String(out).trim());
    }
    const text = execFileSync("/bin/ps", ["-p", String(pid), "-o", "lstart="], {
      encoding: "utf8",
      timeout: 5000,
      env: { ...process.env, LC_ALL: "C" },
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return Date.parse(text);
  } catch {
    return NaN;
  }
}

/**
 * 解析锁的归属记录。
 *
 * @param {string} raw 锁文件原文。
 * @param {number} createdAt 锁文件 mtime（毫秒）。
 * @returns {{host: string, pid: number, createdAt: number}} 归属对象。
 */
export function ownerFrom(raw, createdAt) {
  try {
    const value = JSON.parse(raw);
    if (value && typeof value === "object") {
      return {
        host: typeof value.host === "string" ? value.host : HOST,
        pid: Number(value.pid),
        createdAt: Number.isFinite(Number(value.createdAt)) ? Number(value.createdAt) : createdAt,
      };
    }
  } catch { /* 非 JSON：按旧式 host:pid 形态解析 */ }
  const parts = String(raw).trim().split(":");
  return {
    host: parts.length >= 3 ? parts[0] : HOST,
    pid: Number(parts.length >= 3 ? parts[1] : parts[0]),
    createdAt,
  };
}

/**
 * 锁的持有者是否**确已**死亡。
 *
 * 判据收紧到「证据齐全才算死」：
 *   - 别的机器写的锁 ⇒ 不判死（本机无权接管）。
 *   - 进程查不到且错误码是 ESRCH ⇒ 算死。
 *   - EPERM / 其它错误 ⇒ **不算死**（可能是权限问题，不是人没了）。
 *   - 进程还在 ⇒ 还要看它的出生时刻：必须**早于**锁的创建时刻才算原持有者；
 *     诞生于锁之后 ⇒ 是 PID 被后来者顶替 ⇒ 原持有者确已死亡，可接管。
 *
 * @param {object} owner 归属对象。
 * @param {object} io 可注入的 IO（测试用）。
 * @returns {boolean} 是否确已死亡。
 */
export function ownerDead(owner, io) {
  if (!owner || owner.host !== HOST) return false;
  if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) return false;
  try {
    io.kill(owner.pid, 0);
  } catch (error) {
    // ESRCH = 进程确实没了；ERR_OUT_OF_RANGE / ERR_INVALID_ARG_TYPE = 这个 PID
    // 根本不是一个合法进程号 ⇒ 同样算没了。
    // 其余（EPERM 等）一律按「活着或无法确认」处理 —— 权限不足不是人没了。
    return error?.code === "ESRCH"
      || error?.code === "ERR_OUT_OF_RANGE"
      || error?.code === "ERR_INVALID_ARG_TYPE"
      || error?.code === "ERR_INVALID_ARG_VALUE";
  }
  const start = io.birth(owner.pid);
  // 精度余量覆盖 ps 的秒级分辨率与调度差异。
  return Number.isFinite(start) && Number.isFinite(owner.createdAt) && start > owner.createdAt + 2000;
}

/**
 * 读取某个 base 上当前锁的归属（只读诊断）。
 *
 * @param {string} base 锁域根目录（通常是 DSH_HOME）。
 * @returns {{held: boolean, owner: object|null, path: string}} 锁状态。
 */
export function maintenanceLockState(base) {
  const root = path.resolve(base);
  const gate = path.join(root, "maintenance.guard");
  const state = { held: false, owner: null, path: gate };
  let names = [];
  try {
    names = fs.readdirSync(gate);
  } catch {
    return state;
  }
  if (names.length !== 1 || !LOCK_NAME_RE.test(names[0])) return state;
  try {
    const file = path.join(gate, names[0]);
    state.owner = ownerFrom(fs.readFileSync(file, "utf8"), fs.statSync(file).mtimeMs);
    state.held = true;
  } catch {
    return state;
  }
  return state;
}

/**
 * 取得跨进程维护锁。
 *
 * @param {string} base 锁域根目录（通常是 DSH_HOME）。目录不存在会被创建。
 * @param {object} [options] 可注入的 IO（测试用）：`fs` / `kill` / `birth`。
 * @returns {{check: Function, release: Function, gate: string, owner: object}} 锁句柄。
 * @throws {Error} 并发维护（code=MAINTENANCE_BUSY）或归属不可确认（code=LOCK_LOST）。
 */
export function acquireMaintenanceLock(base, options = {}) {
  const io = { fs, kill: process.kill.bind(process), birth: processBirth, ...options };
  const root = path.resolve(base);
  const existing = heldByBase.get(root);
  if (existing) {
    throw busy("本进程已持有该锁域的维护锁（可能是嵌套调用）");
  }
  const gate = path.join(root, "maintenance.guard");
  const token = randomBytes(16).toString("hex");
  const name = `${token}.json`;
  const owner = { schema: 1, host: HOST, pid: process.pid, createdAt: Date.now(), token };
  const raw = JSON.stringify(owner);
  const stage = path.join(root, `.maintenance-${token}`);

  try {
    io.fs.mkdirSync(root, { recursive: true });
  } catch (error) {
    // 锁域建不出来 ⇒ 拿不到锁。调用方按"本轮不写宿主"处理。
    throw Object.assign(busy(`锁域目录不可用：${error?.message || error}`), { code: "MAINTENANCE_UNAVAILABLE" });
  }
  try {
    io.fs.mkdirSync(stage, { mode: 0o700 });
    io.fs.writeFileSync(path.join(stage, name), raw, { flag: "wx", mode: 0o600 });
  } catch (error) {
    try { io.fs.unlinkSync(path.join(stage, name)); } catch { /* ignore */ }
    try { io.fs.rmdirSync(stage); } catch { /* ignore */ }
    throw Object.assign(busy(`锁记录写入失败：${error?.message || error}`), { code: "MAINTENANCE_UNAVAILABLE" });
  }

  let held = false;

  /** 复核锁仍属本进程；属主被换掉就停下。 */
  function check() {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const current = io.fs.readFileSync(path.join(gate, name), "utf8");
        if (current !== raw) throw lost();
        return;
      } catch (error) {
        if (error?.code === "LOCK_LOST" || absent(error)) {
          throw Object.assign(lost(), { cause: error });
        }
        if (attempt === 2) {
          throw Object.assign(
            new Error("维护锁读取失败，归属未知；停止后续写入，保留恢复目录。"),
            { code: "LOCK_UNREADABLE", cause: error },
          );
        }
      }
    }
  }

  /** 释放锁。失败不抛（调用点在 finally 里），改为返回结构化告警。 */
  function release() {
    let failure = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        if (held) {
          const current = io.fs.readFileSync(path.join(gate, name), "utf8");
          if (current !== raw) throw lost();
          io.fs.unlinkSync(path.join(gate, name));
          held = false;
          try {
            io.fs.rmdirSync(gate);
          } catch (error) {
            if (!absent(error) && !["ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
          }
        }
        heldByBase.delete(root);
        return null;
      } catch (error) {
        failure = error;
      }
    }
    // 释放失败：**保留现场**。锁还在盘上，归属可查 ⇒ 下一轮会按归属判定处理。
    return {
      stage: "lock-release",
      code: failure?.code || "LOCK_RELEASE_FAILED",
      cause: failure?.cause?.code || "",
    };
  }

  try {
    for (let attempt = 0; attempt < 4; attempt++) {
      let stat = null;
      try {
        stat = io.fs.lstatSync(gate);
      } catch (error) {
        if (!absent(error)) throw error;
      }
      if (stat === null) {
        try {
          // 原子发布一个**非空**目录：rename 不会暴露"空锁路径"。
          io.fs.renameSync(stage, gate);
          held = true;
          break;
        } catch (error) {
          // 并发者抢先发布 ⇒ 回到循环重新判定归属。
          if (["EEXIST", "ENOTEMPTY", "EPERM", "EACCES"].includes(error.code)) continue;
          throw error;
        }
      }
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw busy("维护互斥目录类型异常");
      let names = [];
      try {
        names = io.fs.readdirSync(gate);
      } catch (error) {
        if (transientIo(error)) continue;
        throw error;
      }
      if (names.length === 0) {
        // 空 gate 只能是崩溃残留：清掉再抢。
        try {
          io.fs.rmdirSync(gate);
        } catch (error) {
          if (!transientIo(error) && !["ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
        }
        continue;
      }
      if (names.length !== 1 || !LOCK_NAME_RE.test(names[0])) throw busy("维护互斥目录内容未知");
      const file = path.join(gate, names[0]);
      let prior;
      try {
        prior = ownerFrom(io.fs.readFileSync(file, "utf8"), NaN);
      } catch (error) {
        if (transientIo(error)) continue;
        throw busy(`锁记录不可读：${error?.message || error}`);
      }
      if (!ownerDead(prior, io)) {
        throw busy(`进程 ${prior.pid || "未知"} 的归属尚未结束或无法确认`);
      }
      // 只删死者的唯一文件名；并发者发布的是另一个非空目录，rmdir 会安全失败。
      try {
        io.fs.unlinkSync(file);
      } catch (error) {
        if (!transientIo(error)) throw error;
      }
      try {
        io.fs.rmdirSync(gate);
      } catch (error) {
        if (!transientIo(error) && !["ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
      }
    }
    if (!held) throw busy("其他维护进程正在接管");
    heldByBase.set(root, { name, owner });
    check();
    return { check, release, gate, owner };
  } catch (error) {
    release();
    throw error;
  } finally {
    // 抢锁失败时 stage 目录没被 rename 走，得自己清。
    try { io.fs.unlinkSync(path.join(stage, name)); } catch { /* ignore */ }
    try { io.fs.rmdirSync(stage); } catch { /* ignore */ }
  }
}

/**
 * 拿锁跑一段物理写入；结束（成功或失败）都释放。
 *
 * 嵌套与并发的区分：
 *   - **嵌套**（同一条异步链上再拿一次锁）⇒ 直接放行，沿用外层的锁。
 *   - **并发**（另一条异步链同时要锁）⇒ 拒绝，走降级分支。
 *
 * 拿不到锁时**不抛**，而是把 busy 原因交给调用方的降级函数决定怎么报。
 *
 * @param {string} base 锁域根目录。
 * @param {Function} fn 要跑的写入函数。
 * @param {object} [options] `onBusy`：拿不到锁时的降级（收不到锁时调用）；其余透传给 acquire。
 * @returns {Promise<*>} fn 的返回值，或降级函数的返回值。
 */
export async function withMaintenanceLock(base, fn, options = {}) {
  const { onBusy, ...acquireOptions } = options || {};
  const root = path.resolve(base);
  const scope = lockScope.getStore();
  if (scope && scope.root === root) {
    // 同一条异步链上的嵌套调用：外层已经持锁，直接沿用，不再抢。
    return await fn(scope.lock);
  }
  let lock = null;
  try {
    lock = acquireMaintenanceLock(root, acquireOptions);
  } catch (error) {
    if (typeof onBusy === "function") return onBusy(error);
    throw error;
  }
  try {
    if (typeof lock.check === "function") lock.check();
    return await lockScope.run({ root, lock }, () => fn(lock));
  } finally {
    const warning = lock.release();
    if (warning) {
      console.warn("[dsh-purge] 维护锁释放未完成：", warning.code, warning.cause || "");
    }
  }
}
