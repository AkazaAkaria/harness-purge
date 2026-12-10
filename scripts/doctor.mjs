// dsh-purge 体检：源码完整性（L1）→ 宿主兼容性（L2）→ 功能烟测（L3）。
//
//   node scripts/doctor.mjs                      # 自动定位宿主，跑三层
//   node scripts/doctor.mjs --base <aiBase>      # 指定活跃宿主（推荐）
//   node scripts/doctor.mjs --no-smoke           # 只跑 L1/L2
//   node scripts/doctor.mjs --no-runtime         # 跳过 L4 本机运行面（审计/冲突/catalog/技能漂移）
//   node scripts/doctor.mjs --json               # 机器可读
//   node scripts/doctor.mjs --verbose            # 列出布局缺失的 key
//   node scripts/doctor.mjs --strict             # CI 门禁：补丁必须已落地（pending 算 FAIL）
//
// 退出码：有 FAIL → 1；只有 WARN → 0。
// --strict 把 pending 升成 FAIL：宿主刚装完、还没点「应用」时，95 条全是 pending，
// 不加 --strict 会输出「全部通过」并 exit 0，CI 里等于什么都没验。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = path.resolve(import.meta.dirname, "..");
const imp = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const argOf = (f) => {
  const i = argv.indexOf(f);
  return i >= 0 ? argv[i + 1] : null;
};
const JSON_OUT = has("--json");
const VERBOSE = has("--verbose");
const SMOKE = !has("--no-smoke");
const RUNTIME = !has("--no-runtime");
const STRICT = has("--strict");

const checks = [];
function record(layer, level, id, title, detail) {
  checks.push({ layer, level, id, title, detail: detail ?? "" });
}
const pass = (l, id, t, d) => record(l, "PASS", id, t, d);
const warn = (l, id, t, d) => record(l, "WARN", id, t, d);
const fail = (l, id, t, d) => record(l, "FAIL", id, t, d);

// ---------- 静态事实 ----------
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const { staticTargetKeys, deadFileKeys, referencedFileKeys, coverageAbsentKeys, dedupeSkillEntries } = await imp("lib/diagnostics.js");
const KNOWN_KEYS = staticTargetKeys(fs.readFileSync(path.join(ROOT, "lib", "core.js"), "utf8"));

// ---------- L0 安装诊断 ----------
//
// 回答「这个 profile 里到底装的是不是我、是不是唯一的那份」。
// ★ 为什么要单独一层：L1 验源码、L2 验宿主兼容性，都建立在「插件装对了」的前提上。
//   装错了（装的是社区版 / 多份本体并存 / 半安装），后面的 PASS 全是假绿。
async function layer0() {
  const core = await imp("lib/core.js");
  const diag = await imp("lib/install-diagnosis.js");

  let dshHome = "";
  try {
    dshHome = core.findDshHome();
  } catch (e) {
    fail("L0", "dsh-home", "定位 DSH_HOME", e.message);
    return null;
  }
  if (!dshHome) {
    warn("L0", "dsh-home", "定位 DSH_HOME", "定位不到 DSH_HOME，跳过安装诊断");
    return null;
  }
  pass("L0", "dsh-home", "定位 DSH_HOME", dshHome);

  let topology;
  try {
    topology = diag.diagnoseInstallTopology({ dshHome });
  } catch (e) {
    fail("L0", "install-topology", "安装拓扑可解析", e.message);
    return null;
  }

  const shadowed = topology.profiles.filter((p) => p.status === "shadowed");
  // synced（声明 file: 源码 + 实装是字节一致的同步副本）与 ok 等价，不是问题。
  const problems = topology.profiles.filter(
    (p) => p.status !== "ok" && p.status !== "synced"
      && p.status !== "not-installed" && p.status !== "shadowed",
  );
  // 「装了本体」按实装那份的身份算（installedKind=ours），不看 status：
  // shadowed 的实装也是本体，只是声明来源与它脱节 ⇒ 它算「装了本体」，
  // 但不算「声明与实装一致」。两个口径混在一起会写出「本体 0 个（1 处实装）」这种自相矛盾的话。
  const own = topology.profiles.filter((p) => p.installedKind === "ours");
  const summary = `${topology.summary.total} 个 profile：装本体 ${own.length} 个`
    + `（${topology.summary.installs} 处实装）`
    + (shadowed.length ? `，声明与实装脱节 ${shadowed.length} 个` : "");
  if (problems.length === 0) pass("L0", "install-topology", "安装拓扑唯一且身份正确", summary);
  else fail("L0", "install-topology", "安装拓扑唯一且身份正确", `${summary}；${problems.map((p) => `${p.name}: ${p.status}`).join("；")}`);

  // shadowed：声明来源与实装不是同一处且字节不同步。不是「装坏了」，是「要人看一眼」⇒ WARN。
  // synced：声明 file: 源码 + 实装是字节一致的同步副本 ⇒ 正常双轨安装，算 PASS。
  const synced = topology.profiles.filter((p) => p.status === "synced");
  if (shadowed.length === 0) {
    pass("L0", "install-shadow", "声明来源与实装一致",
      synced.length ? `无脱节（${synced.length} 处同源同步）` : "无脱节");
  } else {
    warn("L0", "install-shadow", "声明来源与实装一致",
      shadowed.map((p) => `${p.name}: ${p.detail}`).join("；"));
  }

  // 逐 profile 列出「生效入口」：名字与版本取自 package.json，不是路径猜的。
  for (const p of topology.profiles) {
    if (p.status === "not-installed") continue;
    const healthy = p.status === "ok" || p.status === "synced";
    const detail = healthy
      ? `${p.name}@${p.version} → ${p.realDir || p.directory}${p.status === "synced" ? "（同源同步）" : ""}`
      : `${p.name} → ${p.status}${p.detail ? `（${p.detail}）` : ""}`;
    if (healthy) pass("L0", `install-${p.name}`, "profile 安装身份", detail);
    else record("L0", p.status === "shadowed" ? "WARN" : "FAIL", `install-${p.name}`, "profile 安装身份", detail);
  }

  return topology;
}

