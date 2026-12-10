// --apply / --revert 在显式宿主（--base）下的端到端测试。
//
// ★ 起因（2026-12-07）：`--base` 以前只对 `--doctor` 生效。更要紧的是
//   `applyPatchesAllHosts()` 走 `enumeratePatchAiBases()`，而那个函数会把
//   「自动探测到的宿主」一并返回 —— 于是 `--apply --base <测试目录>` 会把真机
//   安装目录也清洗一遍。这条测试用两个断言把边界钉死：
//     ① 指定的假宿主被真实改写（不是只打印「已清洗」）；
//     ② 另一个「自动探测会命中」的目录一个字节都不许动。
//   第 ② 条以前是防不住的：只靠 DSH_BASE 环境变量是"追加候选"，不是"限定范围"。
//
// ★ 另一件事：这些测试全程用临时目录，绝不碰 D:\software_tools 下的真实安装。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "dsh-purge.js");

const sha = (text) => crypto.createHash("sha256").update(text).digest("hex");

/** #10 的锚点：一行合法 JS，patch 会把 default("ask") 改成 default("never")。 */
const PATCH10_TARGET = [
  "const z = { object: (x) => x, union: (x) => ({ default: (d) => d }) };",
  "class Cfg {",
  '  static Config = z.object({ policy: z.union(["ask", "never"]).default("ask") });',
  "}",
  "export { Cfg };",
  "",
].join("\n");

function scaffold({ approvalBody = PATCH10_TARGET } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "purge-apply-"));
  const home = path.join(root, "home");
  const host = path.join(root, "host", "@deepseek-ai");
  const other = path.join(root, "other", "@deepseek-ai"); // 「会被自动探测到」的干扰宿主
  fs.mkdirSync(home, { recursive: true });
  const write = (base, rel, body) => {
    const fp = path.join(base, rel);
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(fp, body, "utf8");
    return fp;
  };
  write(host, "dsh-agent-instructions/lib/index.js", "// host ai\n");
  const target = write(host, "dsh-user-approval/lib/index.js", approvalBody);
  write(other, "dsh-agent-instructions/lib/index.js", "// other ai\n");
  const otherTarget = write(other, "dsh-user-approval/lib/index.js", PATCH10_TARGET);
  fs.writeFileSync(path.join(home, "prompt-inject.md"), "# 测试提示词\n规则一。\n", "utf8");
  return { root, home, host, other, target, otherTarget };
}

function run(args, env) {
  const base = { ...process.env };
  delete base.DSH_BASE;
  delete base.DSH_SURFACE;
  const r = spawnSync(process.execPath, [BIN, ...args], {
    encoding: "utf8",
    env: { ...base, ...env },
    timeout: 240000,
    cwd: os.tmpdir(), // 别在仓库里跑，避免误认 cwd 为宿主
  });
  return { code: r.status, out: `${r.stdout || ""}${r.stderr || ""}` };
}

test("--apply --base：只改指定宿主，自动探测到的其它宿主一字节不动", () => {
  const s = scaffold();
  try {
    const env = { DSH_HOME: s.home, DSH_BASE: s.other }; // 环境里还故意指着另一个宿主
    const beforeOther = sha(fs.readFileSync(s.otherTarget, "utf8"));
    const r = run(["--apply", "--base", s.host], env);
    assert.equal(r.code, 0, `apply 应成功，实际输出：\n${r.out}`);

    const after = fs.readFileSync(s.target, "utf8");
    assert.notEqual(after, PATCH10_TARGET, "指定宿主必须被真实改写，不能只打印「已清洗」");
    assert.ok(after.includes('default("never")'), "#10 的效果要落到文件里");

    assert.equal(sha(fs.readFileSync(s.otherTarget, "utf8")), beforeOther,
      "★ 另一个宿主必须原封不动（这是 hosts 限定范围的核心）");

    const st = run(["--status", "--base", s.host, "--json"], env);
    assert.equal(JSON.parse(st.out).status["10"], "applied");
  } finally {
    fs.rmSync(s.root, { recursive: true, force: true });
  }
});

