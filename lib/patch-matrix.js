/**
 * 补丁命中矩阵：patch_id × dsh_target × pattern_key × status。
 *
 * 来源：本轮原创的可观测性模块。目标清单 rc.3–rc.5 沿用社区上游
 * kingcharleslzy-ai / dsh-purge 与 CallMeGuLab / dsh-purge-safe 的覆盖口径
 * （见 docs/patch-file-targets.md、docs/patch-fingerprints-cmg-diff.md），
 * 矩阵数据结构与 774 行基线快照为本仓自建，无外部项目直接搬用。
 *
 * 目的（P0 第 2 步）：
 *   - 把「哪条补丁的第几个 pattern 在哪个 DSH 目标上是命中/覆盖/跳过」变成可查询数据；
 *   - 让 CI 门禁（P0 第 5 步）能用「矩阵 0 差异」判断补丁表或覆盖文件是否被悄悄改动。
 *
 * 状态优先级（高 → 低）：
 *   overridden  patch-overrides.json 给该 (patchId, index) 配了 pattern
 *   hit/miss/...  patch-matrix.json 的 hits 表记录了该目标的实测结果
 *   na           补丁显式声明 retired / disabled
 *   declared     仅按补丁表声明，尚无该目标的实测数据
 *
 * 两个配置文件都在 $DSH_HOME/dsh-purge/ 下，按 mtime 重读：
 *   patch-overrides.json  由 lib/patch-overrides.js 读（第 1 步）
 *   patch-matrix.json     { targets?: string[], hits?: {[target]: {[id]: {[index]: status}}} }
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { ALL_PATCHES } from "./patches/index.js";
import { readOverrides, clearOverrideCache } from "./patch-overrides.js";

export const MATRIX_CONFIG_FILE = "patch-matrix.json";

/** 基线 engines.dsh = >=0.2.2-rc.3 <0.3.0-0；社区上游覆盖 rc.3–rc.5。 */
export const DEFAULT_TARGETS = ["0.2.2-rc.3", "0.2.2-rc.4", "0.2.2-rc.5"];

export const STATUS = {
  OVERRIDDEN: "overridden",
  HIT: "hit",
  MISS: "miss",
  SKIPPED: "skipped",
  NA: "na",
  DECLARED: "declared",
};

const KNOWN_HIT_STATUSES = new Set([STATUS.HIT, STATUS.MISS, STATUS.SKIPPED, STATUS.NA]);
const MAX_CONFIG_BYTES = 131072;
const NUMERIC_KEY = /^\d+$/;

let configCache = { file: "", mtimeMs: -1, size: -1, value: null };

/** 测试用：同时丢掉矩阵配置与覆盖文件缓存。 */
export function clearMatrixCache() {
  configCache = { file: "", mtimeMs: -1, size: -1, value: null };
  clearOverrideCache();
}

export function matrixConfigPath(home) {
  if (!home) return "";
  return join(String(home), "dsh-purge", MATRIX_CONFIG_FILE);
}

/**
 * 读可选的矩阵配置：{ targets, hits }。文件不存在返回空对象。
 * 坏 JSON / 超大文件静默回退空对象，不阻断 apply / doctor。
 */
export function readMatrixConfig(home) {
  const empty = { targets: [], hits: {} };
  if (!home) return empty;
  const file = matrixConfigPath(home);
  try {
    if (!existsSync(file)) return empty;
    const st = statSync(file);
    if (
      configCache.file === file &&
      configCache.mtimeMs === st.mtimeMs &&
      configCache.size === st.size
    ) return configCache.value;
    if (st.size > MAX_CONFIG_BYTES) return empty;

    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return empty;

    const targets = Array.isArray(parsed.targets)
      ? parsed.targets.filter((t) => typeof t === "string" && t.length > 0)
      : [];
    const hits = {};
    if (parsed.hits && typeof parsed.hits === "object" && !Array.isArray(parsed.hits)) {
      for (const target of Object.keys(parsed.hits)) {
        const byId = parsed.hits[target];
        if (!byId || typeof byId !== "object" || Array.isArray(byId)) continue;
        const idMap = {};
        for (const id of Object.keys(byId)) {
          if (!NUMERIC_KEY.test(id)) continue;
          const byIndex = byId[id];
          if (!byIndex || typeof byIndex !== "object" || Array.isArray(byIndex)) continue;
          const idxMap = {};
          for (const idx of Object.keys(byIndex)) {
            if (!NUMERIC_KEY.test(idx)) continue;
            const status = byIndex[idx];
            if (KNOWN_HIT_STATUSES.has(status)) idxMap[idx] = status;
          }
          if (Object.keys(idxMap).length) idMap[id] = idxMap;
        }
        if (Object.keys(idMap).length) hits[target] = idMap;
      }
    }

    const value = { targets, hits };
    configCache = { file, mtimeMs: st.mtimeMs, size: st.size, value };
    return value;
  } catch {
    return empty;
  }
}

