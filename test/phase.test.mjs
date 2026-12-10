// lib/phase.js 三态与写盘闸回归：安装空窗来源、版本漂移、写盘总闸。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const mod = await import("../lib/phase.js");
const { PHASE, inOfficialInstallWindow, updatePhaseInfo, mayWrite } = mod;

function memFs(files = {}) {
  // files: { [path]: { mtimeMs, content } }
  return {
    existsSync: (p) => Object.hasOwn(files, p),
    statSync: (p) => ({ mtimeMs: files[p].mtimeMs }),
    readFileSync: (p) => files[p].content,
  };
}

test("PHASE 三态常量固定", () => {
  assert.deepEqual(PHASE, {
    ACTIVE: "active", DORMANT: "dormant", NEEDS_REAPPLY: "needs-reapply",
  });
});

test("inOfficialInstallWindow：重启标记新鲜命中，过期不命中", () => {
  const base = 1_000_000;
  const flag = path.join("C:/tmp", "dsh-purge-official-restarting");
  assert.equal(
    inOfficialInstallWindow({
      tmpdir: () => "C:/tmp", now: () => base,
      fsImpl: memFs({ [flag]: { mtimeMs: base - 1000, content: "" } }),
    }).why,
    "inflight-flag",
  );
  const expired = inOfficialInstallWindow({
    tmpdir: () => "C:/tmp", now: () => base,
    fsImpl: memFs({ [flag]: { mtimeMs: base - 300000, content: "" } }),
  });
  assert.equal(expired.hit, false);
});

test("inOfficialInstallWindow：日志 running 段命中，started/aborted 不命中", () => {
  const base = 1_000_000;
  const log = path.join("C:/tmp", "dsh-purge-official-restart.log");
  const running = inOfficialInstallWindow({
    tmpdir: () => "C:/tmp", now: () => base,
    fsImpl: memFs({ [log]: { mtimeMs: base - 1000, content: "begin\nstep1\nstep2\n" } }),
  });
  assert.equal(running.why, "restart-running");
  const done = inOfficialInstallWindow({
    tmpdir: () => "C:/tmp", now: () => base,
    fsImpl: memFs({ [log]: { mtimeMs: base - 1000, content: "begin\nstarted\n" } }),
  });
  assert.deepEqual({ hit: done.hit, why: done.why }, { hit: false, why: "done" });
  const aborted = inOfficialInstallWindow({
    tmpdir: () => "C:/tmp", now: () => base,
    fsImpl: memFs({ [log]: { mtimeMs: base - 1000, content: "begin\nrename failed\n" } }),
  });
  assert.equal(aborted.why, "aborted");
});

test("inOfficialInstallWindow：pending 安装包版本与宿主版本不同命中", () => {
  const none = memFs({});
  const hit = inOfficialInstallWindow({
    tmpdir: () => "C:/tmp", fsImpl: none,
    pendingVersion: "0.3.1", hostVersion: "0.3.0",
  });
  assert.equal(hit.why, "pending-installer");
  assert.equal(hit.pending, "0.3.1");
  const same = inOfficialInstallWindow({
    tmpdir: () => "C:/tmp", fsImpl: none,
    pendingVersion: "0.3.0", hostVersion: "0.3.0",
  });
  assert.equal(same.hit, false);
});

test("updatePhaseInfo：dormant 优先于版本漂移", () => {
  const win = { hit: true, why: "inflight-flag" };
  assert.deepEqual(
    updatePhaseInfo({ stamp: { host_version: "old" }, hostVersion: "new", win }),
    { phase: PHASE.DORMANT, why: "inflight-flag" },
  );
});

test("updatePhaseInfo：版本不同 needs-reapply，一致/缺字段 active", () => {
  assert.deepEqual(
    updatePhaseInfo({ stamp: { host_version: "0.2.2-rc.3" }, hostVersion: "0.2.2-rc.5" }),
    {
      phase: PHASE.NEEDS_REAPPLY, why: "host-version-changed",
      recorded: "0.2.2-rc.3", now: "0.2.2-rc.5",
    },
  );
  assert.equal(updatePhaseInfo({ stamp: { host_version: "v1" }, hostVersion: "v1" }).phase, PHASE.ACTIVE);
  assert.equal(updatePhaseInfo({ stamp: {}, hostVersion: "v1" }).phase, PHASE.ACTIVE);
  assert.equal(updatePhaseInfo().phase, PHASE.ACTIVE);
});

test("mayWrite：dormant 恒挡，needs-reapply 需显式放行", () => {
  assert.equal(mayWrite(PHASE.DORMANT), false);
  assert.equal(mayWrite(PHASE.DORMANT, { allowNeedsReapply: true }), false);
  assert.equal(mayWrite(PHASE.NEEDS_REAPPLY), false);
  assert.equal(mayWrite(PHASE.NEEDS_REAPPLY, { allowNeedsReapply: true }), true);
  assert.equal(mayWrite(PHASE.ACTIVE), true);
  assert.equal(mayWrite(PHASE.ACTIVE, { allowNeedsReapply: true }), true);
});

test("reapply 入口接入了 dormant 闸门（静态保护）", () => {
  const src = fs.readFileSync(new URL("../lib/reapply.js", import.meta.url), "utf8");
  assert.match(src, /import \{ PHASE, inOfficialInstallWindow, updatePhaseInfo, mayWrite \} from "\.\/phase\.js"/);
  // 2026-12-09 dormant 收尾：闸门收拢进 computeApplyGate（补 pending/host 版本注入，
  // 缺口 1+2），reapplyInstalled 与 index.js 四入口统一走它；mayWrite 在组合层调用。
  assert.match(src, /export function computeApplyGate\(/);
  // 2026-12-10 rc.5 真机实证：探测兜底改为 detectHostVersion({ aiBase })，调用点透传
  // options.aiBase——宿主内走路径 1 拿真实宿主版本，runtime.json 陈旧快照不参与闸门判定。
  assert.match(src, /const gate = computeApplyGate\(\{ allowNeedsReapply: options\.allowNeedsReapply === true, aiBase: options\.aiBase \}\)/);
  assert.match(src, /detectHostVersion\(\{ aiBase \}\)/);
  assert.match(src, /const probeBase = aiBase \|\| core\.findAiBase\(\)/);
  assert.match(src, /writable: mayWrite\(gate\.phase, \{ allowNeedsReapply \}\)/);
  assert.match(src, /error: `dormant-\$\{gate\.phase\}`/);
});
