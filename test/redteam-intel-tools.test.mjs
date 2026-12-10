// 漏洞情报工具的接入测试：**真的把 tools.js 载进来、真的跑 apply(ctx)、真的调工具**。
//
// 为什么这么绕：本机解析不到 `@deepseek-ai/dsh-tools`（宿主包不在开发机上），
// 而 tools.js 在模块顶层就要 loadDefineTool()，解析不到就直接抛。
// 所以这里在临时 DSH_HOME 里搭一个**最小假宿主包**，让模块能导入 ——
// 假的是「工具定义器」，真的是「注册流程 + 参数契约 + 执行分支」。
//
// ★ 全程不联网：情报层在 REDTEAM_KEV=0 / offline 下必须仍然给出结构化结果，
//   这正是「离线机器照常开工」这条纪律的判据。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** 搭一个能让 `loadDefineTool` 解析到的最小宿主包。 */
function fakeHostHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "purge-intel-tools-"));
  const nm = path.join(home, "profiles", "web", "node_modules", "@deepseek-ai");
  fs.mkdirSync(path.join(nm, "dsh"), { recursive: true });
  fs.mkdirSync(path.join(nm, "dsh-tools"), { recursive: true });
  fs.writeFileSync(
    path.join(nm, "dsh", "package.json"),
    JSON.stringify({ name: "@deepseek-ai/dsh", version: "0.0.0" }),
    "utf8",
  );
  const toolsDir = path.join(nm, "dsh-tools");
  fs.writeFileSync(
    path.join(toolsDir, "package.json"),
    JSON.stringify({ name: "@deepseek-ai/dsh-tools", version: "0.0.0", main: "index.js" }),
    "utf8",
  );
  /* 假宿主只提供「把工具定义原样返回」这一件事 —— 真宿主也只是包装一层。 */
  fs.writeFileSync(
    path.join(toolsDir, "index.js"),
    "export function defineTool(spec) { return spec }\n"
    + "export default { defineTool }\n",
    "utf8",
  );
  return home;
}

/** 捕获注册的工具。 */
function fakeCtx(store) {
  const registered = new Map();
  const ctx = {
    redteam: store,
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    tools: {
      register(spec) {
        registered.set(spec.name, spec);
        return { dispose() {} };
      },
    },
    effect(fn) {
      const disposer = fn();
      if (typeof disposer === "function") ctx.__disposers.push(disposer);
    },
    on() {
      return () => {};
    },
    __disposers: [],
  };
  ctx.__registered = registered;
  return ctx;
}

/** 最小可用 store：情报工具只需要 root。 */
function fakeStore(root) {
  return {
    root,
    openEngagement() { throw new Error("not needed"); },
    listEngagements() { return []; },
    stats() { return {}; },
    templateStats() { return { dir: null, total: 0, cve: 0 }; },
    rebuildTemplateIndex() { return { dir: null, total: 0, cve: 0, rebuilt: true }; },
  };
}

/** 载入 tools.js（必须在设好 DSH_HOME 之后）。 */
async function loadToolsModule() {
  const home = fakeHostHome();
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const mod = await import("../lib/redteam/tools.js");
    return { mod, home };
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
  }
}