/** 展开一条补丁的 pattern 条目：{ index, pattern, kind }[]。 */
export function patternEntriesOf(patch) {
  const arrayForm = !Array.isArray(patch?.replacements) && Array.isArray(patch?.patterns);
  const list = Array.isArray(patch?.replacements)
    ? patch.replacements.map((r) => r?.pattern)
    : arrayForm ? patch.patterns : [];
  return list.map((pattern, i) => ({
    index: String(i),
    pattern,
    kind: pattern instanceof RegExp ? "regex" : arrayForm ? "array" : "string",
  }));
}

function patternText(pattern) {
  if (pattern instanceof RegExp) return `${pattern.source}/${pattern.flags}`;
  return String(pattern ?? "");
}

const sha12 = (s) => createHash("sha256").update(s, "utf8").digest("hex").slice(0, 12);

/** 行主键：同一 (补丁, pattern 序号, 目标) 唯一。 */
export function matrixKey(row) {
  return `${row.patch_id}/${row.pattern_key}@${row.dsh_target}`;
}

function baseStatus(patch) {
  if (patch?.retired === true || patch?.disabled === true) return STATUS.NA;
  return STATUS.DECLARED;
}

/**
 * 构建命中矩阵。
 * @param {{home?: string, targets?: string[], patches?: Array}} opts
 * @returns {Array<{patch_id:number, patch_name:string, pattern_key:string, pattern_kind:string,
 *                  pattern_sha256_12:string, overridden:boolean, dsh_target:string, status:string}>}
 */
export function buildPatchMatrix({ home = "", targets, patches = ALL_PATCHES } = {}) {
  const config = readMatrixConfig(home);
  const finalTargets = Array.isArray(targets) && targets.length
    ? targets
    : (config.targets.length ? config.targets : DEFAULT_TARGETS);
  const overrides = readOverrides(home) ?? {};
  const rows = [];

  for (const patch of patches) {
    const id = String(patch.id);
    const entries = patternEntriesOf(patch);
    for (const entry of entries) {
      const overridePattern = overrides[id]?.[entry.index]?.pattern;
      const overridden = typeof overridePattern === "string";
      const effective = overridden ? overridePattern : entry.pattern;
      const text = patternText(effective);
      for (const target of finalTargets) {
        let status = baseStatus(patch);
        const measured = config.hits?.[target]?.[id]?.[entry.index];
        if (KNOWN_HIT_STATUSES.has(measured)) status = measured;
        if (overridden) status = STATUS.OVERRIDDEN;
        rows.push({
          patch_id: patch.id,
          patch_name: patch.name,
          pattern_key: entry.index,
          pattern_kind: entry.kind,
          pattern_sha256_12: sha12(text),
          overridden,
          dsh_target: target,
          status,
        });
      }
    }
  }
  return rows;
}

/**
 * 两份矩阵的语义差分：只看 status 与 pattern_sha256_12 的变化。
 * 用于 CI「0 差异」门禁——覆盖文件改了 pattern、补丁表改了锚点都会在这儿露出。
 */
export function matrixDiff(before, after) {
  const left = new Map((before ?? []).map((r) => [matrixKey(r), r]));
  const right = new Map((after ?? []).map((r) => [matrixKey(r), r]));
  const added = [];
  const removed = [];
  const changed = [];
  for (const [key, row] of right) {
    if (!left.has(key)) { added.push(row); continue; }
    const prev = left.get(key);
    if (prev.status !== row.status || prev.pattern_sha256_12 !== row.pattern_sha256_12) {
      changed.push({ key, before: prev, after: row });
    }
  }
  for (const [key, row] of left) {
    if (!right.has(key)) removed.push(row);
  }
  return { added, removed, changed, clean: !added.length && !removed.length && !changed.length };
}

/** 按目标/状态聚合，给 doctor / 状态页一个紧凑视图。 */
export function summarizeMatrix(rows) {
  const byTarget = {};
  const byStatus = {};
  for (const row of rows) {
    byTarget[row.dsh_target] = (byTarget[row.dsh_target] ?? 0) + 1;
    byStatus[row.status] = (byStatus[row.status] ?? 0) + 1;
  }
  return { total: rows.length, byTarget, byStatus };
}
