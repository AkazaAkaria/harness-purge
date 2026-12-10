// 安装身份解析与拓扑诊断：不再靠「node_modules/dsh-purge 这个目录存在」猜已装包。
//
// ★ 判据来源
//   上游 kingcharleslzy-ai-dsh-purge/lib/installed-package.js 的**方法层**（MIT）。
//   上游要解决的是「社区版与上游包同名，靠目录名分不出谁在生效」；
//   主仓的形态是同一个病的另一副药方：目录存在 ≠ 里面装的是本体，
//   于是同一套方法落到「按 profile + package.json + realpath 解析已装包，
//   身份不符就报出来，不猜、不替用户挑一个凑数」。
//
// ★ 三个位置要分清（混起来就会误判）
//   declared  —— profile 的 package.json **声明**的来源（link:/file:/registry/tarball）
//   installed —— profile 的 node_modules 下**实际**的那份（宿主真正加载的就是它）
//   两者可以是同一个 realpath（正常），也可以不同（声明与实装脱节）。
//   「不同」不是安装坏了，是需要人看一眼的状态 ⇒ 报 shadowed，不报 ambiguous。
//
// ★ 四条不可回退的判据
//   1. 只解析被选定的 profile，不回退到已加载代码或别的宿主。
//   2. 目录存在不等于身份成立：package.json 要能读、name 要对得上、version 要合法。
//   3. realpath 归一：同一份实体经不同路径指到同一处，只算一份。
//   4. 「本体」与「别人的包」分开说：装的是社区版不是装坏了，处置也不同。
//
// 本模块只读，不写盘、不改宿主、不碰网络。

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

/** 本仓插件包名。 */
export const PLUGIN_NAME = "dsh-purge";

/** 与本仓同源但不是本体的包名（社区版）。装它不等于装了本体，但也不算坏。 */
export const COMMUNITY_NAME = "dsh-purge-community";

const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/** 版本号是否合法（semver 形状，带不带预发布/构建元数据都收）。 */
export function isValidVersion(value) {
  return typeof value === "string" && VERSION_RE.test(value);
}

/**
 * 从依赖声明或 bundle 项里取出包目录名。
 *
 * "dsh-purge@1.1.81" → "dsh-purge"；"dsh-purge" → "dsh-purge"；其它 → ""。
 */
export function packageDirName(spec) {
  const text = String(spec ?? "").trim();
  if (!text) return "";
  const at = text.lastIndexOf("@");
  if (at > 0) return text.slice(0, at);
  return text;
}

/** bundle / plugins 列表里是否点名了本仓本体。 */
export function namesPlugin(list) {
  if (!Array.isArray(list)) return false;
  return list.some((item) => {
    if (typeof item === "string") return item === PLUGIN_NAME || item.startsWith(`${PLUGIN_NAME}@`);
    const id = item && (item.id || item.name || item.package);
    return id === PLUGIN_NAME;
  });
}

function readJson(file) {
  try {
    return { ok: true, value: JSON.parse(fs.readFileSync(file, "utf8")) };
  } catch (error) {
    return { ok: false, error };
  }
}

