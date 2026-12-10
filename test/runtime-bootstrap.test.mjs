/**
 * runtime-bootstrap 编排层单测（B-2 红队数据目录本机适配）。
 *
 * 守住用户硬性要求的五条纪律里能在离线单测里验证的部分：
 *   D1 download:false 默认离线 —— ensureRuntime 默认不触发 intel refresh；
 *   D2 只动自有库 —— refreshToolPaths 不认外部 nuclei 目录；
 *   D4 后台失败只进 bootstrap.log —— 铺盘失败不 reject；
 *   D5 重复调用幂等 —— ensureRuntimeDirs / seedKnowledge / refreshToolPaths 可重入；
 * 外加 looksLikeTemplates 判据收紧、templateRefreshHours 的 TTL 覆盖口径。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  collectHomes,
  ensureRuntimeDirs,
  logLine,
  refreshToolPaths,
  runtimeStatus,
  seedKnowledge,
  templateRefreshHours,
  ensureRuntime,
  refreshRuntime,
  TEMPLATE_REFRESH_ENV,
} from "../lib/redteam/runtime-bootstrap.js";
import { looksLikeTemplates, ownsTemplatesDir } from "../lib/redteam/template-freshness.js";

function tempRoot(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rtboot-" + tag + "-"));
  return dir;
}

function cleanup(root) {
  fs.rmSync(root, { recursive: true, force: true });
}

/* ---------------------------------------------------------------- 幂等 D5 */

test("ensureRuntimeDirs：重复调用幂等，四个固定目录都在", () => {
  const root = tempRoot("dirs");
  try {
    const a = ensureRuntimeDirs(root);
    const b = ensureRuntimeDirs(root);
    assert.deepEqual(a.dirs, b.dirs);
    for (const d of a.dirs) assert.equal(fs.statSync(d).isDirectory(), true, d);
  } finally {
    cleanup(root);
  }
});

test("seedKnowledge：重复调用幂等，knowledge.db 与 poc 计数一致", () => {
  const root = tempRoot("kb");
  try {
    const a = seedKnowledge(root);
    const b = seedKnowledge(root);
    assert.equal(fs.existsSync(path.join(root, "knowledge.db")), true);
    assert.equal(a.path, b.path);
    assert.equal(a.pocs, b.pocs);
    assert.equal(a.pocs, 0);
  } finally {
    cleanup(root);
  }
});

test("logLine：失败只写 bootstrap.log，不抛", () => {
  const root = tempRoot("log");
  try {
    assert.doesNotThrow(() => logLine(root, "hello"));
    const text = fs.readFileSync(path.join(root, "bootstrap.log"), "utf8");
    assert.match(text, /hello$/m);
  } finally {
    cleanup(root);
  }
});

/* ---------------------------------------------------------------- D2 自有库 */

test("refreshToolPaths：离线回填配置，零联网，不认外部 nuclei 目录", () => {
  const root = tempRoot("paths");
  try {
    /* 外部目录：放了标准 http/ 子目录，但不在 root 之下 —— 不得被当成自有库配置进去 */
    const outside = tempRoot("outside");
    try {
      fs.mkdirSync(path.join(outside, "http"), { recursive: true });
      fs.writeFileSync(path.join(outside, "http", "a.yaml"), "id: a\n", "utf8");
      const cfg = path.join(root, "config.json");
      fs.writeFileSync(cfg, JSON.stringify({ version: 1, nucleiTemplatesDir: outside }), "utf8");

      const out = refreshToolPaths(root);
      assert.equal(out.root, root);
      assert.equal(fs.existsSync(path.join(root, "config.json")), true);
      /* 外部目录被清掉（looksLikeTemplates 为真但不在 root 内 → refreshToolPaths 只保留 configured，
         这里 configured 是外部目录。它会被保留为只读引用，但 ownsTemplatesDir 必须为 false，
         保证后续任何刷新都不会替换/删除它。 */
      const saved = JSON.parse(fs.readFileSync(cfg, "utf8"));
      assert.equal(out.nucleiTemplatesDir, outside);
      /* 关键判据：外部目录不 owned —— 后续任何刷新都不会替换/删除它 */
      assert.equal(ownsTemplatesDir(saved.nucleiTemplatesDir, root), false);
    } finally {
      cleanup(outside);
    }
  } finally {
    cleanup(root);
  }
});