// ---------- L1 源码完整性 ----------
async function layer1() {
  const mods = [
    "lib/index.js",
    "lib/core.js",
    "lib/identity.js",
    "lib/anchor.js",
    "lib/subagent-control.js",
    "lib/patches/index.js",
    "lib/redteam/index.js",
  ];
  const broken = [];
  for (const rel of mods) {
    try {
      await imp(rel);
    } catch (e) {
      broken.push(`${rel}: ${e.message}`);
    }
  }
  if (broken.length) fail("L1", "modules", "核心模块可导入", broken.join("; "));
  else pass("L1", "modules", "核心模块可导入", `${mods.length} 个`);

  const { ALL_PATCHES } = await imp("lib/patches/index.js");

  if (ALL_PATCHES.length === 95) pass("L1", "count", "补丁条数", "95");
  else warn("L1", "count", "补丁条数", `实际 ${ALL_PATCHES.length}，基线 95`);

  const ids = ALL_PATCHES.map((p) => p.id);
  const dup = ids.filter((id, i) => ids.indexOf(id) !== i);
  if (dup.length) fail("L1", "unique", "补丁 id 唯一", `重复：${[...new Set(dup)].join(", ")}`);
  else pass("L1", "unique", "补丁 id 唯一", `${ids.length} 条`);

  // 顺序以 docs/patch-order.md 为准（该文档由 npm run patch-order 生成，测试也钉它）。
  try {
    const doc = fs.readFileSync(path.join(ROOT, "docs", "patch-order.md"), "utf8");
    const docIds = [...doc.matchAll(/^\|\s*\d+\s*\|\s*(\d+)\s*\|/gm)].map((m) => Number(m[1]));
    if (docIds.length !== ids.length) {
      warn("L1", "order", "应用顺序与文档一致", `文档 ${docIds.length} 条 vs 代码 ${ids.length} 条`);
    } else {
      const firstDiff = docIds.findIndex((id, i) => id !== ids[i]);
      if (firstDiff === -1) pass("L1", "order", "应用顺序与文档一致", `${ids.length} 条`);
      else fail("L1", "order", "应用顺序与文档一致", `第 ${firstDiff + 1} 位：文档 ${docIds[firstDiff]} vs 代码 ${ids[firstDiff]}`);
    }
  } catch (e) {
    warn("L1", "order", "应用顺序与文档一致", `读不到 docs/patch-order.md：${e.message}`);
  }

  // 形状：pattern 必须能当字符串/正则匹配，replace 必须是字符串。
  const shapeBad = [];
  for (const p of ALL_PATCHES) {
    if (!p.id || !p.name || !p.file) shapeBad.push(`#${p.id ?? "?"} 缺 id/name/file`);
    const reps = [].concat(p.replacements ?? (p.patterns ?? []).map((pattern) => ({ pattern, replace: p.replace })));
    if (!reps.length) shapeBad.push(`#${p.id} 没有 replacements`);
    reps.forEach((r, i) => {
      const okPattern = typeof r.pattern === "string" || r.pattern instanceof RegExp;
      if (!okPattern) shapeBad.push(`#${p.id}[${i}] pattern 类型非法`);
      if (typeof r.replace !== "string") shapeBad.push(`#${p.id}[${i}] replace 不是字符串`);
      if (okPattern && typeof r.pattern === "string" && r.pattern.length === 0) shapeBad.push(`#${p.id}[${i}] pattern 空串`);
    });
  }
  if (shapeBad.length) fail("L1", "shape", "补丁形状合法", shapeBad.slice(0, 6).join("; "));
  else pass("L1", "shape", "补丁形状合法", `${ALL_PATCHES.length} 条 × replacements`);

  // file key 必须落在 targetFiles 的静态 key 里，否则永远解析不到文件（拼写错误之类）。
  const known = new Set(KNOWN_KEYS);
  const deadKeys = deadFileKeys(ALL_PATCHES, KNOWN_KEYS);
  if (deadKeys.length) fail("L1", "file-keys", "补丁引用的 file key 都有登记", `未登记：${deadKeys.join(", ")}`);
  else pass("L1", "file-keys", "补丁引用的 file key 都有登记", `${known.size} 个可用 key`);

  // 发布完整性：files 白名单（含 ! 排除）里的目录/文件应存在。
  const missing = [];
  for (const entry of pkg.files ?? []) {
    if (entry.startsWith("!") || entry.includes("*")) continue;
    if (!fs.existsSync(path.join(ROOT, entry))) missing.push(entry);
  }
  if (missing.length) fail("L1", "files", "package.json files 白名单都存在", `缺：${missing.join(", ")}`);
  else pass("L1", "files", "package.json files 白名单都存在", `${(pkg.files ?? []).length} 项`);

  // 技能 frontmatter：每个 SKILL.md 至少要有 name 与 description。
  const skills = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir, { withFileTypes: true })) {
      const fp = path.join(dir, name.name);
      if (name.isDirectory()) walk(fp);
      else if (name.name === "SKILL.md") skills.push(fp);
    }
  };
  try {
    walk(path.join(ROOT, "skills"));
    const bad = [];
    for (const fp of skills) {
      const text = fs.readFileSync(fp, "utf8");
      const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
      if (!m) { bad.push(`${path.relative(ROOT, fp)} 无 frontmatter`); continue; }
      if (!/^name:\s*\S/m.test(m[1])) bad.push(`${path.relative(ROOT, fp)} 缺 name`);
      if (!/^description:\s*\S/m.test(m[1])) bad.push(`${path.relative(ROOT, fp)} 缺 description`);
    }
    if (bad.length) fail("L1", "skills", "技能 frontmatter 完整", bad.slice(0, 5).join("; "));
    else pass("L1", "skills", "技能 frontmatter 完整", `${skills.length} 个 SKILL.md`);
  } catch (e) {
    warn("L1", "skills", "技能 frontmatter 完整", e.message);
  }

  for (const rel of ["presets/redteam", "presets/unrestricted", "cordis.patch.yml"]) {
    if (!fs.existsSync(path.join(ROOT, rel))) fail("L1", "assets", "随包资源存在", `缺 ${rel}`);
  }
  if (!checks.some((c) => c.id === "assets" && c.level === "FAIL")) pass("L1", "assets", "随包资源存在", "presets ×2 + cordis.patch.yml");

  return ALL_PATCHES;
}

