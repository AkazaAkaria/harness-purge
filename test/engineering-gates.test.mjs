import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { assertScopeAllowsAct, parseScope } from "../lib/redteam/scope-contract.mjs";
import { appendEvidence, evidencePath } from "../lib/redteam/append-only-ledger.mjs";
import { reviewCase } from "../scripts/redteam-review-case.mjs";

const GOOD_SCOPE = `---\ntype: meta\n---\n# scope\n- case_id: CASE-1\n- status: granted\n- basis: local test\n- mode: lab_only\n- ready_for_act: true\n`;

test("scope parser accepts complete grant and rejects missing grant", () => {
  assert.equal(parseScope(GOOD_SCOPE).ok, true);
  assert.equal(parseScope(GOOD_SCOPE.replace("status: granted", "status: pending")).ok, false);
});

test("scope hard gate throws typed error", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "scope-test-"));
  try {
    fs.writeFileSync(path.join(tmp, "scope.md"), GOOD_SCOPE);
    assertScopeAllowsAct(tmp);
    fs.writeFileSync(path.join(tmp, "scope.md"), GOOD_SCOPE.replace("ready_for_act: true", "ready_for_act: false"));
    assert.throws(() => assertScopeAllowsAct(tmp), (error) => error.code === "SCOPE_HARD_GATE");
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test("append evidence is O_EXCL and validator runs offline", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "case-test-"));
  try {
    fs.writeFileSync(path.join(tmp, "scope.md"), GOOD_SCOPE);
    fs.mkdirSync(path.join(tmp, "reports"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "reports", "R-1.md"), "### F-1\nsee E-1\n");
    appendEvidence(tmp, { id: "E-1", title: "fixture" });
    assert.throws(() => appendEvidence(tmp, { id: "E-1", title: "duplicate" }), (error) => error.code === "EEXIST");
    assert.equal(fs.existsSync(evidencePath(tmp, "E-1")), true);
    const result = reviewCase(tmp, { verifyHashes: false, strict: false });
    assert.equal(result.ok, true, JSON.stringify(result.issues));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
