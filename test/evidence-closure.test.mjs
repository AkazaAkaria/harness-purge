// 证据 stale / 依赖闭包 + 审计分页回归。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { inspectEvidenceLinks, evidenceClosure, EVIDENCE_CLOSURE_SCHEMA, DEFAULT_READ_BUDGET } from "../lib/evidence-closure.js";
import { readAuditPage, auditRecords } from "../lib/audit-history.js";
import { logAudit } from "../lib/audit.js";

function sha(bytes) { return createHash("sha256").update(bytes).digest("hex"); }

test("inspectEvidenceLinks：verified / ARTIFACT_CHANGED / stale 分得清，不混为一谈", () => {
  const bytes = Buffer.from("report-v1");
  const links = [
    { id: "ev1", kind: "function-dossier", reportId: "r1", sha256: sha(bytes), size: bytes.length,
      context: { attachmentId: "att-1", dbRevision: 7 }, contractRevision: 3 },
    { id: "ev2", kind: "vm-context-model", reportId: "r2", sha256: "0".repeat(64), size: 9 },
  ];
  const out = inspectEvidenceLinks(links, {
    reader: (link) => link.reportId === "r1" ? bytes : Buffer.from("report-v2"),
    context: { attachmentId: "att-2", dbRevision: 8 },
    contractRevision: 4,
  });
  assert.equal(out[0].integrity, "verified");
  assert.ok(out[0].stale);
  assert.deepEqual(out[0].staleReasons, ["attachment-changed", "database-revision-changed", "contract-changed"]);
  assert.equal(out[1].integrity, "unverified");
  assert.equal(out[1].failureCode, "ARTIFACT_CHANGED");
});

test("inspectEvidenceLinks：读预算用尽标 not-read-budget，未读不等于有效", () => {
  const bytes = Buffer.from("x");
  const links = Array.from({ length: 3 }, (_, i) => ({ id: `e${i}`, kind: "x", reportId: `r${i}`, sha256: sha(bytes) }));
  const out = inspectEvidenceLinks(links, { budget: 1, reader: () => bytes });
  assert.equal(out[0].integrity, "verified");
  assert.equal(out[1].integrity, "not-read-budget");
  assert.equal(out[2].integrity, "not-read-budget");
  assert.equal(DEFAULT_READ_BUDGET, 16);
});

test("evidenceClosure：反向依赖遍历义务链，globalStatus 永远 partial", () => {
  const state = {
    taskId: "t1", researchRevision: 5,
    hypotheses: [{ id: "h1", value: { supporting: ["ev1"], opposing: [] } }],
    experiments: [{ id: "e1", value: { inputs: ["ev1"] } }],
    verification: { complete: false, checked: [{ evidenceId: "ev1", reportId: "v1", obligationId: "o1" }] },
    obligations: [
      { id: "o1", value: { dependencies: ["o2"] } },
      { id: "o2", value: { dependencies: [] } },
      { id: "o3", value: { dependencies: ["o1"] } }, // 被验证义务 o1 支撑的上层义务
    ],
    verificationRefs: ["v1"],
  };
  const out = evidenceClosure(state, "ev1");
  assert.equal(out.schema, EVIDENCE_CLOSURE_SCHEMA);
  assert.equal(out.completeWithinTask, false);
  assert.equal(out.globalStatus, "partial");
  const kinds = out.dependencies.map((d) => d.kind);
  assert.ok(kinds.includes("hypothesis") && kinds.includes("experiment") && kinds.includes("verification") && kinds.includes("obligation"));
  assert.equal(out.dependencies.filter((d) => d.id === "o3").length, 1, "义务闭包只展开一次");
  assert.equal(evidenceClosure({}, "none").dependencies.length, 0, "空 state 的闭包为空，但不宣称全局不存在");
});

test("readAuditPage/auditRecords：分页 cursor 稳定，篡改快照后从头重扫，半行不当证据", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-audit-history-"));
  try {
    for (let i = 0; i < 5; i += 1) assert.equal(logAudit("test.page", { i }, home), true);
    const page1 = readAuditPage({ limit: 2, home });
    assert.equal(page1.rows.length, 2);
    assert.ok(page1.nextCursor);
    const page2 = readAuditPage({ limit: 2, home, cursor: page1.nextCursor });
    assert.equal(page2.rows.length, 2);
    assert.notEqual(page2.rows[0].i, page1.rows[0].i);
    const all = auditRecords({ limit: 3, home });
    assert.equal(all.length, 5);
    // 半行追加不应成为证据，且 truncated 提醒调用方
    fs.appendFileSync(path.join(home, "dsh-purge-audit", "audit.jsonl"), '{"at":"broken"');
    const truncated = readAuditPage({ limit: 20, home });
    assert.equal(truncated.truncated, true);
    assert.equal(truncated.rows.length, 5);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