/** realpath；解析不了就退回绝对路径（不抛）。 */
function realPathOf(dir) {
  try {
    return fs.realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

function isLocalSpec(spec) {
  const text = String(spec ?? "").trim();
  return /^(link|file):/i.test(text) || text === "." || /^\.\.?(?:[/\\]|$)/.test(text);
}

/**
 * 路径里是否是「node_modules/dsh-purge」这一对相邻目录段。
 *
 * ★ 判据用**相邻两段**比较，不用子串包含。
 *   子串比较会把 `/node_modules/dsh-purge-community` 判成命中
 *   `/node_modules/dsh-purge`（前者以后者为前缀）⇒ 卸载时会把社区版的目录
 *   当成本体删掉。
 *
 * ★ 为什么要求前一段必须是 node_modules
 *   旧判据是 `path.includes("/node_modules/dsh-purge")`，只认「装在 node_modules 里的那份」。
 *   若只按「有没有 dsh-purge 这一段」判，本地源码 checkout（如
 *   `F:/Source/Open-Skills/dsh-purge`）也会命中 ⇒ 卸载会把用户的源码仓一起删掉。
 *   相邻两段的判据是旧判据的**真子集**：命中集合只减不增，
 *   减掉的全是前缀同名（社区版）与 scoped 包的误命中。
 *
 *   - `/x/node_modules/dsh-purge`            → 命中（装在 node_modules 里的本体）
 *   - `/x/node_modules/dsh-purge/lib`        → 命中
 *   - `/x/node_modules/dsh-purge-community`  → 不命中（社区版）
 *   - `/x/node_modules/@scope/dsh-purge`     → 不命中（scoped 包）
 *   - `/x/src/dsh-purge`                     → 不命中（源码 checkout，不是安装物）
 */
export function pathHasPluginSegment(p) {
  const normalized = String(p ?? "").replace(/\\/g, "/").toLowerCase();
  const segments = normalized.split("/");
  return segments.some(
    (seg, i) => seg === PLUGIN_NAME && i > 0 && segments[i - 1] === "node_modules",
  );
}

/**
 * 一个目录是不是「本体安装目录」（该删）。
 *
 * 命中本体目录名 **且** 读出来的 package.json 的 name 是本体（或读不出来）。
 * 读不出来时按命中路径名处理：半安装的目录仍要清掉，否则卸载永远清不干净。
 */
export function isOwnPluginDir(dir, { expectedName = PLUGIN_NAME } = {}) {
  const target = path.resolve(dir);
  if (!fs.existsSync(target)) return false;
  if (!pathHasPluginSegment(target)) return false;
  const manifest = readJson(path.join(target, "package.json"));
  if (!manifest.ok) return true;
  const name = typeof manifest.value?.name === "string" ? manifest.value.name : "";
  return name === expectedName || name === "";
}

/**
 * 一个候选安装目录的身份判定。
 *
 * 返回 kind：
 *   "ours"    —— 是本体且版本合法
 *   "partial" —— 目录在，但 package.json 读不出来（半安装；覆盖可修复）
 *   "other"   —— 目录在，package.json 可读，但装的是别的包（社区版 / 第三方）
 *   "invalid" —— 目录在，name 对得上但版本号不是合法 semver
 */
export function inspectInstalledDir(dir, { expectedName = PLUGIN_NAME } = {}) {
  const target = path.resolve(dir);
  const base = { dir: target, realDir: realPathOf(target) };
  if (!fs.existsSync(target)) return { ...base, kind: "missing", name: "", version: "" };
  const manifest = readJson(path.join(target, "package.json"));
  if (!manifest.ok) return { ...base, kind: "partial", name: "", version: "" };
  const pkg = manifest.value;
  const name = typeof pkg?.name === "string" ? pkg.name : "";
  const version = typeof pkg?.version === "string" ? pkg.version : "";
  if (name !== expectedName) return { ...base, kind: "other", name, version };
  if (!isValidVersion(version)) return { ...base, kind: "invalid", name, version };
  return { ...base, kind: "ours", name, version };
}

/** 读 profile 的 package.json；读不出来返回 null。 */
export function readProfileManifest(profileDir) {
  const manifest = readJson(path.join(profileDir, "package.json"));
  return manifest.ok ? manifest.value : null;
}

/**
 * profile 声明的本体依赖 spec（dependencies → devDependencies → optionalDependencies）。
 */
export function declaredSpec(profileDir, { expectedName = PLUGIN_NAME } = {}) {
  const manifest = readProfileManifest(profileDir);
  if (!manifest || typeof manifest !== "object") return "";
  const value = manifest.dependencies?.[expectedName]
    || manifest.devDependencies?.[expectedName]
    || manifest.optionalDependencies?.[expectedName]
    || "";
  return value ? String(value) : "";
}

/** profile 声明的本体来源目录（spec 是 link:/file:/相对路径时才有；registry/tarball 没有本地目录）。 */
export function declaredDir(profileDir, { expectedName = PLUGIN_NAME } = {}) {
  const spec = declaredSpec(profileDir, { expectedName });
  if (!spec || !isLocalSpec(spec)) return "";
  const raw = String(spec).replace(/^(link|file):/i, "");
  return raw ? path.resolve(profileDir, raw) : "";
}

/** 极简 glob→regex（与 scripts/sync-to-profile.mjs 同口径）：只支持 * / ** / ?。 */
function globRe(pattern) {
  let re = "";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") { re += ".*"; i += 1; }
      else re += "[^/]*";
    } else if (ch === "?") re += "[^/]";
    else re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/**
 * 「同源同步」判定：声明来源与实装不是同一 realpath，但白名单内的文件字节完全一致。
 *
 * 源码开发 + sync 到 profile 副本的双轨模式下，声明（`file:` 源码）与实装（profile 副本）
 * realpath 必然不同，但副本就是源码的精确镜像。这种状态不该报 shadowed（要人看一眼），
 * 而该认作正常。判据与 scripts/sync-to-profile.mjs 一致：按 package.json files 白名单
 * 收集文件，逐文件 SHA-256 比对；只要有一处不一致或目标缺文件，就不算同步 ⇒ 仍报 shadowed。
 *
 * 只读，不写盘。返回 { synced, compared, mismatches, missingInTarget, reason }。
 */
export function sameSourceSynced(sourceDir, installedDir, options = {}) {
  const fsImpl = options.fsImpl || fs;
  const result = { synced: false, compared: 0, mismatches: [], missingInTarget: [], reason: "" };
  if (!sourceDir || !installedDir) { result.reason = "no-dir"; return result; }

  const collect = (dir) => {
    let pkg;
    try { pkg = JSON.parse(fsImpl.readFileSync(path.join(dir, "package.json"), "utf8")); }
    catch { return null; }
    const positives = [];
    const negated = [];
    for (const e of pkg.files || []) {
      if (typeof e !== "string" || !e) continue;
      if (e.startsWith("!")) negated.push(globRe(e.slice(1)));
      else positives.push(e.replace(/\\/g, "/"));
    }
    positives.push("package.json");
    const excluded = (rel) => negated.some((re) => re.test(rel)) || /\.bak(?:-[^\s]*)?$/.test(rel);
    const walk = (d) => {
      const out = [];
      let names = [];
      try { names = fsImpl.readdirSync(d); } catch { return out; }
      for (const name of names) {
        const fp = path.join(d, name);
        let st;
        try { st = fsImpl.statSync(fp); } catch { continue; }
        if (st.isDirectory()) { out.push(...walk(fp)); continue; }
        const rel = path.relative(dir, fp).replace(/\\/g, "/");
        if (!excluded(rel)) out.push(rel);
      }
      return out;
    };
    const set = new Set();
    for (const e of positives) {
      const fp = path.join(dir, e);
      let st;
      try { st = fsImpl.statSync(fp); } catch { continue; }
      if (st.isDirectory()) for (const r of walk(fp)) set.add(r);
      else {
        const rel = path.relative(dir, fp).replace(/\\/g, "/");
        if (!excluded(rel)) set.add(rel);
      }
    }
    return set;
  };

  const srcSet = collect(sourceDir);
  if (!srcSet) { result.reason = "no-source-manifest"; return result; }
  const hash = (p) => {
    try { return createHash("sha256").update(fsImpl.readFileSync(p)).digest("hex"); }
    catch { return ""; }
  };
  for (const rel of [...srcSet].sort()) {
    const a = path.join(sourceDir, ...rel.split("/"));
    const b = path.join(installedDir, ...rel.split("/"));
    const ha = hash(a);
    const hb = hash(b);
    if (!ha || !hb) { result.missingInTarget.push(rel); continue; }
    result.compared += 1;
    if (ha !== hb) result.mismatches.push(rel);
  }
  result.synced = result.compared > 0
    && result.mismatches.length === 0
    && result.missingInTarget.length === 0;
  if (!result.synced) {
    result.reason = result.mismatches.length
      ? `字节不一致 ${result.mismatches.length} 处`
      : result.missingInTarget.length
        ? `目标缺 ${result.missingInTarget.length} 个文件`
        : "无可比对文件";
  }
  return result;
}

/**
 * 解析一个 profile 的安装状态。
 *
 * status：
 *   "ok"           —— 实装那份是本体，身份与版本都对
 *   "synced"       —— 声明来源与实装 realpath 不同，但白名单文件字节一致（同源同步的双轨安装）
 *   "not-installed"—— profile 里没有本体
 *   "partial"      —— 实装那份读不出 package.json（半安装；覆盖可修复）
 *   "not-ours"     —— 实装的是社区版/别人的包
 *   "invalid"      —— 是本体但版本号非法
 *   "shadowed"     —— 声明来源与实装不是同一处，且字节不同步（真要人看一眼）
 */
export function inspectProfileInstall(profileDir, { expectedName = PLUGIN_NAME } = {}) {
  const spec = declaredSpec(profileDir, { expectedName });
  const declared = declaredDir(profileDir, { expectedName });
  const installedPath = path.join(profileDir, "node_modules", expectedName);
  const installed = inspectInstalledDir(installedPath, { expectedName });

  const base = {
    profileDir: path.resolve(profileDir),
    spec,
    declaredDir: declared,
    declaredRealDir: declared ? realPathOf(declared) : "",
    installedDir: installed.kind === "missing" ? "" : installed.dir,
    installedRealDir: installed.kind === "missing" ? "" : installed.realDir,
    installedKind: installed.kind,
    // ★ 包名不叫 name：name 在 profile 层要留给「哪个 profile」，
    //   两个语义共用一个键时，展开顺序一变就会互相盖掉（曾经的真 bug）。
    packageName: installed.name,
    version: installed.version,
  };

  if (installed.kind === "missing") {
    // 声明了却没装：可能是声明还在、安装没落地。不算坏，但要看得见。
    const shadow = declared && fs.existsSync(declared)
      ? inspectInstalledDir(declared, { expectedName })
      : null;
    if (shadow && shadow.kind === "ours") {
      return {
        ...base,
        status: "shadowed",
        detail: `node_modules 下没有，但声明来源 ${shadow.dir} 装的是本体 ${shadow.version}`,
        shadow: { dir: shadow.dir, realDir: shadow.realDir, version: shadow.version },
      };
    }
    return { ...base, status: "not-installed", detail: spec ? `声明了 ${spec} 但没装` : "" };
  }

  const identity = {
    ok: installed.kind === "ours",
    partial: installed.kind === "partial",
    notOurs: installed.kind === "other",
    invalid: installed.kind === "invalid",
  };

  if (declared) {
    const declaredReal = base.declaredRealDir;
    const same = declaredReal && installed.realDir
      && declaredReal.toLowerCase() === installed.realDir.toLowerCase();
    if (!same) {
      const shadowInfo = inspectInstalledDir(declared, { expectedName });
      const shadow = shadowInfo.kind === "ours"
        ? { dir: shadowInfo.dir, realDir: shadowInfo.realDir, version: shadowInfo.version }
        : null;
      // 源码开发 + sync 到 profile 副本：realpath 不同，但白名单文件逐字节一致。
      // 这是正常双轨安装，认作 synced；只有字节不同步才报真正的 shadowed。
      if (installed.kind === "ours") {
        const sync = sameSourceSynced(declared, installed.dir);
        if (sync.synced) {
          return {
            ...base,
            status: "synced",
            detail: `声明来源 ${declared} 与实装 ${installed.dir} 不同处，但 ${sync.compared} 个白名单文件 SHA-256 逐字节一致（同源同步）`,
            directory: installed.dir,
            realDir: installed.realDir,
            file: path.join(installed.dir, "package.json"),
            shadow,
            synced: { compared: sync.compared },
          };
        }
      }
      return {
        ...base,
        status: "shadowed",
        detail: `声明来源 ${declared} 与实装 ${installed.dir} 不是同一处`
          + (shadowInfo.kind === "ours" ? `（声明处是 ${shadowInfo.version}）` : "")
          + "，且字节不同步",
        shadow,
      };
    }
  }

  if (identity.ok) {
    return {
      ...base,
      status: "ok",
      detail: "",
      directory: installed.dir,
      realDir: installed.realDir,
      file: path.join(installed.dir, "package.json"),
    };
  }
  if (identity.partial) {
    return {
      ...base,
      status: "partial",
      detail: "package.json 缺失或不可解析（半安装）",
      directory: installed.dir,
      realDir: installed.realDir,
      file: path.join(installed.dir, "package.json"),
    };
  }
  if (identity.notOurs) {
    return {
      ...base,
      status: "not-ours",
      detail: installed.name === COMMUNITY_NAME
        ? "装的是社区版，不是本体"
        : `装的是别的包（${installed.name || "无 name"}）`,
      directory: installed.dir,
      realDir: installed.realDir,
      file: path.join(installed.dir, "package.json"),
    };
  }
  return {
    ...base,
    status: "invalid",
    detail: `版本号不合法（${installed.version || "空"}）`,
    directory: installed.dir,
    realDir: installed.realDir,
    file: path.join(installed.dir, "package.json"),
  };
}

/**
 * 严格解析：唯一且身份正确才返回，否则抛错并带上原因。
 *
 * 供「必须先确定生效入口」的调用点使用（卸载、覆盖）。
 */
export function resolveInstalledPackage(profileDir, { expectedName = PLUGIN_NAME } = {}) {
  const result = inspectProfileInstall(profileDir, { expectedName });
  if (result.status === "ok" || result.status === "synced") return result;
  const error = new Error(
    `无法确定 ${path.basename(profileDir)} 的本体安装：${result.detail || result.status}`,
  );
  error.code = "INSTALL_AMBIGUOUS";
  error.status = result.status;
  error.result = result;
  throw error;
}

/** 列出 dshHome 下的 profile 名。 */
export function listProfileNames(dshHome) {
  const root = path.join(dshHome, "profiles");
  try {
    return fs.readdirSync(root).filter((name) => {
      try {
        return fs.statSync(path.join(root, name)).isDirectory();
      } catch {
        return false;
      }
    });
  } catch {
    return [];
  }
}

/**
 * 全拓扑诊断（只读、不抛错）。
 *
 * 返回每个 profile 的安装状态 + 汇总。供 doctor 体检与更新前的前置检查共用。
 */
export function diagnoseInstallTopology({ dshHome, expectedName = PLUGIN_NAME } = {}) {
  if (!dshHome) {
    return {
      ok: false,
      dshHome: "",
      profiles: [],
      summary: { total: 0, ok: 0, problem: 0, shadowed: 0 },
      detail: "定位不到 DSH_HOME",
    };
  }
  const names = listProfileNames(dshHome);
  const profiles = [];
  for (const name of names) {
    const dir = path.join(dshHome, "profiles", name);
    const result = inspectProfileInstall(dir, { expectedName });
    // ★ 展开顺序：profile 的 name/dir 必须在后。
    //   result 里带的是包身份（packageName），一旦两边共用 name 键，
    //   谁在后就谁赢 ⇒ 结果对象里的 name 会随展开顺序静默变成包名。
    profiles.push({ ...result, name, dir });
  }
  // shadowed 是「需要人看一眼」而不是「装坏了」，单独计。
  // synced 是「源码 + 同步副本」的正常双轨安装，等同 ok。
  const problem = profiles.filter(
    (row) => row.status !== "ok" && row.status !== "synced"
      && row.status !== "not-installed" && row.status !== "shadowed",
  );
  const shadowed = profiles.filter((row) => row.status === "shadowed");
  const ok = profiles.filter((row) => row.status === "ok" || row.status === "synced");
  // 实装处数：只要 node_modules 下那份确认是本体就计一处（shadowed 也算，
  // 它照样是宿主会加载的那份），按 realpath 去重。
  const ownDirs = profiles
    .filter((row) => row.installedKind === "ours")
    .map((row) => (row.installedRealDir || row.installedDir).toLowerCase())
    .filter(Boolean);
  const distinctOwn = [...new Set(ownDirs)];
  return {
    ok: problem.length === 0,
    dshHome,
    profiles,
    summary: {
      total: profiles.length,
      ok: ok.length,
      problem: problem.length,
      shadowed: shadowed.length,
      installs: distinctOwn.length,
    },
    detail: [
      ...problem.map((row) => `${row.name}: ${row.status}`),
      ...shadowed.map((row) => `${row.name}: shadowed`),
    ].join("；"),
  };
}
