// 结构化审计日志回归：追加/读取、轮转、符号链接拒绝、写入失败不致命、路由挂载。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { logAudit, readAudit, AUDIT_FILE, AUDIT_MAX_BYTES, AUDITED_ROUTES } from "../lib/audit.js";

test("logAudit 追加 + readAudit 倒序读取，不写 body", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-purge-audit-"));
  try {
    assert.deepEqual(readAudit({ home: tmp }), []);
    assert.equal(logAudit("http.mutate", { route: "/dsh-purge/apply", status: 200 }, tmp), true);
    assert.equal(logAudit("http.mutate", { route: "/dsh-purge/revert", status: 500 }, tmp), true);
    const rows = readAudit({ home: tmp });
    assert.equal(rows.length, 2);
    assert.equal(rows[0].event, "http.mutate");
    assert.equal(rows[0].route, "/dsh-purge/revert", "最新一条应在最前");
    assert.ok(rows[0].at && rows[0].pid);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("审计目录是符号链接时拒绝写入，不抛到调用方", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-purge-audit-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-purge-outside-"));
  try {
    if (process.platform === "win32") return; // Windows 符号链接需提权，跳过
    fs.symlinkSync(outside, path.join(tmp, "dsh-purge-audit"), "dir");
    const ok = logAudit("http.mutate", { route: "/dsh-purge/apply" }, tmp);
    assert.equal(ok, false, "符号链接目录应拒绝写入且返回 false");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("轮转阈值常量存在，AUDITED_ROUTES 覆盖 6 个变更路由", () => {
  assert.equal(AUDIT_MAX_BYTES, 1024 * 1024);
  for (const route of [
    "/dsh-purge/apply", "/dsh-purge/revert", "/dsh-purge/uninstall",
    "/dsh-purge/update", "/dsh-purge/override", "/dsh-purge/own-servers",
  ]) {
    assert.ok(AUDITED_ROUTES.includes(route), `${route} 应被审计`);
  }
});

test("主插件挂载审计查询路由并在包装器里记录状态", () => {
  const src = fs.readFileSync(new URL("../lib/index.js", import.meta.url), "utf8");
  assert.match(src, /from "\.\/audit\.js"/);
  assert.match(src, /path: "\/dsh-purge\/audit"/);
  assert.match(src, /readAudit\(\{ limit/);
  assert.match(src, /logAudit\("http\.mutate"/);
  assert.match(src, /AUDITED_ROUTES\.includes\(spec\.path\)/);
});
