// CLI 参数面与退出码的回归测试。
//
// ★ 起因（2026-12-07）：1.1.71 的 CLI 有两处「文档说一套、实现做一套」：
//     ① `--base` 只对 `--doctor` 生效，`--status / --apply / --revert` 一律不认 ——
//        同一个目录 `--doctor --base <dir>` 能跑通，`--status --base <dir>` 却报
//        「插件根未找到」，用户会怀疑自己路径写错了；
//     ② 所有子命令一律 exit 0 —— CI 里「全部就位」和「差 12 条」长得一模一样。
//   这里把新的口径钉死：--base 全局生效、退出码 0/1/2 有语义、--status 也认 --json。
//
// ★ 测试策略：全部用**假宿主**（临时目录里造 dsh-agent-instructions/lib），
//   绝不碰真实安装目录 —— 覆盖 --status 的读路径足够，写路径（--apply）另测。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "dsh-purge.js");
const PKG = JSON.parse(fs.readFileSync(path.join(path.dirname(BIN), "..", "package.json"), "utf8"));

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "purge-cli-"));
  const home = path.join(root, "home");
  const host = path.join(root, "host", "@deepseek-ai");
  fs.mkdirSync(path.join(host, "dsh-agent-instructions", "lib"), { recursive: true });
  fs.writeFileSync(path.join(host, "dsh-agent-instructions", "lib", "index.js"), "const A = 1;\n", "utf8");
  fs.mkdirSync(home, { recursive: true });
  return { root, home, host };
}

function run(args, env = {}) {
  const base = { ...process.env };
  // 关键：把真实环境里的宿主指向清掉，避免测试读到开发者本机的安装目录。
  delete base.DSH_BASE;
  delete base.DSH_SURFACE;
  const r = spawnSync(process.execPath, [BIN, ...args], {
    encoding: "utf8",
    env: { ...base, ...env },
    timeout: 120000,
  });
  return { code: r.status, out: `${r.stdout || ""}${r.stderr || ""}` };
}

test("--help：列出 --base / --metrics / --json 与三档退出码", () => {
  const r = run(["--help"]);
  assert.equal(r.code, 0);
  for (const needle of ["--status", "--apply", "--doctor", "--metrics", "--base <dir>", "--json", "退出码"]) {
    assert.ok(r.out.includes(needle), `帮助里应有 ${needle}`);
  }
});

test("--status --base <假宿主>：认 --base，且口径为「有缺口」而不是「找不到宿主」", () => {
  const s = sandbox();
  try {
    const r = run(["--status", "--base", s.host], { DSH_HOME: s.home });
    // 假宿主里绝大多数目标文件都不存在 → 一定有缺口 → exit 1（不是 2，也不是 0）
    assert.equal(r.code, 1, `实际输出：\n${r.out}`);
    assert.ok(r.out.includes("explicit"), "surface 行应标注 ai_base_source=explicit");
    assert.ok(r.out.includes("插件根 / root"), "应打出插件根");
    assert.equal(r.out.includes("没定位到宿主"), false, "给了 --base 就不该说找不到宿主");
  } finally {
    fs.rmSync(s.root, { recursive: true, force: true });
  }
});

test("--status --base <坏路径>：exit 2，并说清缺什么", () => {
  const s = sandbox();
  try {
    const bad = path.join(s.root, "nope");
    const r = run(["--status", "--base", bad], { DSH_HOME: s.home });
    assert.equal(r.code, 2);
    assert.ok(r.out.includes("[ERROR]"));
    assert.ok(r.out.includes("dsh-agent-instructions"));
  } finally {
    fs.rmSync(s.root, { recursive: true, force: true });
  }
});

test("--status --base <回滚基线目录>：exit 2，绝不写 DSH_BASE 放行", () => {
  const s = sandbox();
  try {
    const backup = path.join(s.root, "purge-revert-backup", "dsh-agent-instructions", "lib");
    fs.mkdirSync(backup, { recursive: true });
    const r = run(["--status", "--base", path.join(s.root, "purge-revert-backup")], { DSH_HOME: s.home });
    assert.equal(r.code, 2);
    assert.ok(r.out.includes("purge-revert-backup"));
  } finally {
    fs.rmSync(s.root, { recursive: true, force: true });
  }
});

