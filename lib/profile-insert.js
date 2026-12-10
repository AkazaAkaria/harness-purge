// SPDX-License-Identifier: Apache-2.0
// lib/profile-insert.js
// 用户 profile 层的 cordis.patch.yml / package.json 受控写入。
//
// 背景：scripts/ensure-profile-bundle.mjs 从 1.1.71 起就 import 本模块，
// 但本模块从未随包发布（孤儿引用）——装上后一跑就 MODULE_NOT_FOUND。
// 它要在 pnpm add / dsh plugin add 之后补两笔宿主不会自己写的东西：
//   dsh.profile.bundles 与用户层 cordis.patch.yml 的本体 insert。
//
// 方法借鉴富江 mountProfilePatch / unmountProfilePatch 的「标记块 + 先删后写 +
// 卸载对称还原」思路，实现独立重写，不复制任何第三方代码文本（富江那套是
// CC-BY-NC-SA-4.0，与本仓 Apache-2.0 不兼容）。
//
// 三条铁律：
//   1. 只写标记块内的内容；块外的宿主/用户配置一个字节都不碰（#191）。
//   2. 幂等：内容一致就不写；卸载只删标记块，不删用户自己的同 id 条目。
//   3. 无法识别的 YAML / JSON 一律 fail-closed（ok:false），宁可不动也别写坏。

import fs from "node:fs";
import path from "node:path";

export const PURGE_NAME = "dsh-purge";

const MARK_BEGIN = "# >>> dsh-purge managed block (ensure-profile-bundle.mjs) - do not edit inside";
const MARK_END = "# <<< dsh-purge managed block";

const MANAGED_BODY_LINES = [
  "- id: dsh-purge",
  "  name: 'dsh-purge'",
  "  inject: [systemPrompt, tools]",
];

/* 不导出：块内容的规范化比较只认「去空白后的行序列」。 */
function sameBody(actual, expected) {
  const a = actual.map((line) => line.trim()).filter(Boolean);
  const e = expected.map((line) => line.trim());
  return a.length === e.length && a.every((line, i) => line === e[i]);
}

function splitLines(text) {
  return text.split(/\r?\n/);
}

/* 与 splitLines 互逆：split("a\nb\n") = ["a","b",""]，
   join(["a","b",""]) = "a\nb\n" —— 不能再补一个 nl，否则尾随空行翻倍。 */
function joinLines(lines, nl) {
  return lines.join(nl);
}

function trimTrailingBlank(lines) {
  const out = lines.slice();
  while (out.length && out[out.length - 1].trim() === "") out.pop();
  return out;
}

function newlineOf(text) {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

function findManagedBlock(lines) {
  const start = lines.findIndex((line) => line.trim() === MARK_BEGIN);
  if (start < 0) return null;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i].trim() === MARK_END) return { start, end: i };
  }
  return { start, end: -1 }; // 只有开头标记：删到文件尾
}

/* 删除标记块，连同它的前导空行一起删，避免反复「删-写」累积空行。
   块外的宿主 / 用户内容原样保留，不做空行归一化。 */
function dropManagedBlock(lines) {
  const block = findManagedBlock(lines);
  if (!block) return { lines, removed: false };
  const end = block.end < 0 ? lines.length - 1 : block.end;
  let from = block.start;
  if (from > 0 && lines[from - 1].trim() === "") from -= 1;
  const next = lines.slice(0, from).concat(lines.slice(end + 1));
  return { lines: next, removed: true };
}

/* 市场 / 用户自己写的裸 insert（不在标记块里）：承认它，但绝不改写。 */
function hasTopLevelPurgeEntry(lines) {
  return lines.some((line) => /^- id:\s*dsh-purge\s*$/.test(line));
}

/* 只做最低限度的形态判定：空、[]、或以 '-' / '#' 开头的 YAML 序列。
   宁可放过奇怪但可能是合法 YAML 的内容，也不要误判后写坏宿主配置。 */