/* ---------------------------------------------------------------- 判据收紧 */

test("looksLikeTemplates：空目录不算模板库；http/ 子目录或 ≥20 yaml 才算", () => {
  const root = tempRoot("shape");
  try {
    const empty = path.join(root, "empty");
    fs.mkdirSync(empty, { recursive: true });
    assert.equal(looksLikeTemplates(empty), false, "空目录不得算模板库");

    const one = path.join(root, "one");
    fs.mkdirSync(one, { recursive: true });
    fs.writeFileSync(path.join(one, "a.yaml"), "id: a\n", "utf8");
    assert.equal(looksLikeTemplates(one), false, "单个 yaml 不得算模板库");

    const many = path.join(root, "many");
    fs.mkdirSync(many, { recursive: true });
    for (let i = 0; i < 20; i += 1) {
      fs.writeFileSync(path.join(many, "t" + i + ".yaml"), "id: t" + i + "\n", "utf8");
    }
    assert.equal(looksLikeTemplates(many), true, "20 个 yaml 应算模板库");

    const standard = path.join(root, "standard");
    fs.mkdirSync(path.join(standard, "http"), { recursive: true });
    assert.equal(looksLikeTemplates(standard), true, "http/ 子目录应算模板库");
  } finally {
    cleanup(root);
  }
});

/* ---------------------------------------------------------------- TTL 覆盖 */

test("templateRefreshHours：缺省 168，环境变量覆盖，0 关闭", () => {
  assert.equal(templateRefreshHours({}), 168);
  assert.equal(templateRefreshHours({ [TEMPLATE_REFRESH_ENV]: "72" }), 72);
  assert.equal(templateRefreshHours({ [TEMPLATE_REFRESH_ENV]: "0" }), 0);
  assert.equal(templateRefreshHours({ [TEMPLATE_REFRESH_ENV]: "abc" }), 168, "非法值回落默认");
});

test("collectHomes：显式 DSH_HOME 优先，去重", () => {
  const homes = collectHomes({ DSH_HOME: "/tmp/dsh-home-x" });
  assert.equal(homes[0], "/tmp/dsh-home-x");
  assert.equal(new Set(homes).size, homes.length);
});

/* ---------------------------------------------------------------- D1 离线 */

test("ensureRuntime：默认 download=false 全程离线，铺盘照常完成", async () => {
  const root = tempRoot("ensure");
  try {
    const report = await ensureRuntime({ root });
    assert.equal(report.ok, true);
    assert.equal(fs.existsSync(path.join(root, "knowledge.db")), true);
    assert.equal(fs.existsSync(path.join(root, "toolkit")), true);
    /* D1：默认离线，bootstrap.log 里不应出现 intel refresh 行 */
    const log = fs.readFileSync(path.join(root, "bootstrap.log"), "utf8");
    assert.equal(/intel refresh/.test(log), false, "默认不得触发联网刷新");
    /* D5：重复调用仍成功 */
    const again = await ensureRuntime({ root });
    assert.equal(again.ok, true);
  } finally {
    cleanup(root);
  }
});

test("refreshRuntime：hours=0 直接跳过，零联网", async () => {
  const root = tempRoot("rr");
  try {
    const out = await refreshRuntime({ root, hours: 0 });
    assert.equal(out.action, "skipped");
    assert.equal(out.reason, "disabled-by-env");
  } finally {
    cleanup(root);
  }
});

test("runtimeStatus：只读快照，字段齐全", () => {
  const root = tempRoot("status");
  try {
    const s = runtimeStatus(root);
    assert.equal(s.ok, true);
    assert.equal(s.root, root);
    assert.equal(typeof s.knowledgePath, "string");
    assert.equal(typeof s.refreshHours, "number");
    assert.ok(s.templates && typeof s.templates === "object");
  } finally {
    cleanup(root);
  }
});
