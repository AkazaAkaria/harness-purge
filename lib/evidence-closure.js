// 证据 stale 检测 + 依赖闭包：让报告里每条证据都能复核"是否还指向同一份产物"。
//
// 吸收自 Minglink evidence_registry.js / evidence_dependencies.js 的方法纪律，
// 去掉 IG5 专属的 artifacts / vm adapters / fixed_property 读取器，改成注入式
// reader —— dsh-purge 的证据来自 redteam evidence-ledger，读取方式由调用方给。
//
// 三条硬纪律：
//   1) 完整性以 sha256 为准，读到 bytes 与链接记录不符 → unverified / ARTIFACT_CHANGED。
//   2) 上下文漂移（attachment/revision/contract 变更）单独标 stale，不混进"验证失败"。
//   3) 读预算用尽标 not-read-budget —— "没读"不等于"有效"，empty 不等于"没有依赖"。
//
// 来源：F:\Source\Open-Skills\Minglink-dsh-infinite-gen-5\source\evidence_registry.js
//       F:\Source\Open-Skills\Minglink-dsh-infinite-gen-5\source\evidence_dependencies.js
import { createHash } from "node:crypto";

export const EVIDENCE_CLOSURE_SCHEMA = "dsh-purge.evidence-closure/v1";
export const DEFAULT_READ_BUDGET = 16;

function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * 逐条复核证据链接是否仍指向原始产物。
 * @param {Array} links [{id, kind, reportId, sha256, size?, context?, contractRevision?}]
 * @param {Object} options {reader(link)->Buffer|string, budget=16}
 * @returns {Array} 每条 {id,kind,reportId,sha256,integrity,stale,staleReasons[,failureCode][,size]}
 */
export function inspectEvidenceLinks(links, options = {}) {
  const budget = Number.isFinite(options.budget) && options.budget >= 0 ? options.budget : DEFAULT_READ_BUDGET;
  const read = typeof options.reader === "function" ? options.reader : () => { throw Object.assign(new Error("no reader"), { code: "NO_READER" }); };
  const cache = new Map();
  const out = [];
  for (const link of links || []) {
    const staleReasons = [];
    const ctx = options.context || {};
    if (link.kind === "function-dossier" && link.context && ctx.attachmentId && link.context.attachmentId !== ctx.attachmentId) {
      staleReasons.push("attachment-changed");
    }
    if (link.kind === "function-dossier" && link.context && ctx.dbRevision && link.context.dbRevision !== ctx.dbRevision) {
      staleReasons.push("database-revision-changed");
    }
    if (link.contractRevision != null && options.contractRevision != null && link.contractRevision !== options.contractRevision) {
      staleReasons.push("contract-changed");
    }
    const key = `${link.kind || ""}:${link.reportId || link.id}`;
    const base = { id: link.id, kind: link.kind, reportId: link.reportId, sha256: link.sha256 };
    if (!cache.has(key)) {
      if (cache.size >= budget) {
        out.push({ ...base, integrity: "not-read-budget", stale: staleReasons.length > 0, staleReasons });
        continue;
      }
      try {
        const bytes = read(link);
        const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(String(bytes));
        cache.set(key, { sha256: digest(buf), size: buf.length });
      } catch (err) {
        cache.set(key, { error: err });
      }
    }
    const cached = cache.get(key);
    if (cached.error) {
      out.push({ ...base, integrity: "unverified", failureCode: cached.error.code || "EVIDENCE_READ_FAILED", stale: staleReasons.length > 0, staleReasons });
      continue;
    }
    const staleSize = link.size != null && cached.size !== link.size;
    if (cached.sha256 !== link.sha256 || staleSize) {
      out.push({ ...base, integrity: "unverified", failureCode: "ARTIFACT_CHANGED", size: cached.size, stale: staleReasons.length > 0, staleReasons });
      continue;
    }
    out.push({ ...base, integrity: "verified", size: cached.size, stale: staleReasons.length > 0, staleReasons });
  }
  return out;
}

/**
 * 反向依赖：某条证据被本任务内的哪些假设/实验/验证/义务引用。
 * 只索引传入的 state，不宣称全局完备。
 */
export function evidenceClosure(state, evidenceId) {
  const s = state || {};
  const dependencies = [];
  for (const h of s.hypotheses || []) {
    const refs = [...(h.value?.supporting || []), ...(h.value?.opposing || [])];
    if (refs.includes(evidenceId)) dependencies.push({ kind: "hypothesis", id: h.id });
  }
  for (const e of s.experiments || []) {
    if ((e.value?.inputs || []).includes(evidenceId)) dependencies.push({ kind: "experiment", id: e.id });
  }
  for (const proof of s.verification?.checked || []) {
    if (proof.evidenceId === evidenceId) {
      dependencies.push({ kind: "verification", id: proof.reportId, obligationId: proof.obligationId });
    }
  }
  const pending = dependencies.filter((d) => d.obligationId).map((d) => d.obligationId);
  const seen = new Set(pending);
  while (pending.length) {
    const parent = pending.shift();
    for (const o of s.obligations || []) {
      if ((o.value?.dependencies || []).includes(parent) && !seen.has(o.id)) {
        seen.add(o.id);
        pending.push(o.id);
        dependencies.push({ kind: "obligation", id: o.id, dependency: parent });
      }
    }
  }
  const completeWithinTask = !(s.verificationRefs?.length) || s.verification?.complete === true;
  return {
    schema: EVIDENCE_CLOSURE_SCHEMA,
    taskId: s.taskId,
    researchRevision: s.researchRevision,
    evidenceId,
    dependencies,
    completeWithinTask,
    globalStatus: "partial",
    note: "仅索引本任务提交的 state；空结果不代表其它任务/报告中没有依赖。",
  };
}
