// 诊断用的纯函数：不碰宿主、不产生副作用，doctor 与测试共用。
//
// ★ 来源：referencedFileKeys / coverageAbsentKeys / dedupeSkillEntries 三项为本轮原创的
// 体检精化（L2 覆盖率分母剔除 0 引用 key、applied/na 豁免；L4 按技能名去重）。
// 判据只用本仓补丁表与技能目录事实，无外部项目来源。
import fs from "node:fs";
import path from "node:path";

/**
 * `targetFiles` 登记过的全部 file key（未过滤）。
 *
 * 运行时 `targetFiles()` 会经 `filterTargetFiles()` 把落空/超区的键删掉，所以
 * 「补丁引用的 key 在运行时结果里没有」既可能是布局没这个文件，也可能是 key 写错了。
 * 判断后者要拿源码里的静态 key 集：
 *   - `targetFiles` 里的 `"key": value` 字面量；
 *   - `nestedTargetFiles` 的四个键（在 targetFiles 里是 `...nestedTargetFiles(aiBase)` 展开的，扫不到字面量）。
 */
export function staticTargetKeys(coreSrc) {
  const keys = new Set();
  const collect = (fnName, stopMarker, maxLen = 8000) => {
    const start = coreSrc.indexOf(`function ${fnName}(`);
    if (start < 0) return;
    const end = stopMarker ? coreSrc.indexOf(stopMarker, start) : -1;
    const body = coreSrc.slice(start, end > start ? end : start + maxLen);
    for (const m of body.matchAll(/^    "([A-Za-z0-9_-]+)":/gm)) keys.add(m[1]);
  };
  collect("targetFiles", "return filterTargetFiles");
  collect("nestedTargetFiles", "\n}\n", 2000);
  return [...keys];
}

/** 读仓库里的 core.js 并返回静态 key 集。 */
export function staticTargetKeysFromRepo(root) {
  return staticTargetKeys(fs.readFileSync(path.join(root, "lib", "core.js"), "utf8"));
}

/** 补丁引用了但没有登记的 file key，形如 ["#101:tool-executor-ptc"]。 */
export function deadFileKeys(patches, knownKeys) {
  const known = new Set(knownKeys);
  const out = [];
  for (const p of patches) {
    for (const key of [].concat(p.file ?? [])) if (!known.has(key)) out.push(`#${p.id}:${key}`);
  }
  return out;
}

/**
 * 补丁实际引用过的 file key（去重、稳定排序）。
 *
 * 静态登记集里有些 key（agent-instructions-bootstrap / compaction-instant-client）
 * 没有任何补丁引用：它们随社区上游登记进来，当前布局缺了也不影响补丁落地。
 * 覆盖率只应以「真有补丁要用」的 key 为分母，否则会把登记口径差误报成布局缺口。
 */
export function referencedFileKeys(patches) {
  const keys = new Set();
  for (const p of patches) {
    for (const key of [].concat(p.file ?? [])) if (key) keys.add(key);
  }
  return [...keys].sort();
}

/**
 * 覆盖率里真正算缺口的 key。
 *
 * 一个 referenced key 在当前布局解析不到时，只有「所有引用它的补丁都已 applied 或 na」
 * 才算豁免：这类补丁在主路径已生效、或可选组件本就没装，nested/变体路径缺失是正确布局。
 * 只要有一个引用它的补丁还需要工作（pending/missing_file/drifted/...），就是真实缺口。
 */
export function coverageAbsentKeys(patches, status, referenced, resolvedKeys) {
  const resolved = new Set(resolvedKeys);
  const absent = referenced.filter((k) => !resolved.has(k));
  const exempt = [];
  const missing = [];
  for (const key of absent) {
    const refs = patches.filter((p) => [].concat(p.file ?? []).includes(key));
    const needsWork = refs.some((p) => !["applied", "na"].includes(status?.[p.id]));
    (needsWork ? missing : exempt).push(key);
  }
  return { exempt, missing };
}

/**
 * 技能投放目录按技能名去重：同一技能常同时有目录形态 <id>/SKILL.md 与扁平 <id>.md，
 * 宿主按技能根顺序只加载一份（目录优先）。逐条 checkSkill 会把同一缺口计两次。
 *
 * @param entries - [{ name, file, isDir }]
 * @returns { unique: [{name,file,isDir}], duplicates: number }
 */
export function dedupeSkillEntries(entries) {
  const byName = new Map();
  let duplicates = 0;
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || !entry.name) continue;
    const prev = byName.get(entry.name);
    if (prev) {
      duplicates += 1;
      // 目录形态优先：宿主按根顺序先加载、真正生效的那份。
      if (prev.isDir || !entry.isDir) continue;
    }
    byName.set(entry.name, entry);
  }
  return { unique: [...byName.values()], duplicates };
}
