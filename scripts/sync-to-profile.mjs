/**
 * 把源码工作区同步到 DSH 运行时插件副本（面板实际加载的那份）。
 *
 * 用法：
 *   node scripts/sync-to-profile.mjs
 *   DSH_SYNC_TARGET=C:\...\node_modules\dsh-purge node scripts/sync-to-profile.mjs
 *
 * 默认目标：%USERPROFILE%\.dsh\profiles\desktop\node_modules\dsh-purge
 * 同步清单：package.json "files" 白名单（含 ! 排除，含 *.bak* 排除）。
 * 被覆盖的目标文件会先备份为 <file>.bak-sync-<时间戳>。
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

const DEFAULT_TARGET = join(homedir(), ".dsh", "profiles", "desktop", "node_modules", "dsh-purge");
const target = resolve(process.env.DSH_SYNC_TARGET || DEFAULT_TARGET);

/** 极简 glob→regex：只支持 * 和 ** 通配，匹配相对正斜杠路径。 */
function globRe(pattern) {
  let re = "";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        re += ".*";
        i += 1;
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${re}$`);
}

const negated = [];
const positive = [];
for (const entry of pkg.files || []) {
  if (typeof entry !== "string" || !entry) continue;
  const normalized = entry.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/$/, "");
  if (normalized.startsWith("!")) negated.push(globRe(normalized.slice(1)));
  else positive.push(normalized);
}

function excluded(rel) {
  if (/\.bak(-\S*)?$/.test(rel)) return true;
  return negated.some((re) => re.test(rel));
}

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const fp = join(dir, name);
    const st = statSync(fp);
    if (st.isDirectory()) out.push(...walk(fp));
    else {
      const rel = relative(root, fp).replace(/\\/g, "/");
      if (!excluded(rel)) out.push({ rel, fp });
    }
  }
  return out;
}

function isDir(p) {
  try { return statSync(p).isDirectory(); } catch { return false; }
}

const files = [];
for (const entry of [...positive, "package.json"]) {
  const fp = join(root, entry);
  if (!existsSync(fp)) continue;
  if (isDir(fp)) files.push(...walk(fp));
  else {
    const rel = relative(root, fp).replace(/\\/g, "/");
    if (!excluded(rel)) files.push({ rel, fp });
  }
}

const seen = new Set();
const unique = files.filter((f) => (seen.has(f.rel) ? false : (seen.add(f.rel), true)));

if (!existsSync(target)) {
  console.error(`[sync] 目标不存在：${target}`);
  console.error("  用 DSH_SYNC_TARGET=... 指定，或先启动一次 DSH 让 profile 副本生成。");
  process.exit(1);
}

const md5 = (p) => createHash("md5").update(readFileSync(p)).digest("hex");
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
let copied = 0;
let same = 0;
let backedUp = 0;

for (const f of unique) {
  const dest = join(target, ...f.rel.split("/"));
  if (!existsSync(dest)) {
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(f.fp, dest);
    copied += 1;
    continue;
  }
  const h1 = md5(f.fp);
  const h2 = md5(dest);
  if (h1 === h2) {
    same += 1;
    continue;
  }
  copyFileSync(dest, `${dest}.bak-sync-${stamp}`);
  backedUp += 1;
  copyFileSync(f.fp, dest);
  if (md5(dest) !== h1) {
    console.error(`[sync] MD5 校验失败：${f.rel}`);
    process.exit(1);
  }
  copied += 1;
}

console.log(`[sync] 源: ${root}`);
console.log(`[sync] 目标: ${target}`);
console.log(`[sync] 清单 ${unique.length} 个文件：新拷 ${copied}，一致 ${same}，覆盖前备份 ${backedUp}`);
if (copied > 0) {
  console.log("[sync] 已同步。DSH 桌面需完全退出后重开，面板才会加载新代码。");
} else {
  console.log("[sync] 无变化，无需重启。");
}
