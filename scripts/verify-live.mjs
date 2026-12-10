// 实机校验：对当前活跃宿主（aiBase）跑只读 patchStatus，逐条给出 applied/pending/drifted 等状态。
// 用法：
//   node scripts/verify-live.mjs                        # 自动定位 aiBase，输出全部补丁状态汇总
//   node scripts/verify-live.mjs 12,97,98               # 只看指定 id，附每条 replacement 的命中明细
//   node scripts/verify-live.mjs --base <aiBase> 97,98
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = path.resolve(import.meta.dirname, "..");
const imp = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);
const core = await imp(path.join("lib", "core.js"));
const { ALL_PATCHES } = await imp(path.join("lib", "patches", "index.js"));

const argv = process.argv.slice(2);
let baseArg = null;
const rest = [];
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === "--base") baseArg = argv[(i += 1)];
  else rest.push(argv[i]);
}
const onlyIds = rest.length ? new Set(rest.join(",").split(",").map(Number)) : null;

const aiBase = baseArg ? path.resolve(baseArg) : core.findAiBase();
if (!aiBase) {
  console.error("找不到 aiBase（需含 dsh-agent-instructions/lib 的目录；可用 --base 指定）");
  process.exit(2);
}
console.log(`aiBase = ${aiBase}`);
try {
  const rootPkg = JSON.parse(fs.readFileSync(path.join(aiBase, "..", "..", "package.json"), "utf8"));
  console.log(`desktop = ${rootPkg.name}@${rootPkg.version}`);
} catch { /* 根 package.json 不在就跳过 */ }
console.log("");

const targets = onlyIds ? ALL_PATCHES.filter((p) => onlyIds.has(p.id)) : ALL_PATCHES;
const status = await core.patchStatus(aiBase, targets);

if (!onlyIds) {
  const tally = {};
  for (const p of targets) {
    const s = status[p.id] ?? "?";
    tally[s] = (tally[s] ?? 0) + 1;
  }
  console.log("状态分布：" + Object.entries(tally).sort().map(([k, v]) => `${k} ${v}`).join("，"));
  const bad = targets.filter((p) => ["drifted", "unmatched", "pending", "missing_file"].includes(status[p.id]));
  console.log(`\n需关注 ${bad.length} 条：`);
  for (const p of bad) console.log(`  #${p.id}\t${status[p.id]}\t${p.name}`);
} else {
  const files = core.targetFiles(aiBase);
  const pathsOf = (key) => {
    const v = files[key];
    if (v == null || v === "") return [];
    return (Array.isArray(v) ? v : [v]).filter((p) => p && fs.existsSync(p));
  };
  for (const p of targets) {
    const keys = [].concat(p.file ?? []);
    console.log(`#${p.id} ${p.name} → ${status[p.id] ?? "?"}   keys=[${keys.join(", ")}]`);
    for (const key of keys) {
      const fps = pathsOf(key);
      if (!fps.length) {
        console.log(`    (${key}) 目标文件不存在${p.optional ? "，optional 跳过" : ""}`);
        continue;
      }
      for (const fp of fps) {
        const text = fs.readFileSync(fp, "utf8");
        const reps = [].concat(p.replacements ?? []);
        let hit = 0;
        for (const r of reps) {
          const pat = r.pattern;
          if (pat instanceof RegExp) {
            if (new RegExp(pat.source, pat.flags.replace("g", "")).test(text)) hit += 1;
          } else if (typeof pat === "string" && text.includes(pat)) hit += 1;
        }
        const mk = [].concat(p.markers ?? []).filter((m) => text.includes(m)).length;
        const fb = [].concat(p.forbid ?? []).filter((m) => text.includes(m)).length;
        console.log(
          `    ${path.relative(aiBase, fp)}  pattern命中 ${hit}/${reps.length}  marker命中 ${mk}/${[].concat(p.markers ?? []).length}`
          + (fb ? `  forbid命中 ${fb}（异常）` : ""),
        );
      }
    }
  }
}