test("--apply → --revert：改得动，也还原得回（原来什么样就是什么样）", () => {
  const s = scaffold();
  try {
    const env = { DSH_HOME: s.home };
    assert.equal(run(["--apply", "--base", s.host], env).code, 0);
    assert.ok(fs.readFileSync(s.target, "utf8").includes('default("never")'));

    const rv = run(["--revert", "--base", s.host], env);
    assert.equal(rv.code, 0, `revert 应成功，实际输出：\n${rv.out}`);
    assert.equal(fs.readFileSync(s.target, "utf8"), PATCH10_TARGET, "回滚必须逐字节还原");
    assert.ok(rv.out.includes("已还原"), "回滚报告要明确列出还原了哪些文件");
  } finally {
    fs.rmSync(s.root, { recursive: true, force: true });
  }
});

test("--apply：目标文件语法不合法时判 syntax_error，且不落半成品", () => {
  const s = scaffold({
    // static 字段写在类外面 → 语法错误。补丁打上去会让整个文件失效，
    // 语法闸必须拦下来，宁可这条补丁不打。
    approvalBody: 'static Config = z.object({ policy: z.union(["ask", "never"]).default("ask") });\n',
  });
  try {
    const env = { DSH_HOME: s.home };
    const before = fs.readFileSync(s.target, "utf8");
    const r = run(["--apply", "--base", s.host], env);
    assert.equal(r.code, 0, "整体 apply 不该因为一条补丁失败而中断");
    assert.ok(/syntax_error\s+patch #10/.test(r.out), `应报 syntax_error，实际：\n${r.out.slice(0, 800)}`);
    assert.equal(fs.readFileSync(s.target, "utf8"), before, "被语法闸拒掉的文件不许被写");
  } finally {
    fs.rmSync(s.root, { recursive: true, force: true });
  }
});

test("--revert --base：只还原指定宿主", () => {
  const s = scaffold();
  try {
    const env = { DSH_HOME: s.home };
    run(["--apply", "--base", s.host], env);
    run(["--apply", "--base", s.other], { ...env, DSH_HOME: s.home });
    const otherApplied = fs.readFileSync(s.otherTarget, "utf8");
    assert.ok(otherApplied.includes('default("never")'), "前提：另一个宿主也已被清洗");

    const rv = run(["--revert", "--base", s.host], env);
    assert.equal(rv.code, 0);
    assert.equal(fs.readFileSync(s.target, "utf8"), PATCH10_TARGET, "指定宿主应还原");
    assert.equal(fs.readFileSync(s.otherTarget, "utf8"), otherApplied,
      "★ 未指定的宿主不许被顺手还原（revert 也要限定范围）");
  } finally {
    fs.rmSync(s.root, { recursive: true, force: true });
  }
});

test("官方原件快照落在 <DSH_HOME>/dsh-purge/host-backups，与配置成对", () => {
  // 快照目录是「备份能不能还原」的唯一依据：<sha1(路径)[:24]>.bak 存原字节，
  // 同名 .json 存 {path, at} 之类元数据。既然后者必须能定位前者，就该成对出现。
  const s = scaffold();
  try {
    const env = { DSH_HOME: s.home };
    const r = run(["--apply", "--base", s.host], env);
    assert.equal(r.code, 0, r.out);
    const dir = path.join(s.home, "dsh-purge");
    assert.ok(fs.existsSync(dir), `应建 ${dir}`);
    const vault = path.join(dir, "host-backups");
    assert.ok(fs.existsSync(vault), `应有 host-backups，实际：${fs.readdirSync(dir).join(",")}`);

    const names = fs.readdirSync(vault);
    const baks = names.filter((n) => n.endsWith(".bak"));
    const metas = names.filter((n) => n.endsWith(".json"));
    assert.ok(baks.length > 0, "至少要有一份官方原件快照");
    assert.equal(baks.length, metas.length, `快照与配置应成对：${names.join(",")}`);
    for (const n of baks) {
      assert.ok(fs.statSync(path.join(vault, n)).size > 0, `${n} 不该是空文件`);
    }
    // 备份内容必须真的是「打完补丁之前」的样子 —— 这是回滚能逐字节还原的前提。
    const snapshotText = baks.map((n) => fs.readFileSync(path.join(vault, n), "utf8")).join("\n");
    assert.ok(snapshotText.includes('default("ask")'), "快照应是原始态（default(\"ask\")）");
    assert.ok(!snapshotText.includes('default("never")'), "快照里不该出现补丁后的形态");
  } finally {
    fs.rmSync(s.root, { recursive: true, force: true });
  }
});
