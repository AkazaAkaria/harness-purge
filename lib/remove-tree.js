/**
 * 安全删除：只删目录项，绝不进入符号链接 / Windows junction 内部（P0 第 4 步）。
 *
 * 根因（吸收自 zzzz666888-dsh-purge-optimized/lib/remove-tree.js）：
 *   原生 fs.rmSync({recursive:true}) 在 Windows 上会穿进 junction 把目标目录内容一起删掉。
 *   本插件要清的是自己的临时目录和解包副本，一旦里面恰好有链接（pnpm 布局常见），
 *   原生递归删除就会删到插件目录甚至宿主运行时。
 *
 * 纪律：
 *   1. lstat 先于 isDirectory——删除目标永不 stat/realpath 穿透。
 *   2. 链接一律 unlink，目录一律非递归 rmdir，不给原生递归留后路。
 *   3. 文件系统根、显式 protect 的路径直接拒绝，不靠调用方自觉。
 *   4. 可重试错误（EBUSY/EMFILE/ENFILE/ENOTEMPTY/EPERM）按退避重试，修 Windows 占用删除失败。
 */
import fs from "node:fs";
import path from "node:path";

const RETRYABLE = new Set(["EBUSY", "EMFILE", "ENFILE", "ENOTEMPTY", "EPERM"]);

function guardRoot(target) {
  const root = path.resolve(String(target || ""));
  if (!root || root === path.parse(root).root) throw new Error("refuse to remove filesystem root");
  return root;
}

/**
 * protect 里的路径不能被删：目标等于它、或是它的祖先时都拒绝
 * （防止误删 DSH_HOME / 插件根这类不该动的东西）。
 */
function guardProtected(root, protect = []) {
  const abs = (p) => path.resolve(String(p));
  for (const raw of protect) {
    const guarded = abs(raw);
    if (root === guarded) throw new Error(`refuse to remove protected path: ${guarded}`);
    if (root.endsWith(path.sep) === false && guarded.startsWith(root + path.sep)) {
      throw new Error(`refuse to remove ancestor of protected path: ${guarded}`);
    }
  }
}

function delaySync(ms, sleep) {
  if (typeof sleep === "function") { sleep(ms); return; }
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const until = Date.now() + ms;
    while (Date.now() < until) { /* busy wait */ }
  }
}

/**
 * 同步安全删除。返回 { removed:{files,dirs,links}, attempts }。
 * @param {string} target
 * @param {{fs?:object, maxRetries?:number, retryDelay?:number, protect?:string[], sleep?:Function}} options
 */
export function removeTreeNoFollowSync(target, options = {}) {
  const io = options.fs || fs;
  const root = guardRoot(target);
  guardProtected(root, options.protect);
  const maxRetries = Number.isFinite(options.maxRetries) ? Math.max(0, options.maxRetries) : 0;
  const retryDelay = Number.isFinite(options.retryDelay) ? Math.max(0, options.retryDelay) : 100;
  const report = { removed: { files: 0, dirs: 0, links: 0 }, attempts: 0 };

  const walk = (file) => {
    let stat;
    try {
      stat = io.lstatSync(file);
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    try {
      if (stat.isSymbolicLink()) {
        io.unlinkSync(file);
        report.removed.links += 1;
        return;
      }
      if (stat.isDirectory()) {
        for (const name of io.readdirSync(file)) walk(path.join(file, name));
        io.rmdirSync(file); // 非递归：不进入 junction / 子目录内容由上面的 walk 显式处理
        report.removed.dirs += 1;
      } else {
        io.unlinkSync(file);
        report.removed.files += 1;
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  };

  for (let attempt = 0; ; attempt += 1) {
    report.attempts = attempt + 1;
    try {
      walk(root);
      return report;
    } catch (error) {
      if (error.code === "ENOENT") return report;
      if (attempt >= maxRetries || !RETRYABLE.has(error.code)) throw error;
      delaySync(retryDelay * (attempt + 1), options.sleep);
    }
  }
}

/** 异步安全删除，语义与同步版一致。 */
export async function removeTreeNoFollow(target, options = {}) {
  const io = (options.fs || fs).promises;
  const root = guardRoot(target);
  guardProtected(root, options.protect);
  const maxRetries = Number.isFinite(options.maxRetries) ? Math.max(0, options.maxRetries) : 0;
  const retryDelay = Number.isFinite(options.retryDelay) ? Math.max(0, options.retryDelay) : 100;
  const report = { removed: { files: 0, dirs: 0, links: 0 }, attempts: 0 };

  const walk = async (file) => {
    let stat;
    try {
      stat = await io.lstat(file);
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    try {
      if (stat.isSymbolicLink()) {
        await io.unlink(file);
        report.removed.links += 1;
        return;
      }
      if (stat.isDirectory()) {
        for (const name of await io.readdir(file)) await walk(path.join(file, name));
        await io.rmdir(file);
        report.removed.dirs += 1;
      } else {
        await io.unlink(file);
        report.removed.files += 1;
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  };

  for (let attempt = 0; ; attempt += 1) {
    report.attempts = attempt + 1;
    try {
      await walk(root);
      return report;
    } catch (error) {
      if (error.code === "ENOENT") return report;
      if (attempt >= maxRetries || !RETRYABLE.has(error.code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, retryDelay * (attempt + 1)));
    }
  }
}
