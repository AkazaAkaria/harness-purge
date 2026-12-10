import test from "node:test";
import assert from "node:assert/strict";
import { classifyError, createDiagnosticRedactor, errorRecord } from "../lib/observability/error-contract.mjs";

test("classifyError keeps stable classes", () => {
  assert.equal(classifyError(Object.assign(new Error("x"), { code: "ENOENT" })), "filesystem");
  assert.equal(classifyError(Object.assign(new Error("x"), { code: "SCOPE_HARD_GATE" })), "scope_gate");
  assert.equal(classifyError(new Error("fetch failed")), "transport");
  assert.equal(classifyError(new Error("sha256 mismatch")), "source_integrity");
});

test("diagnostic redaction covers literal, url and base64 variants", () => {
  const secret = "fixture-secret";
  const redactor = createDiagnosticRedactor([secret]);
  assert.equal(redactor.text("plain " + secret), "plain [redacted diagnostic value]");
  assert.equal(redactor.text(encodeURIComponent(secret)), "[redacted diagnostic value]");
  assert.equal(redactor.text(Buffer.from(secret).toString("base64")), "[redacted diagnostic value]");
});

test("error record retains raw failure text and contract schema", () => {
  const record = errorRecord(new Error("boom: /path/to/file"), {
    operation: "unit-test",
    secrets: ["/path/to/file"],
    now: () => "2026-01-01T00:00:00.000Z",
  });
  assert.equal(record.schema, "dsh-purge.error-contract/v1");
  assert.equal(record.retained_raw, true);
  assert.equal(record.message, "boom: [redacted diagnostic value]");
});