test("工具注册：redteam_intel_lookup / redteam_intel_refresh 都在，参数契约完整", { concurrency: false }, async () => {
  const { mod, home } = await loadToolsModule();
  try {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "purge-intel-store-"));
    const ctx = fakeCtx(fakeStore(root));
    mod.apply(ctx);

    const lookup = ctx.__registered.get("redteam_intel_lookup");
    const refresh = ctx.__registered.get("redteam_intel_refresh");
    assert.ok(lookup, "redteam_intel_lookup 必须注册");
    assert.ok(refresh, "redteam_intel_refresh 必须注册");

    assert.equal(lookup.parameters.cves.required, true, "cves 是必填");
    assert.ok(lookup.parameters.offline, "要有 offline 开关（离线机器也能用）");
    assert.ok(lookup.description.includes("KEV"), "描述里要点明 KEV 在野利用信号，模型才知道何时用");
    assert.ok(refresh.parameters.cves, "刷新工具要能顺带预热指定 CVE");
    assert.ok(refresh.parameters.force, "刷新工具要有 force（忽略新鲜度）");

    fs.rmSync(root, { recursive: true, force: true });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("离线执行：offline=true 时不发请求，仍返回结构化结果", { concurrency: false }, async () => {
  const { mod, home } = await loadToolsModule();
  const previousKev = process.env.REDTEAM_KEV;
  try {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "purge-intel-store-"));
    const ctx = fakeCtx(fakeStore(root));
    mod.apply(ctx);
    const lookup = ctx.__registered.get("redteam_intel_lookup");

    const raw = await lookup.execute({ cves: "CVE-2021-44228", offline: true }, {});
    const out = JSON.parse(raw);
    assert.equal(out.ok, true, "离线不是错误，要给结构化结果");
    assert.equal(out.requested, 1);
    assert.equal(out.items.length, 1);
    assert.equal(out.items[0].cve, "CVE-2021-44228");
    assert.equal(out.items[0].found, false, "没有底库也没有缓存 ⇒ 查不到，如实报 false");
    assert.match(String(out.items[0].note), /没有这条记录/);

    fs.rmSync(root, { recursive: true, force: true });
  } finally {
    if (previousKev === undefined) delete process.env.REDTEAM_KEV;
    else process.env.REDTEAM_KEV = previousKev;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("公告层关闭（REDTEAM_KEV=0）：刷新工具跳过且不联网，仍给出状态", { concurrency: false }, async () => {
  const { mod, home } = await loadToolsModule();
  const previousKev = process.env.REDTEAM_KEV;
  try {
    process.env.REDTEAM_KEV = "0";
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "purge-intel-store-"));
    const ctx = fakeCtx(fakeStore(root));
    mod.apply(ctx);
    const refresh = ctx.__registered.get("redteam_intel_refresh");

    const raw = await refresh.execute({}, {});
    const out = JSON.parse(raw);
    assert.equal(out.ok, true);
    assert.equal(out.kev.action, "skipped");
    assert.equal(out.kev.reason, "disabled");
    assert.equal(out.status.kev.enabled, false, "状态里要如实说公告层已关");
    assert.equal(out.status.layers.kev, false);

    fs.rmSync(root, { recursive: true, force: true });
  } finally {
    if (previousKev === undefined) delete process.env.REDTEAM_KEV;
    else process.env.REDTEAM_KEV = previousKev;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("数据根不可用：工具如实报 no-root，不静默返回空成功", { concurrency: false }, async () => {
  const { mod, home } = await loadToolsModule();
  try {
    const ctx = fakeCtx(fakeStore(""));
    mod.apply(ctx);
    const lookup = ctx.__registered.get("redteam_intel_lookup");
    const raw = await lookup.execute({ cves: "CVE-2021-44228" }, {});
    const out = JSON.parse(raw);
    assert.equal(out.ok, false);
    assert.equal(out.error, "no-root");
    fs.rmSync(home, { recursive: true, force: true });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("模板保鲜工具：已注册，action 只有 status/refresh 两个取值", { concurrency: false }, async () => {
  const { mod, home } = await loadToolsModule();
  try {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "purge-intel-store-"));
    const ctx = fakeCtx(fakeStore(root));
    mod.apply(ctx);
    const tool = ctx.__registered.get("redteam_template_refresh");
    assert.ok(tool, "redteam_template_refresh 必须注册");
    assert.deepEqual(tool.parameters.action.enum, ["status", "refresh"]);
    fs.rmSync(root, { recursive: true, force: true });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("模板保鲜工具：status 如实报索引状态；refresh 只重建索引", { concurrency: false }, async () => {
  const { mod, home } = await loadToolsModule();
  try {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "purge-intel-store-"));
    const ctx = fakeCtx(fakeStore(root));
    mod.apply(ctx);
    const tool = ctx.__registered.get("redteam_template_refresh");

    const statusRaw = await tool.execute({ action: "status" }, {});
    const status = JSON.parse(statusRaw);
    assert.equal(status.ok, true);
    assert.equal(status.action, "status");
    assert.ok(status.freshness, "status 必须带上索引新鲜度判据");
    assert.equal(typeof status.freshness.index_usable, "boolean");

    const refreshRaw = await tool.execute({ action: "refresh" }, {});
    const refreshed = JSON.parse(refreshRaw);
    assert.equal(refreshed.ok, true);
    assert.equal(refreshed.action, "refresh");
    assert.equal(refreshed.stats.rebuilt, true, "要真的重建索引");
    assert.match(String(refreshed.note), /没有下载|没有替换/, "要说清楚只重建索引、不动模板目录");
    fs.rmSync(root, { recursive: true, force: true });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
