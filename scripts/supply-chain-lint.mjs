#!/usr/bin/env node
// 供应链 lint：外来资产进入主仓前检查许可证/署名/第三方声明边界。
import fs from "node:fs";
import path from "node:path";

const manifestPath = process.argv[2] || "docs/derived-assets.json";
if (!fs.existsSync(manifestPath)) {
  console.error("supply-chain lint: manifest missing: " + manifestPath);
  process.exit(2);
}
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
const crypto = await import("node:crypto");
const issues = [];
// 对 NonCommercial 来源的硬约束：只能"方法/结构"吸收且必须署名（主仓为 Apache-2.0，NC 产物不得整段并入）。
const NONCOMMERCIAL = /NonCommercial|NC-SA|BY-NC/i;
const METHOD_OR_STRUCTURE_ONLY = /method[- ]only|structure[- ]only|method\/structure|structure\/pattern|no verbatim/i;
// 署名里的 CJK 必须是版权持有者姓名；「灏忔潹」这类 UTF-8→GBK 误转会把版权声明写坏，
// 而 MIT 要求「所有副本保留版权与许可声明」⇒ 署名乱码等于声明失效。
// 判据按码点白名单：只认已确认的持有者姓名，出现其它汉字即判为需人工核对。
const CJK = /[\u3400-\u9fff\uf900-\ufaff]/g;
const KNOWN_HOLDER = new Set(["\u5c0f\u674e", "\u5c0f\u6768"]); // 小李 / 小杨
// 典型 UTF-8→GBK 误转码点（灏忔潹 / 鎴戠殑 之类），逐字列出避免误伤正常署名。
const MOJIBAKE_CP = ["\u704f", "\u5fd4", "\u6f79", "\u9476", "\u6d5c", "\u93c8", "\u9358", "\u6d5e"];
function attributionLooksMojibake(text) {
  const s = String(text || "");
  // 自研资产没有外部版权持有者，署名里出现中文是正常的（如「主仓自研」）。
  if (/self-authored|自研|本仓库/i.test(s)) return false;
  const cjk = s.match(CJK) || [];
  // 署名里出现 CJK 却不含任何已知持有者姓名 ⇒ 极可能是乱码残留，判人工核对。
  if (cjk.length === 0) return false;
  const joined = cjk.join("");
  return ![...KNOWN_HOLDER].some((holder) => joined.includes(holder));
}
for (const item of manifest.assets || []) {
  const id = item.path || "(unknown)";
  for (const key of ["path", "source", "license", "sha256", "usage", "attribution"]) {
    if (!item[key]) issues.push(`${id}: missing ${key}`);
  }
  if (NONCOMMERCIAL.test(item.license || "")) {
    if (!METHOD_OR_STRUCTURE_ONLY.test(item.usage || "")) {
      issues.push(`${id}: ${item.license} requires method-only/structure-only usage`);
    }
    if (!item.attribution) issues.push(`${id}: ${item.license} requires attribution`);
  }
  // 署名必须可读：既不能是空，也不能含替换字符 U+FFFD 或典型误转残留。
  const attribution = String(item.attribution || "");
  if (attribution.includes("\ufffd")) {
    issues.push(`${id}: attribution contains U+FFFD (replacement char) — 署名编码已损坏`);
  }
  if (/\u704f|\u5fd4|\u6f79|\u9476|\u6d5c|\u93c8/.test(attribution)) {
    issues.push(`${id}: attribution contains mojibake codepoints — 版权声明已损坏，必须还原为原始姓名`);
  }
  if (attributionLooksMojibake(attribution)) {
    issues.push(`${id}: attribution looks mojibake — 需人工核对版权持有者姓名`);
  }
  // 许可原文必须随包在位（docs 随包发布），否则「所有副本保留许可声明」不成立。
  if (item.licenseFile) {
    if (!fs.existsSync(item.licenseFile)) {
      issues.push(`${id}: licenseFile missing on disk: ${item.licenseFile}`);
    }
  } else {
    issues.push(`${id}: missing licenseFile (指向随包许可原文)`);
  }
  if (item.path && fs.existsSync(item.path)) {
    const actual = crypto.createHash("sha256").update(fs.readFileSync(item.path)).digest("hex");
    if (item.sha256 && item.sha256 !== actual) issues.push(`${item.path}: sha256 mismatch`);
  }
}
if (issues.length) {
  for (const issue of issues) console.error("supply-chain lint: " + issue);
  process.exit(1);
}
console.log(`supply-chain lint: OK (${(manifest.assets || []).length} assets)`);
