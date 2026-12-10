/**
 * 红队 scope hard gate（从 reverse-skill/ops/scope-contract.md 派生）。
 * scope.md 不存在 / auth 未 granted / ready_for_act 非 true → 禁止任何 ACT 工具。
 */
import fs from "node:fs";
import path from "node:path";

const FIELD = /^\s*-\s+([A-Za-z0-9_]+):\s*(.*)$/;

function field(text, name) {
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(FIELD);
    if (m && m[1] === name) return m[2].trim();
  }
  return "";
}

export function parseScope(text) {
  const values = {
    caseId: field(text, "case_id"),
    authStatus: field(text, "status"),
    authBasis: field(text, "basis"),
    networkMode: field(text, "mode"),
    readyForAct: field(text, "ready_for_act"),
  };
  const issues = [];
  if (!values.caseId) issues.push("case_id missing");
  if (values.authStatus !== "granted") issues.push("auth.status must be granted");
  if (!values.authBasis) issues.push("auth.basis missing");
  if (!["offline", "lab_only", "authorized_target_only", "unrestricted_lab"].includes(values.networkMode)) {
    issues.push("network_profile.mode invalid");
  }
  if (values.readyForAct !== "true") issues.push("ready_for_act must be true");
  return { ok: issues.length === 0, issues, ...values };
}

export function loadScope(caseRoot, io = fs) {
  const file = path.join(caseRoot, "scope.md");
  try {
    return { ...parseScope(io.readFileSync(file, "utf8")), file };
  } catch (error) {
    return { ok: false, file, issues: [`scope.md unreadable: ${error.message}`] };
  }
}

export function assertScopeAllowsAct(caseRoot, io = fs) {
  const scope = loadScope(caseRoot, io);
  if (!scope.ok) {
    const error = new Error(`scope hard gate blocked: ${scope.issues.join("; ")}`);
    error.code = "SCOPE_HARD_GATE";
    error.scope = scope;
    throw error;
  }
  return scope;
}