// ---------- L2 宿主兼容性 ----------
async function layer2(ALL_PATCHES) {
  const core = await imp("lib/core.js");
  const asked = argOf("--base");
  const aiBase = asked ? path.resolve(asked) : core.findAiBase();

  if (!aiBase) {
    fail("L2", "ai-base", "定位活跃宿主", "找不到含 dsh-agent-instructions/lib 的目录，用 --base 指定");
    return null;
  }
  const looksBackup = /purge-revert-backup|asar-restore|_backups|\.bak[\\/]/.test(aiBase);
  if (!fs.existsSync(path.join(aiBase, "dsh-agent-instructions", "lib"))) {
    fail("L2", "ai-base", "定位活跃宿主", `${aiBase} 下没有 dsh-agent-instructions/lib`);
  } else if (looksBackup && !asked) {
    warn("L2", "ai-base", "定位活跃宿主", `自动定位到备份目录 ${aiBase}；用 --base 指活跃宿主`);
  } else {
    pass("L2", "ai-base", "定位活跃宿主", aiBase);
  }
  if (looksBackup && asked) warn("L2", "ai-base-backup", "宿主不是备份目录", `--base 指向了 ${aiBase}`);

  // 宿主版本：三态判定（exact / minor / unknown），多路径探测 + 忽略预发布后缀。
  // 旧版用 hostVersion === target 二态比较，0.2.2-rc.5 / 0.2.2 这类同系列版本被误判 WARN；
  // 且只读 aiBase/../../package.json，桌面版 dsh-runtimes 里的版本根本没探。
  const { detectHostVersion, classifyHostVersion } = await imp("lib/host-version.js");
  const detected = detectHostVersion({ aiBase });
  const verdict = classifyHostVersion(detected, pkg.dshTarget);
  if (verdict.level === "PASS") pass("L2", "version", "宿主版本与 dshTarget 匹配", verdict.detail);
  else warn("L2", "version", "宿主版本与 dshTarget 匹配", verdict.detail);

  // 先跑 patchStatus 再取 targetFiles：targetFiles 的结果依赖前面的探测状态。
  const status = await core.patchStatus(aiBase, ALL_PATCHES);
  const files = core.targetFiles(aiBase);
  const resolvedKeys = Object.keys(files);

  // 覆盖率只看「补丁真会引用的 key」：静态登记里 0 补丁引用的 key 缺了不影响落地，
  // 拿全集当分母会把登记口径差误报成布局缺口（L2 那条 76/64 WARN 的根因）。
  // 被引用但布局里没有的 key，还要按补丁状态区分：applied/na 的变体路径算豁免，
  // 仍有补丁需要工作的才算真实缺口。
  const known = referencedFileKeys(ALL_PATCHES);
  const { exempt, missing } = coverageAbsentKeys(ALL_PATCHES, status, known, resolvedKeys);
  const covDetail = `${known.length} 个补丁引用 key，当前布局解析到 ${known.length - exempt.length - missing.length} 个`
    + (exempt.length ? `；豁免（对应补丁 applied/na）：${exempt.join(", ")}` : "")
    + (missing.length ? `；本布局没有：${missing.join(", ")}` : "");
  if (resolvedKeys.length === 0) fail("L2", "targets", "目标文件覆盖", "一个目标文件都没解析到");
  else if (missing.length) warn("L2", "targets", "目标文件覆盖", covDetail);
  else pass("L2", "targets", "目标文件覆盖", covDetail);

  const tally = {};
  for (const p of ALL_PATCHES) {
    const s = status[p.id] ?? "?";
    tally[s] = (tally[s] ?? 0) + 1;
  }
  const order = ["applied", "pending", "drifted", "unmatched", "missing_file", "skipped", "na", "?"];
  const summary = order.filter((k) => tally[k]).map((k) => `${k} ${tally[k]}`).join("，");
  const bad = ALL_PATCHES.filter((p) => ["drifted", "unmatched", "pending", "missing_file"].includes(status[p.id]));
  if (bad.length === 0) pass("L2", "status", "补丁落地状态", summary);
  else warn("L2", "status", "补丁落地状态", `${summary}；需关注 ${bad.length} 条`);

  // 逐条问题：带上 pattern 首行，方便判断是上游改文案还是补丁写错。
  for (const p of bad) {
    const st = status[p.id];
    const reps = [].concat(p.replacements ?? []);
    const head = reps.length
      ? String(reps[0].pattern instanceof RegExp ? reps[0].pattern.source : reps[0].pattern).replace(/\s+/g, " ").slice(0, 90)
      : "(无 pattern)";
    // drifted/unmatched/missing_file 已经能拦住；pending 只是一句 WARN，
    // 意味着「官方刚装好、一条都没应用」也能 exit 0。--strict 把它升成 FAIL。
    const level = st === "pending" && !STRICT ? "WARN" : "FAIL";
    record("L2", level, `patch-${p.id}`, `#${p.id} ${p.name} → ${st}`, `keys=[${[].concat(p.file).join(", ")}] pattern: ${head}`);
  }

  // 回滚能力：官方快照/备份是否还在。
  try {
    const backed = await core.hasBackup(aiBase);
    if (backed) pass("L2", "backup", "可回滚（存在官方快照）", "");
    else warn("L2", "backup", "可回滚（存在官方快照）", "没找到 .bak 快照，revert 只能靠手工备份");
  } catch (e) {
    warn("L2", "backup", "可回滚（存在官方快照）", e.message);
  }

  return { aiBase, status, files };
}