test("--status --json：机器可读，字段齐全且 gap 与退出码一致", () => {
  const s = sandbox();
  try {
    // ★ 2026-12-09：surface 必须钉死。detectSurface 是进程级判定（DSH_SURFACE → argv →
    //   exe/路径特征），测试进程的 node.exe 从哪解析、路径长什么样都能翻转结果 ——
    //   12-08 基线时 node 恰好带桌面路径特征判成 desktop，12-09 豆包沙箱基座更换后
    //   翻成 web。本用例测的是「机器可读 + gap/退出码一致」，surface 本身不该是变量。
    const r = run(["--status", "--json", "--base", s.host], { DSH_HOME: s.home, DSH_SURFACE: "desktop" });
    const doc = JSON.parse(r.out);
    assert.equal(doc.surface, "desktop");
    assert.equal(doc.ai_base_source, "explicit");
    assert.equal(doc.plugin_version, PKG.version, "版本号必须来自 package.json，不许写死");
    assert.equal(doc.patches.total_table, 95);
    assert.ok(doc.patches.total <= 95 && doc.patches.total > 0);
    assert.equal(typeof doc.patches.gap, "number");
    for (const k of ["applied", "pending", "drifted", "unknown", "partial", "unmatched", "missing_file", "na", "ready"]) {
      assert.equal(typeof doc.patches[k], "number", `缺少计数字段 ${k}`);
    }
    assert.equal(typeof doc.status, "object");
    assert.equal(doc.ok, doc.patches.gap === 0);
    assert.equal(doc.exit_code, doc.patches.gap === 0 ? 0 : 1);
    assert.equal(r.code, doc.exit_code);
  } finally {
    fs.rmSync(s.root, { recursive: true, force: true });
  }
});

test("--metrics：空环境给「最近没有数据」+ 指向真实文件路径，exit 0", () => {
  const s = sandbox();
  try {
    const json = run(["--metrics", "--json"], { DSH_HOME: s.home });
    assert.equal(json.code, 0);
    const doc = JSON.parse(json.out);
    assert.equal(doc.total, 0);
    assert.equal(typeof doc.byKind, "object");

    const text = run(["--metrics"], { DSH_HOME: s.home });
    assert.equal(text.code, 0);
    assert.ok(text.out.includes("最近没有数据"));
    assert.ok(text.out.includes(path.join(s.home, "dsh-purge", "metrics.jsonl")), "应打印指标文件绝对路径");
  } finally {
    fs.rmSync(s.root, { recursive: true, force: true });
  }
});

test("--metrics：有数据时数字与 summarize 一致（走同一条口径）", () => {
  const s = sandbox();
  try {
    const file = path.join(s.home, "dsh-purge", "metrics.jsonl");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const at = new Date().toISOString();
    fs.writeFileSync(file, [
      { at, kind: "inject", family: "deepseek", mode: "full", bytes: 2048 },
      { at, kind: "refusal" },
    ].map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");

    const r = run(["--metrics", "--json"], { DSH_HOME: s.home });
    assert.equal(r.code, 0);
    const doc = JSON.parse(r.out);
    assert.equal(doc.total, 2);
    assert.equal(doc.injectCount, 1);
    assert.equal(doc.avgInjectBytes, 2048);
    assert.equal(doc.refusalSignals, 1);
  } finally {
    fs.rmSync(s.root, { recursive: true, force: true });
  }
});

test("DSH_BASE 环境变量：--base 未给时生效，且 --base 优先级更高", () => {
  const a = sandbox();
  const b = sandbox();
  try {
    const viaEnv = run(["--status", "--json"], { DSH_HOME: a.home, DSH_BASE: a.host });
    assert.equal(JSON.parse(viaEnv.out).ai_base, path.normalize(a.host));

    const viaArg = run(["--status", "--json", "--base", b.host], { DSH_HOME: a.home, DSH_BASE: a.host });
    assert.equal(JSON.parse(viaArg.out).ai_base, path.normalize(b.host), "--base 必须压过 DSH_BASE");
  } finally {
    fs.rmSync(a.root, { recursive: true, force: true });
    fs.rmSync(b.root, { recursive: true, force: true });
  }
});
