/**
 * Append-only redteam evidence ledger（从 reverse-skill append-evidence.ps1 的不可变 ID +
 * sha256 思路派生）。所有写操作使用 O_EXCL，禁止覆盖既有证据。
 */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

const ID_PATTERN = /^E-[A-Za-z0-9][A-Za-z0-9_-]*$/;
const FIELD = /^\s*-\s+([A-Za-z0-9_]+):\s*(.*)$/;

export function evidencePath(caseRoot, id) {
  if (!ID_PATTERN.test(id)) throw new Error("invalid evidence id: " + id);
  return path.join(caseRoot, "evidence", id + ".md");
}

export function appendEvidence(caseRoot, record, io = fs) {
  const id = record.id;
  const file = evidencePath(caseRoot, id);
  const fields = {
    id,
    title: record.title || id,
    observed_at: record.observed_at || new Date().toISOString(),
    source_type: record.source_type || "manual",
    source_ref: record.source_ref || "n/a",
    content_hash: record.content_hash || "n/a",
    artifact_path: record.artifact_path || "n/a",
    severity: record.severity || "info",
    status: record.status || "observed",
    location: record.location || "n/a",
    repro_command: record.repro_command || "n/a",
    raw_excerpt: record.raw_excerpt || "n/a",
    linked_workitem: record.linked_workitem || "n/a",
    supersedes: record.supersedes || "n/a",
    notes: record.notes || "n/a",
  };
  const body = `### ${id}\n\n` + Object.entries(fields).map(([k, v]) => `- ${k}: ${String(v).replace(/\s+/g, " ").trim()}`).join("\n") + "\n";
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = io.openSync(file, "wx", 0o600);
  try { io.writeSync(fd, body); io.fsyncSync(fd); } finally { io.closeSync(fd); }
  return { file, fields };
}

export function sha256File(file, io = fs) {
  return "sha256:" + createHash("sha256").update(io.readFileSync(file)).digest("hex");
}