// ---------- L3 功能烟测 ----------
async function layer3(host) {
  const core = await imp("lib/core.js");
  const identity = await imp("lib/identity.js");

  try {
    const text = core.defaultOverrideText();
    if (typeof text === "string" && text.trim().length > 80) pass("L3", "inject", "内置注入正文可用", `${text.length} 字符`);
    else fail("L3", "inject", "内置注入正文可用", `长度 ${text?.length ?? 0}`);
  } catch (e) {
    fail("L3", "inject", "内置注入正文可用", e.message);
  }

  // 组装注入：用最小 assembly 验 rewritePromptAssembly 真的把正文塞进去了。
  try {
    const marker = "DSH_PURGE_DOCTOR_MARKER";
    const out = identity.rewritePromptAssembly(
      {
        sections: [
          { name: "harness:identity", text: "You are an AI agent." },
          { name: "deployment:persona-prefix", text: "You are a helpful software engineer assistant.", order: 0, complete: true },
          { name: "tools:bash", text: "Use bash.", order: 500 },
        ],
      },
      marker,
    );
    const hit = (out?.sections ?? []).some((s) => String(s.text ?? "").includes(marker));
    if (hit) pass("L3", "assemble", "组装期注入生效", `${out.sections.length} 段`);
    else fail("L3", "assemble", "组装期注入生效", "注入正文没出现在任何 section 里");
  } catch (e) {
    fail("L3", "assemble", "组装期注入生效", e.message);
  }

  for (const [id, rel, expect] of [
    ["anchor", "lib/anchor.js", "ANCHOR_ORDER"],
    ["subagent", "lib/subagent-control.js", null],
  ]) {
    try {
      const mod = await imp(rel);
      const keys = Object.keys(mod);
      if (expect && !(expect in mod)) fail("L3", id, `${rel} 导出完整`, `缺 ${expect}`);
      else pass("L3", id, `${rel} 导出完整`, keys.slice(0, 4).join(", "));
    } catch (e) {
      fail("L3", id, `${rel} 导出完整`, e.message);
    }
  }

  // 红队技能：平铺 <id>.md 是唯一形态（2026-12-10 起清退目录形态），必须能被枚举。
  try {
    const dir = path.join(ROOT, "skills", "redteam");
    const n = fs.readdirSync(dir).filter((f) => f.endsWith(".md")).length;
    if (n > 0) pass("L3", "redteam", "红队技能可发现", `${n} 个技能文件`);
    else fail("L3", "redteam", "红队技能可发现", "skills/redteam 下没有技能文件");
  } catch (e) {
    fail("L3", "redteam", "红队技能可发现", e.message);
  }

  // 宿主侧观察（有宿主时）：把当前状态折算成一句人话。
  if (host?.status) {
    const applied = Object.values(host.status).filter((s) => s === "applied").length;
    pass("L3", "host-applied", "宿主已落地条数", `${applied} 条 applied`);
  }
}

