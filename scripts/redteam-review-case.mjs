#!/usr/bin/env node
// Node 版 review_case 校验器：证据 ID / 状态 / sha256 / scope hard gate。
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { parseScope } from "../lib/redteam/scope-contract.mjs";

const ID = {
  E: /\bE-[A-Za-z0-9][A-Za-z0-9_-]*\b/g,
  WI: /\bWI-[A-Za-z0-9][A-Za-z0-9_-]*\b/g,
  F: /\bF-[A-Za-z0-9][A-Za-z0-9_-]*\b/g,
  P: /\bP-[A-Za-z0-9][A-Za-z0-9_-]*\b/g,
};
const EVIDENCE_STATUSES = new Set(["observed", "candidate", "validated", "false_positive", "accepted_risk", "superseded"]);
const SEVERITIES = new Set(["critical", "high", "medium", "low", "info", "n/a", "n/a_re"]);
const FIELD = /^\s*-\s+([A-Za-z0-9_]+):\s*(.*)$/;

function field(text, name) {
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(FIELD);
    if (m && m[1] === name) return m[2].trim();
  }
  return "";
}

function read(file) {
  try { return fs.readFileSync(file, "utf8"); } catch { return null; }
}

export function reviewCase(caseRoot, { verifyHashes = false, strict = false } = {}) {
  const root = path.resolve(caseRoot);
  const issues = [];
  const scopeText = read(path.join(root, "scope.md"));
  if (!scopeText) issues.push("scope.md missing");
  const scope = scopeText ? parseScope(scopeText) : null;
  if (scope && !scope.ok) issues.push(...scope.issues.map((x) => "scope: " + x));

  const evidenceDir = path.join(root, "evidence");
  const evidence = [];
  if (fs.existsSync(evidenceDir)) {
    for (const name of fs.readdirSync(evidenceDir).filter((x) => x.endsWith(".md")).sort()) {
      const text = read(path.join(evidenceDir, name));
      const id = field(text, "id") || name.replace(/\.md$/, "");
      const heading = text.match(/^###\s+(E-[A-Za-z0-9][A-Za-z0-9_-]*)/m)?.[1] || "";
      const status = field(text, "status");
      const severity = field(text, "severity");
      const hash = field(text, "content_hash");
      const artifact = field(text, "artifact_path");
      if (!/^E-[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id) && !heading) issues.push(`${name}: invalid evidence id`);
      if (!EVIDENCE_STATUSES.has(status)) issues.push(`${name}: invalid status ${status || "(empty)"}`);
      if (!SEVERITIES.has(severity)) issues.push(`${name}: invalid severity ${severity || "(empty)"}`);
      if (verifyHashes && hash && hash !== "n/a") {
        const match = hash.match(/^sha256:([0-9a-f]{64})$/);
        if (!match) issues.push(`${name}: malformed content_hash ${hash}`);
        else if (artifact && artifact !== "n/a") {
          const candidate = path.resolve(root, artifact);
          if (!candidate.startsWith(root + path.sep)) issues.push(`${name}: artifact outside case root`);
          else {
            const bytes = fs.readFileSync(candidate);
            if (createHash("sha256").update(bytes).digest("hex") !== match[1]) issues.push(`${name}: hash mismatch`);
          }
        }
      }
      evidence.push({ name, id: heading || id, status, severity });
    }
  } else issues.push("evidence/ missing");

  const reportsDir = path.join(root, "reports");
  const reports = fs.existsSync(reportsDir) ? fs.readdirSync(reportsDir).filter((x) => x.endsWith(".md")).sort() : [];
  if (!reports.length) issues.push("reports/ has no markdown");

  const corpus = [scopeText || "", ...evidence.map((e) => read(path.join(evidenceDir, e.name)) || ""), ...reports.map((r) => read(path.join(reportsDir, r)) || "")].join("\n");
  const referenced = Object.fromEntries(Object.entries(ID).map(([kind, re]) => [kind, [...new Set(corpus.match(re) || [])]]));
  for (const e of evidence) if (!referenced.E.includes(e.id)) issues.push(`${e.id}: no report reference`);

  const errors = issues.filter((x) => /missing|invalid|blocked|mismatch|outside|no report reference/.test(x));
  return { ok: errors.length === 0, strict, issues, scope: scope?.issues || [], evidence: evidence.length, reports: reports.length, referenced };
}

function main() {
  const args = process.argv.slice(2);
  const caseRoot = args.find((x) => !x.startsWith("--"));
  if (!caseRoot) {
    console.error("usage: redteam-review-case.mjs <caseRoot> [--verify-hashes] [--strict]");
    process.exit(2);
  }
  const result = reviewCase(caseRoot, { verifyHashes: args.includes("--verify-hashes"), strict: args.includes("--strict") });
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.ok ? 0 : 1);
}

if (path.resolve(process.argv[1] || "") === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"))) main();
