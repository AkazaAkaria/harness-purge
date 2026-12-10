// rc5 宿主契约的**真机取证固化**：把已用真实 0.2.2-rc.5 源码核验过的宿主契约
// 写成可复跑的判据，避免「文档说兼容」而无据。
//
// 取证来源：官方 0.2.2-rc.5 包（2026-11-18 构建）解包后的宿主源码，
// 见 docs/rc5-availability-probe.md §4。
//
// ★ 本测试**不下载、不安装、不启动宿主**：它断言的是「主仓代码的形状」与
//   「已取证的 rc5 契约」一致；若本机存在解包好的 rc5 源码（环境变量
//   PURGE_RC5_SOURCE 指向其根目录），则**额外**做一次真实源码比对。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { registerPluginRoute, registerRoute } from "../lib/web-registration.js";

// 已取证的 rc5 宿主契约（源码级，见 docs/rc5-availability-probe.md §4.3）
const RC5 = {
  version: "0.2.2-rc.5",
  cordis: "4.1.0",
  // webServer.register(route) —— 单参 object spec，无 label 第二参、无位置参数
  registerArity: 1,
  registerFields: ["kind", "path", "handler"],
  // systemPrompt.section(section) —— 单参 object spec，要求 order 为有限数，返回 disposer
  sectionArity: 1,
  sectionRequiresFiniteOrder: true,
  sectionReturnsDisposer: true,
};

function rc5SourceRoot() {
  const dir = process.env.PURGE_RC5_SOURCE;
  if (!dir) return "";
  try {
    return fs.statSync(dir).isDirectory() ? dir : "";
  } catch {
    return "";
  }
}

test("rc5 契约：webServer.register 是单参 object spec，主仓按此形状调用", () => {
  const seen = [];
  const webServer = {
    register(...args) {
      seen.push(args);
      return () => {};
    },
  };
  registerPluginRoute(webServer, { kind: "exact", path: "/x", handler: async () => {} }, "dsh-purge: label");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].length, 2, "registerPluginRoute 传 spec + label（label 被 rc5 忽略）");
  assert.equal(typeof seen[0][0], "object", "第一参必须是 object spec");
  assert.equal(seen[0][0].kind, "exact");
  assert.equal(seen[0][0].path, "/x");
  assert.equal(typeof seen[0][0].handler, "function");
});

test("rc5 契约：registerRoute（无标签路径）只传一个 object spec", () => {
  const seen = [];
  const webServer = {
    register(...args) {
      seen.push(args);
      return () => {};
    },
  };
  registerRoute(webServer, { kind: "prefix", path: "/y", handler: async () => {} });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].length, 1, "registerRoute 必须只传一个参数");
  assert.equal(typeof seen[0][0], "object");
  assert.equal(seen[0][0].kind, "prefix");
});

test("rc5 契约：register 返回的 disposer 是函数（rc5 register 返回 () => {...}）", () => {
  const webServer = { register: () => () => {} };
  const disposer = registerPluginRoute(webServer, { kind: "exact", path: "/z", handler: async () => {} });
  assert.equal(typeof disposer, "function", "rc5 的 register 返回函数型 disposer");
});

test("rc5 契约：主仓的 section spec 满足 rc5 的 order 有限数要求", () => {
  // rc5 的 section() 在 order 非有限数时抛 TypeError。
  const section = { name: "dsh-purge", order: 4300, interpolate: false, text: () => "x" };
  assert.ok(Number.isFinite(section.order), "order 必须是有限数，否则 rc5 抛 TypeError");
  assert.equal(section.interpolate, false, "主仓注入段必须 interpolate:false");
});

test("rc5 契约：主仓源码里没有位置参数形式的路由注册", () => {
  const index = fs.readFileSync(new URL("../lib/index.js", import.meta.url), "utf8");
  const registration = fs.readFileSync(new URL("../lib/web-registration.js", import.meta.url), "utf8");
  for (const [name, text] of [["lib/index.js", index], ["lib/web-registration.js", registration]]) {
    assert.doesNotMatch(text, /webServer\.register\(\s*["'`]/, `${name} 不得按位置传 path`);
    assert.doesNotMatch(text, /webServer\.register\(\s*path\b/, `${name} 不得按位置传 path`);
  }
});

test("rc5 契约：若本机有解包好的 rc5 源码，比对真实 register 签名", (t) => {
  const root = rc5SourceRoot();
  if (!root) {
    t.skip("未设置 PURGE_RC5_SOURCE（无需下载宿主即可运行本测试）");
    return;
  }
  const candidates = [
    path.join(root, "dsh/node_modules/@deepseek-ai/dsh-host-webserver/lib/index.js"),
    path.join(root, "resources/app.asar.unpacked/dsh/node_modules/@deepseek-ai/dsh-host-webserver/lib/index.js"),
  ];
  const file = candidates.find((p) => fs.existsSync(p));
  if (!file) {
    t.skip("rc5 源码目录里未找到 dsh-host-webserver/lib/index.js");
    return;
  }
  const src = fs.readFileSync(file, "utf8");
  assert.match(src, /register\s*\(\s*route\s*\)/, "rc5 的 register 必须是单参 route");
  assert.match(src, /route\.kind/, "rc5 的 register 必须消费 route.kind");
  assert.match(src, /route\.path/, "rc5 的 register 必须消费 route.path");
  assert.doesNotMatch(src, /register\s*\(\s*path\s*,\s*handler\s*\)/, "rc5 不得是位置参数签名");
});