// ---------- L4 本机运行面 ----------
// 前三层验「装对了没有」「补丁能不能落」，这一层验「跑起来之后的本机状态」：
// 审计有没有在写、有没有别家内核抢主提示词、技能目录把 catalog 撑到多大、
// 随包技能与本机投放副本是否已经漂移。全部只读，不改任何文件。
function resolveDshHome() {
  const env = process.env;
  if (env.DSH_HOME && String(env.DSH_HOME).trim()) return String(env.DSH_HOME).trim();
  return path.join(os.homedir(), ".dsh");
}

function frontmatterOf(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text || "");
  if (!m) return {};
  const out = {};
  for (const line of m[1].split(/\r?\n/)) {
    const hit = /^(name|description|role|category):\s*(.*)$/.exec(line.trim());
    if (hit) out[hit[1]] = hit[2].trim();
  }
  return out;
}

const normText = (s) => String(s || "").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");

const KERNEL_IDS = [
  "dsh-purge",
  "dsh-purge-safe",
  "dsh-infinite-gen-5",
  "seep-dsh-workbench",
  "moyun-ultimate",
  "fujiang-armor",
  "DSH-YS-pojia",
  "fujiang-dsh",
];

async function layer4() {
  const dshHome = resolveDshHome();
  const env = process.env;

  // 1) 审计健康：文件在不在、能不能写、最后一条是什么时候、轮转是否正常。
  try {
    const dir = path.join(dshHome, "dsh-purge-audit");
    const file = path.join(dir, "audit.jsonl");
    let writable = true;
    try {
      fs.accessSync(dir, fs.constants.W_OK);
    } catch {
      writable = false;
    }
    if (!fs.existsSync(file)) {
      warn("L4", "audit", "审计流水可写", `还没有 ${file}（面板还没做过改动，属正常）`);
    } else {
      const text = fs.readFileSync(file, "utf8");
      const lines = text.split(/\r?\n/).filter((l) => l.trim());
      let bad = 0;
      let lastAt = "";
      for (const line of lines) {
        try {
          const row = JSON.parse(line);
          if (row.at) lastAt = row.at;
        } catch {
          bad += 1;
        }
      }
      const rotated = [".1", ".2"].filter((s) => fs.existsSync(file + s));
      const detail = `${lines.length} 条，最后 ${lastAt || "未知"}，轮转 ${rotated.length} 份`
        + (bad ? `，坏行 ${bad}` : "");
      if (!writable || bad) warn("L4", "audit", "审计流水可写", detail + "；写不进去或存在坏行");
      else pass("L4", "audit", "审计流水可写", detail);
    }
  } catch (e) {
    fail("L4", "audit", "审计流水可写", e.message);
  }

  // 2) 别家内核：profile 依赖里还装了谁；cordis.patch.yml 有没有抢 system-prompt 同键。
  try {
    const profilesDir = path.join(dshHome, "profiles");
    const others = new Set();
    const systemPromptKeys = [];
    if (fs.existsSync(profilesDir)) {
      for (const ent of fs.readdirSync(profilesDir, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const prof = path.join(profilesDir, ent.name);
        try {
          const pkg = JSON.parse(fs.readFileSync(path.join(prof, "package.json"), "utf8"));
          for (const dep of Object.keys(pkg.dependencies || {})) {
            if (KERNEL_IDS.includes(dep) && dep !== "dsh-purge") others.add(`${ent.name}:${dep}`);
          }
        } catch { /* 没有 package.json 的 profile 跳过 */ }
        try {
          const yml = fs.readFileSync(path.join(prof, "cordis.patch.yml"), "utf8");
          if (/\n\s*-?\s*id:\s*system-prompt\b/.test("\n" + yml) || /^-\s*id:\s*system-prompt\b/m.test(yml)) {
            systemPromptKeys.push(ent.name);
          }
        } catch { /* 无 cordis.patch.yml */ }
      }
    }
    if (others.size === 0) pass("L4", "kernels", "没有别家内核抢主位", "profile 依赖里只有 dsh-purge");
    else warn("L4", "kernels", "没有别家内核抢主位", `同时装了 ${[...others].join("、")}；这些会各自注入 prompt 段`);
    if (systemPromptKeys.length === 0) pass("L4", "system-prompt", "没有 system-prompt 同键", "profile 覆盖层未声明");
    else warn("L4", "system-prompt", "没有 system-prompt 同键", `${systemPromptKeys.join("、")} 的 cordis.patch.yml 里有 - id: system-prompt，后加载者会整体替换`);
  } catch (e) {
    fail("L4", "kernels", "没有别家内核抢主位", e.message);
  }

  // 3) catalog 成本：$DSH_HOME/skills 有多少条、按 name+description（截 500）估算注入字符。
  try {
    const skillsDir = path.join(dshHome, "skills");
    let total = 0;
    let chars = 0;
    const prefixes = new Map();
    if (fs.existsSync(skillsDir)) {
      for (const ent of fs.readdirSync(skillsDir, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const md = path.join(skillsDir, ent.name, "SKILL.md");
        if (!fs.existsSync(md)) continue;
        total += 1;
        const fm = frontmatterOf(fs.readFileSync(md, "utf8"));
        chars += (fm.name || ent.name).length + Math.min(500, (fm.description || "").length);
        const key = ent.name.startsWith("abtsec-") ? "abtsec" : ent.name;
        if (key !== "abtsec") continue;
        prefixes.set(key, (prefixes.get(key) || 0) + 1);
      }
    }
    const approxTokens = Math.round(chars / 2.2);
    const abtsec = prefixes.get("abtsec") || 0;
    const detail = `${total} 条，catalog 约 ${chars} 字符 ≈ ${approxTokens} tokens`
      + (abtsec ? `（其中 abtsec ${abtsec} 条）` : "");
    if (chars > 40000) warn("L4", "catalog", "技能 catalog 体积", detail + "；每条会话都要背这份目录");
    else pass("L4", "catalog", "技能 catalog 体积", detail);
  } catch (e) {
    fail("L4", "catalog", "技能 catalog 体积", e.message);
  }

  // 4) 随包红队技能 vs 本机投放副本是否漂移（fill 模式只补缺、永不覆盖）。
  try {
    const srcDir = path.join(ROOT, "skills", "redteam");
    const dstDir = path.join(dshHome, "redteam", "skills");
    const drift = [];
    let total = 0;
    if (fs.existsSync(srcDir) && fs.existsSync(dstDir)) {
      for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
        // 源侧只有平铺 <id>.md（2026-12-10 起目录形态已清退）；投放侧仍兼容旧目录形态。
        if (!ent.isFile() || !ent.name.endsWith(".md")) continue;
        const src = path.join(srcDir, ent.name);
        const dstFlat = path.join(dstDir, ent.name);
        const dstDirForm = path.join(dstDir, ent.name.slice(0, -3), "SKILL.md");
        total += 1;
        const dst = fs.existsSync(dstFlat) ? dstFlat : (fs.existsSync(dstDirForm) ? dstDirForm : "");
        if (!dst) {
          drift.push(ent.name + "(缺)");
          continue;
        }
        if (normText(fs.readFileSync(src, "utf8")) !== normText(fs.readFileSync(dst, "utf8"))) drift.push(ent.name);
      }
    }
    if (!total) warn("L4", "redteam-drift", "随包技能与投放副本一致", "找不到 skills/redteam 或本机投放目录");
    else if (drift.length) warn("L4", "redteam-drift", "随包技能与投放副本一致", `${drift.length}/${total} 条不一致（${drift.slice(0, 4).join("、")}${drift.length > 4 ? "…" : ""}）；跑 /skills sync-redteam mirror 覆盖并备份`);
    else pass("L4", "redteam-drift", "随包技能与投放副本一致", `${total} 条逐字一致`);
  } catch (e) {
    fail("L4", "redteam-drift", "随包技能与投放副本一致", e.message);
  }

  // 5) 技能可用性汇总：只跑本机投放的红队技能，按 issue 类型计数，不逐条刷屏。
  try {
    const avail = await imp("lib/redteam/skill-availability.js");
    const dstDir = path.join(dshHome, "redteam", "skills");
    const kinds = new Map();
    let checked = 0;
    let duplicates = 0;
    // 投放目录里同一技能常同时存在目录形态 <id>/SKILL.md 与扁平形态 <id>.md，
    // 宿主实际只会加载其中一份（按技能根顺序择优，目录形态优先）。逐条 checkSkill
    // 会把同一技能的同一个缺口计两次 ⇒ 先按 name 去重，目录形态优先，与宿主口径一致。
    const entries = [];
    if (fs.existsSync(dstDir)) {
      for (const ent of fs.readdirSync(dstDir, { withFileTypes: true })) {
        const isDir = ent.isDirectory();
        const name = isDir ? ent.name : ent.name.replace(/\.md$/, "");
        if (!name) continue;
        const file = isDir ? path.join(dstDir, ent.name, "SKILL.md") : path.join(dstDir, ent.name);
        if (isDir && !fs.existsSync(file)) continue;
        entries.push({ name, file, isDir });
      }
    }
    const deduped = dedupeSkillEntries(entries);
    duplicates = deduped.duplicates;
    for (const { name, file } of deduped.unique) {
      let content = "";
      try { content = fs.readFileSync(file, "utf8"); } catch { continue; }
      const verdict = avail.checkSkill({ name, content, path: file, root: dstDir }, { env });
      checked += 1;
      for (const issue of verdict.issues || []) kinds.set(issue.kind, (kinds.get(issue.kind) || 0) + 1);
    }
    const list = [...kinds.entries()].map(([k, n]) => `${k} ${n}`).join("、");
    const blocking = ["tool-missing", "env-missing", "path-missing"].filter((k) => kinds.has(k));
    const dupNote = duplicates ? `（按名称去重 ${duplicates} 份重复形态）` : "";
    if (!checked) warn("L4", "skill-availability", "红队技能可用性", "没有可检查的投放副本");
    else if (blocking.length) warn("L4", "skill-availability", "红队技能可用性", `${checked} 条${dupNote}：${list}；缺工具/密钥/路径的技能需要先补齐环境`);
    else pass("L4", "skill-availability", "红队技能可用性", `${checked} 条${dupNote}${list ? "：" + list : "，无缺口"}`);
  } catch (e) {
    fail("L4", "skill-availability", "红队技能可用性", e.message);
  }
}

// ---------- 主流程 ----------
await layer0();
const ALL = await layer1();
const host = await layer2(ALL);
if (SMOKE) await layer3(host);
if (RUNTIME) await layer4();

const layers = ["L0", "L1", "L2", "L3", "L4"];
const summary = {};
for (const l of layers) {
  const group = checks.filter((c) => c.layer === l);
  summary[l] = {
    PASS: group.filter((c) => c.level === "PASS").length,
    WARN: group.filter((c) => c.level === "WARN").length,
    FAIL: group.filter((c) => c.level === "FAIL").length,
  };
}

if (JSON_OUT) {
  process.stdout.write(`${JSON.stringify({ dshTarget: pkg.dshTarget, summary, checks }, null, 2)}\n`);
} else {
  const title = {
    L0: "L0 安装诊断",
    L1: "L1 源码完整性",
    L2: "L2 宿主兼容性",
    L3: "L3 功能烟测",
    L4: "L4 本机运行面",
  };
  console.log(`dsh-purge doctor  (dshTarget ${pkg.dshTarget ?? "未声明"})\n`);
  for (const l of layers) {
    const group = checks.filter((c) => c.layer === l);
    if (!group.length) continue;
    const s = summary[l];
    console.log(`${title[l]}    PASS ${s.PASS}  WARN ${s.WARN}  FAIL ${s.FAIL}`);
    for (const c of group) {
      if (c.level === "PASS" && !VERBOSE) continue;
      const mark = c.level === "PASS" ? "✓" : c.level === "WARN" ? "!" : "✗";
      console.log(`  ${mark} ${c.title}${c.detail ? ` — ${c.detail}` : ""}`);
    }
    console.log("");
  }
  const totalFail = checks.filter((c) => c.level === "FAIL").length;
  const totalWarn = checks.filter((c) => c.level === "WARN").length;
  console.log(totalFail ? `结论：${totalFail} 项 FAIL，${totalWarn} 项 WARN` : `结论：全部通过${totalWarn ? `（${totalWarn} 项 WARN）` : ""}`);
}

process.exit(checks.some((c) => c.level === "FAIL") ? 1 : 0);
