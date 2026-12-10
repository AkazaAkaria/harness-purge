/**
 * 观测性基础件：错误契约 + 原始失败文本保留 + 诊断脱敏。
 * 从 REA 的 error-contract / diagnostic-redaction 思路派生，保持实现自包含。
 */
import crypto from "node:crypto";

export const ERROR_CLASSES = Object.freeze([
  "configuration", "filesystem", "permission", "transport", "host_incompatible",
  "source_integrity", "scope_gate", "tool_failure", "unknown",
]);

export function classifyError(error) {
  const code = error && typeof error.code === "string" ? error.code : "";
  const message = error && typeof error.message === "string" ? error.message : String(error || "");
  if (code === "SCOPE_HARD_GATE") return "scope_gate";
  if (["ENOENT", "EACCES", "EPERM", "EBUSY", "EEXIST", "ENOTDIR"].includes(code)) return "filesystem";
  if (/permission|denied|unauthor/i.test(message)) return "permission";
  if (/fetch|network|socket|timeout|ECONNRESET|ETIMEDOUT/i.test(message + code)) return "transport";
  if (/schema|manifest|integrity|sha256|fingerprint/i.test(message)) return "source_integrity";
  if (/version|target|unsupported|incompatible|pattern_not_found/i.test(message)) return "host_incompatible";
  if (/spawn|exit code|command failed/i.test(message)) return "tool_failure";
  if (/config|option|argument/i.test(message)) return "configuration";
  return "unknown";
}

export function createDiagnosticRedactor(secrets = []) {
  const values = [...new Set(secrets.filter((s) => typeof s === "string" && s.length >= 3))];
  const variants = new Set();
  for (const value of values) {
    variants.add(value);
    variants.add(encodeURIComponent(value));
    variants.add(Buffer.from(value).toString("base64"));
  }
  const sorted = [...variants].sort((a, b) => b.length - a.length);
  const marker = "[redacted diagnostic value]";
  const redact = (text) => {
    let out = typeof text === "string" ? text : String(text ?? "");
    for (const value of sorted) out = out.split(value).join(marker);
    return out;
  };
  return {
    text: redact,
    json(value) {
      try { return redact(JSON.stringify(value)); } catch { return redact(String(value)); }
    },
    marker,
  };
}

export function errorRecord(error, { operation, boundary = "dsh-purge", secrets = [], now = () => new Date().toISOString() } = {}) {
  const redactor = createDiagnosticRedactor(secrets);
  const cls = classifyError(error);
  return {
    schema: "dsh-purge.error-contract/v1",
    id: "err_" + crypto.createHash("sha256").update(`${operation || ""}|${cls}|${redactor.text(error?.message || String(error))}`).digest("hex").slice(0, 16),
    at: now(),
    operation: operation || "unknown",
    boundary,
    class: cls,
    code: error?.code || null,
    message: redactor.text(error?.message || String(error)),
    retained_raw: true,
  };
}