function looksLikePatchYaml(text) {
  const trimmed = text.trim();
  if (!trimmed || trimmed === "[]") return true;
  return /^(?:- |#)/.test(trimmed);
}

function readText(fp) {
  try {
    return fs.readFileSync(fp, "utf8");
  } catch {
    return null;
  }
}

function readJson(fp) {
  try {
    const parsed = JSON.parse(fs.readFileSync(fp, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeJson(fp, pkg) {
  fs.writeFileSync(fp, JSON.stringify(pkg, null, 2) + "\n", "utf8");
}

/* ── 用户层 cordis.patch.yml 的本体 insert ────────────────────────── */

export function ensureProfileBodyInsert(profileDir) {
  const fp = path.join(profileDir, "cordis.patch.yml");
  const existed = fs.existsSync(fp);
  const text = existed ? readText(fp) : "";
  if (text === null) return { ok: false, wrote: false, path: fp, reason: "read-failed" };
  if (!looksLikePatchYaml(text)) return { ok: false, wrote: false, path: fp, reason: "unrecognized" };

  const lines = splitLines(text);
  const block = findManagedBlock(lines);
  if (block) {
    const body = block.end < 0 ? lines.slice(block.start + 1) : lines.slice(block.start + 1, block.end);
    if (sameBody(body, MANAGED_BODY_LINES)) {
      return { ok: true, wrote: false, path: fp, reason: "already" };
    }
  } else if (hasTopLevelPurgeEntry(lines)) {
    return { ok: true, wrote: false, path: fp, reason: "existing-unmanaged" };
  }

  const { lines: base } = dropManagedBlock(lines);
  const stem = trimTrailingBlank(base);
  const next = (stem.length ? stem.concat("") : [])
    .concat(MARK_BEGIN, ...MANAGED_BODY_LINES, MARK_END, "");
  fs.writeFileSync(fp, joinLines(next, newlineOf(text)), "utf8");
  return { ok: true, wrote: true, path: fp, reason: block ? "replaced" : existed ? "appended" : "created" };
}

export function removeProfileBodyInsert(profileDir) {
  const fp = path.join(profileDir, "cordis.patch.yml");
  if (!fs.existsSync(fp)) return { ok: true, wrote: false, path: fp, reason: "absent" };
  const text = readText(fp);
  if (text === null) return { ok: false, wrote: false, path: fp, reason: "read-failed" };
  if (!looksLikePatchYaml(text)) return { ok: false, wrote: false, path: fp, reason: "unrecognized" };

  const { lines, removed } = dropManagedBlock(splitLines(text));
  if (!removed) return { ok: true, wrote: false, path: fp, reason: "no-managed-block" };
  fs.writeFileSync(fp, joinLines(lines, newlineOf(text)), "utf8");
  return { ok: true, wrote: true, path: fp, reason: "removed" };
}

export function profileHasPurgeBodyInsert(profileDir) {
  const fp = path.join(profileDir, "cordis.patch.yml");
  if (!fs.existsSync(fp)) return false;
  const text = readText(fp);
  if (text === null) return false;
  const lines = splitLines(text);
  return Boolean(findManagedBlock(lines)) || hasTopLevelPurgeEntry(lines);
}

/* ── profile package.json 的 bundles / pnpm allowBuild ────────────── */

export function ensureProfileBundles(profileDir) {
  const fp = path.join(profileDir, "package.json");
  const pkg = readJson(fp);
  if (!pkg) return { ok: false, wrote: false, path: fp, reason: "read-failed" };

  const bundles = pkg?.dsh?.profile?.bundles;
  if (bundles !== undefined && !Array.isArray(bundles)) {
    return { ok: false, wrote: false, path: fp, reason: "bundles-not-array" };
  }
  if (Array.isArray(bundles) && bundles.includes(PURGE_NAME)) {
    return { ok: true, wrote: false, path: fp, reason: "already" };
  }
  if (!pkg.dsh || typeof pkg.dsh !== "object" || Array.isArray(pkg.dsh)) pkg.dsh = {};
  if (!pkg.dsh.profile || typeof pkg.dsh.profile !== "object" || Array.isArray(pkg.dsh.profile)) {
    pkg.dsh.profile = {};
  }
  pkg.dsh.profile.bundles = (Array.isArray(bundles) ? bundles : []).concat(PURGE_NAME);
  writeJson(fp, pkg);
  return { ok: true, wrote: true, path: fp, reason: "appended" };
}

export function removeProfileBundles(profileDir) {
  const fp = path.join(profileDir, "package.json");
  const pkg = readJson(fp);
  if (!pkg) return { ok: false, wrote: false, path: fp, reason: "read-failed" };
  const bundles = pkg?.dsh?.profile?.bundles;
  if (!Array.isArray(bundles) || !bundles.includes(PURGE_NAME)) {
    return { ok: true, wrote: false, path: fp, reason: "absent" };
  }
  pkg.dsh.profile.bundles = bundles.filter((name) => name !== PURGE_NAME);
  writeJson(fp, pkg);
  return { ok: true, wrote: true, path: fp, reason: "removed" };
}

export function ensurePnpmAllowBuild(profileDir) {
  const fp = path.join(profileDir, "package.json");
  const pkg = readJson(fp);
  if (!pkg) return { ok: false, wrote: false, path: fp, reason: "read-failed" };

  // pnpm 10 也接受 pnpm-workspace.yaml 的 onlyBuiltDependencies；这里选
  // package.json 的 pnpm.onlyBuiltDependencies，因为 profile 是单包、无 workspace。
  const current = pkg?.pnpm?.onlyBuiltDependencies;
  if (current !== undefined && !Array.isArray(current)) {
    return { ok: false, wrote: false, path: fp, reason: "not-array" };
  }
  if (Array.isArray(current) && current.includes(PURGE_NAME)) {
    return { ok: true, wrote: false, path: fp, reason: "already" };
  }
  if (!pkg.pnpm || typeof pkg.pnpm !== "object" || Array.isArray(pkg.pnpm)) pkg.pnpm = {};
  pkg.pnpm.onlyBuiltDependencies = (Array.isArray(current) ? current : []).concat(PURGE_NAME);
  writeJson(fp, pkg);
  return { ok: true, wrote: true, path: fp, reason: "appended" };
}

export function removePnpmAllowBuild(profileDir) {
  const fp = path.join(profileDir, "package.json");
  const pkg = readJson(fp);
  if (!pkg) return { ok: false, wrote: false, path: fp, reason: "read-failed" };
  const current = pkg?.pnpm?.onlyBuiltDependencies;
  if (!Array.isArray(current) || !current.includes(PURGE_NAME)) {
    return { ok: true, wrote: false, path: fp, reason: "absent" };
  }
  pkg.pnpm.onlyBuiltDependencies = current.filter((name) => name !== PURGE_NAME);
  writeJson(fp, pkg);
  return { ok: true, wrote: true, path: fp, reason: "removed" };
}
