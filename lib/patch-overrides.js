/**
 * 补丁 pattern 级覆盖文件。
 *
 * 来源：本轮原创。借鉴 lib/anchor.js 的 anchor-overrides.json「按 mtime 重读 + 数字键过滤」
 * 的成熟范式，但覆盖对象不同（这里是补丁 replacement pattern，不是提示词锚点），
 * 无外部项目直接来源。
 *
 * 与 lib/anchor.js 的提示词锚点覆盖（anchor-overrides.json）分开：
 * 这里覆盖的是补丁 replacements[i].pattern 的匹配串，用于 DSH 升级后
 * 构建产物换行/转义变化时的最小修复，不动 replace 正文。
 *
 * 文件：$DSH_HOME/dsh-purge/patch-overrides.json
 * schema：{ "<patchId>": { "<index>": { "pattern": "..." } } }
 * 只认数字字符串 id/index 与字符串 pattern；按 mtime 重读，不用重启。
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export const PATCH_OVERRIDES_FILE = "patch-overrides.json";
const MAX_FILE_BYTES = 131072;
const NUMERIC_KEY = /^\d+$/;

// 覆盖文件缓存：apply / doctor 每轮都会调，按 mtime + size 复用解析结果。
let overrideCache = { file: "", mtimeMs: -1, size: -1, value: null };

/** 测试与热重载用：丢掉缓存，下次读盘。 */
export function clearOverrideCache() {
  overrideCache = { file: "", mtimeMs: -1, size: -1, value: null };
}

/** 覆盖文件绝对路径；home 为空时返回空串。 */
export function overridesFilePath(home) {
  if (!home) return "";
  return join(String(home), "dsh-purge", PATCH_OVERRIDES_FILE);
}

/**
 * 读操作者的补丁 pattern 覆盖。
 * 文件过大、JSON 损坏或结构不对都当没写，回退补丁表内置 pattern。
 * @returns {Record<string, Record<string, {pattern: string}>>|null}
 */
export function readOverrides(home) {
  if (!home) return null;
  const file = overridesFilePath(home);
  try {
    if (!existsSync(file)) return null;
    const st = statSync(file);
    if (
      overrideCache.file === file &&
      overrideCache.mtimeMs === st.mtimeMs &&
      overrideCache.size === st.size
    ) return overrideCache.value;
    if (st.size > MAX_FILE_BYTES) return null;

    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;

    const value = {};
    for (const patchId of Object.keys(parsed)) {
      // 数字键过滤同时挡掉 __proto__ / constructor 之类的原型污染入口。
      if (!NUMERIC_KEY.test(patchId)) continue;
      const group = parsed[patchId];
      if (!group || typeof group !== "object" || Array.isArray(group)) continue;
      const entries = {};
      for (const index of Object.keys(group)) {
        if (!NUMERIC_KEY.test(index)) continue;
        const item = group[index];
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        if (typeof item.pattern !== "string") continue;
        entries[index] = { pattern: item.pattern };
      }
      if (Object.keys(entries).length) value[patchId] = entries;
    }

    overrideCache = { file, mtimeMs: st.mtimeMs, size: st.size, value };
    return value;
  } catch {
    return null;
  }
}

/** 单条覆盖读取：命中返回 pattern 字符串，未命中返回空串。 */
export function getPatternOverride(home, patchId, index) {
  const group = readOverrides(home)?.[String(patchId)];
  const entry = group?.[String(index)];
  return typeof entry?.pattern === "string" ? entry.pattern : "";
}
