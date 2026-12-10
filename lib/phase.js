/**
 * reapply 三态与写盘总闸（P0 第 3 步）。
 *
 * 吸收自 555bbbAAA-dsh-purge 的 updatePhaseInfo() / inOfficialInstallWindow()：
 *   active          正常，可写盘
 *   dormant         官方安装空窗期——绝对不写宿主文件、不换包、不杀进程
 *   needs-reapply   宿主版本已变，等用户点「应用」再重打
 *
 * 本模块只做判定，不碰宿主文件；写盘闸门由 reapply.js 在入口调用 mayWrite。
 * 所有外部输入（时钟 / 临时目录 / 文件系统）都可注入，便于回归测试。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const PHASE = {
  ACTIVE: "active",
  DORMANT: "dormant",
  NEEDS_REAPPLY: "needs-reapply",
};

const RESTART_FLAG = "dsh-purge-official-restarting";
const RESTART_LOG = "dsh-purge-official-restart.log";
const DEFAULT_WINDOW_MS = 120000;
const INFLIGHT_FLOOR_MS = 45000;

/**
 * 官方安装空窗判定：只用本地文件，不 spawn。
 * 命中来源：重启标记新鲜 / 重启日志仍在 running 段 / pending 安装包版本与此刻宿主版本不同。
 * pending 版本对比通过可选 pendingVersion/hostVersion 注入，避免本模块依赖宿主探测。
 */
export function inOfficialInstallWindow({
  tmpdir = os.tmpdir,
  now = Date.now,
  fsImpl = fs,
  windowMs = DEFAULT_WINDOW_MS,
  pendingVersion = "",
  hostVersion = "",
} = {}) {
  try {
    const flag = path.join(tmpdir(), RESTART_FLAG);
    if (fsImpl.existsSync(flag)) {
      const age = now() - fsImpl.statSync(flag).mtimeMs;
      if (age >= 0 && age < Math.max(INFLIGHT_FLOOR_MS, windowMs)) {
        return { hit: true, why: "inflight-flag", age };
      }
    }
  } catch { /* 标记读不到不算命中 */ }

  try {
    const log = path.join(tmpdir(), RESTART_LOG);
    if (fsImpl.existsSync(log)) {
      const st = fsImpl.statSync(log);
      if (now() - st.mtimeMs < windowMs) {
        const lines = fsImpl.readFileSync(log, "utf8").split(/\r?\n/).filter(Boolean);
        let begin = -1;
        for (let i = 0; i < lines.length; i += 1) {
          if (/(^|\s)begin$/.test(lines[i])) begin = i;
        }
        if (begin >= 0) {
          const tail = lines.slice(begin);
          if (tail.some((l) => /not starting|rename failed/.test(l))) return { hit: false, why: "aborted" };
          if (tail.some((l) => /(^|\s)started$/.test(l))) return { hit: false, why: "done" };
          return { hit: true, why: "restart-running" };
        }
      }
    }
  } catch { /* 日志读不到不算命中 */ }

  const pending = String(pendingVersion || "").trim();
  const host = String(hostVersion || "").trim();
  if (pending && host && pending !== host) {
    return { hit: true, why: "pending-installer", pending, host };
  }
  return { hit: false, why: "" };
}

/**
 * 纯三态判定。stamp.host_version 与当前宿主版本不同 → needs-reapply。
 * win 为 inOfficialInstallWindow 结果；win.hit 优先于版本差异。
 */
export function updatePhaseInfo({ stamp = null, hostVersion = "", win = null } = {}) {
  if (win?.hit) return { phase: PHASE.DORMANT, why: win.why || "install-window" };
  const recorded = String(stamp?.host_version || "").trim();
  const current = String(hostVersion || "").trim();
  if (recorded && current && recorded !== current) {
    return { phase: PHASE.NEEDS_REAPPLY, why: "host-version-changed", recorded, now: current };
  }
  return { phase: PHASE.ACTIVE, why: "" };
}

/**
 * 写盘总闸：dormant 恒挡；needs-reapply 默认挡，显式 allowNeedsReapply 才放行
 * （reapply/用户点应用场景放行，启动自愈场景挡住）。
 */
export function mayWrite(phase, { allowNeedsReapply = false } = {}) {
  if (phase === PHASE.DORMANT) return false;
  if (phase === PHASE.NEEDS_REAPPLY && !allowNeedsReapply) return false;
  return true;
}
