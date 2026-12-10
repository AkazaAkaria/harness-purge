// rc1–rc5 兼容矩阵 fixture：用假宿主覆盖 dsh-purge 依赖的 Cordis 兼容分支。
//
// 来源：F:\Source\Open-Skills\HuaLuonb-dsh-purge-unsafe\test\compat-matrix.mjs
//       （吸收 makeCtx / 假宿主构造的测试方法；断言对象按 dsh-purge 实际使用的
//        section spec 与 webServer.register 形状重写。）
//
// ★ 签名判据的由来（本文件最重要的一条纪律）：
//   dsh-purge 的真实路由注册形态是 **object spec + 可选 label 第二参**
//   （见 lib/index.js 的 registerPluginRoute：register({...spec, handler}, label)）。
//   HuaLuonb 的 compat.js 里那三签名降级链 {kind,path,handler} → {path,handler}
//   → (path,handler) 是**兜底探测**，不是任何宿主版本的既定特性；把兜底当特性
//   会凭空造出一个"rc4/rc5 改成位置参数"的假结论。
//   ⇒ 本文件对 rc3/rc4/rc5 一律断言 object spec；label 允许缺席。
//
// ★ 本文件**加载主仓真实注册代码**（lib/web-registration.js 的 registerPluginRoute），
//   而不是手工拿假宿主调一遍 —— 手工调只能验证 fixture 自己，验证不了主仓。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { registerPluginRoute, registerRoute } from "../lib/web-registration.js";

const RC_VERSIONS = { 1: "0.2.0-rc.1", 2: "0.2.0-rc.2", 3: "0.2.2-rc.3", 4: "0.2.2-rc.4", 5: "0.2.2-rc.5" };
// rc≥3：object spec（label 可选）。rc1/rc2：object spec 但无 kind 字段。
const WEB_SIGNATURE = { 1: "object-path-handler", 2: "object-path-handler", 3: "object-kind-label", 4: "object-kind-label", 5: "object-kind-label" };

function makeWebServer(rc, sink) {
  const routes = [];
  return {
    routes,
    register(...args) {
      sink.push({ api: "webServer.register", args: args.length });
      // ★ 全部版本都是 object spec；rc≥3 允许第二参 label，rc1/rc2 不允许。
      const [spec, label] = args;
      assert.ok(spec && typeof spec === "object", "webServer.register 第一参必须是 object spec");
      assert.equal(typeof spec.path, "string");
      assert.equal(typeof spec.handler, "function");
      if (rc <= 2) {
        assert.equal(spec.kind, undefined, "rc1/rc2 的 spec 不带 kind");
      } else {
        assert.ok(["exact", "prefix"].includes(spec.kind), "rc3+ 的 spec.kind 必须是 exact/prefix");
        if (args.length >= 2) {
          assert.equal(typeof label, "string", "rc3+ 第二参 label 必须是字符串");
        }
      }
      routes.push({ path: spec.path, signature: WEB_SIGNATURE[rc], hasLabel: args.length >= 2 });
      return () => {};
    },
  };
}

function makeCtx(rc) {
  const sink = [];
  const sections = [];
  const webServer = makeWebServer(rc, sink);
  const systemPrompt = {
    section(spec) {
      sink.push({ api: "systemPrompt.section" });
      assert.equal(typeof spec.name, "string");
      assert.equal(spec.interpolate, false, "dsh-purge 注入段必须 interpolate:false");
      if (rc <= 2) {
        assert.equal(typeof spec.text, "string", "rc1/rc2 只收字符串 text；函数 text 需降级");
        sections.push(spec);
        return undefined;
      }
      assert.equal(typeof spec.text, "function", "rc3+ 支持函数 text 动态注入");
      sections.push({ ...spec, text: spec.text() });
      return rc >= 4 ? () => {} : undefined;
    },
  };
  if (rc >= 3) {
    systemPrompt.context = function context(spec) {
      sink.push({ api: "systemPrompt.context" });
      assert.equal(typeof spec.name, "string");
      return rc >= 4 ? () => {} : undefined;
    };
  }
  return { ctx: { host: { version: RC_VERSIONS[rc] }, systemPrompt, webServer }, sink, sections, webServer };
}

test("rc1–rc5：主仓真实注册代码在各宿主版本下都走 object spec", () => {
  for (const rc of [1, 2, 3, 4, 5]) {
    const fake = makeCtx(rc);
    assert.equal(fake.ctx.host.version, RC_VERSIONS[rc]);

    // ★ 跑主仓真实代码：registerPluginRoute 是 dsh-purge 实际用的注册路径。
    const label = `dsh-purge: test rc${rc}`;
    const handler = async () => {};
    const dispose = registerPluginRoute(
      fake.ctx.webServer,
      { kind: rc <= 2 ? undefined : "exact", path: "/dsh-purge/status", handler },
      label,
    );
    assert.equal(fake.webServer.routes.length, 1);
    assert.equal(fake.webServer.routes[0].signature, WEB_SIGNATURE[rc]);
    assert.equal(typeof dispose, "function", "主仓 routeDisposers 只收函数型 disposer");
  }
});

test("rc1–rc5：registerRoute（无 label 路径）同样只传 object spec", () => {
  for (const rc of [1, 2, 3, 4, 5]) {
    const fake = makeCtx(rc);
    const handler = async () => {};
    const dispose = registerRoute(fake.ctx.webServer, {
      kind: rc <= 2 ? undefined : "exact",
      path: "/dsh-purge/skills",
      handler,
    });
    assert.equal(fake.webServer.routes.length, 1);
    assert.equal(fake.webServer.routes[0].signature, WEB_SIGNATURE[rc]);
    assert.equal(fake.webServer.routes[0].hasLabel, false, "registerRoute 不传 label");
    assert.equal(typeof dispose, "function");
  }
});

test("rc3+：registerPluginRoute 传的 label 能被宿主收到", () => {
  for (const rc of [3, 4, 5]) {
    const fake = makeCtx(rc);
    let seenLabel;
    const webServer = {
      register(spec, label) {
        seenLabel = label;
        return () => {};
      },
    };
    registerPluginRoute(webServer, { kind: "exact", path: "/x", handler: async () => {} }, "dsh-purge: probe");
    assert.equal(seenLabel, "dsh-purge: probe", "label 必须原样透传给宿主");
  }
});

test("源码层不写死版本，兼容分支由宿主探测决定", () => {
  const index = fs.readFileSync(new URL("../lib/index.js", import.meta.url), "utf8");
  const registration = fs.readFileSync(new URL("../lib/web-registration.js", import.meta.url), "utf8");
  assert.ok(!/0\.2\.0-rc\.[12]/.test(index), "index.js 不应把 rc1/rc2 写成硬编码分支");
  assert.match(index, /systemPrompt\.section\(section\)/, "段注册走宿主 section API");
  // ★ 路由注册已收敛到 lib/web-registration.js 这一个边界；
  //   断言的是「收口后的唯一注册点」，而不是某个文件里的字面量。
  assert.match(index, /webRegistration\.registerPluginRoute\(/, "路由注册走统一注册边界");
  assert.match(index, /webRegistration\.registerRoute\(/, "无标签路由走统一注册边界");
  assert.match(registration, /webServer\.register\(\{ \.\.\.spec \}/, "注册边界以 object spec 调用宿主");
  // ★ 不得出现位置参数注册：全量调用点都是 object spec。
  assert.doesNotMatch(registration, /webServer\.register\(\s*["'`]/, "webServer.register 不得按位置传 path");
  assert.doesNotMatch(registration, /webServer\.register\(\s*path\b/, "webServer.register 不得按位置传 path");
  assert.doesNotMatch(index, /webServer\.register\(\s*["'`]/, "index.js 不得按位置传 path 注册路由");
});

test("compat-matrix 的签名模型不含位置参数分支", () => {
  const self = fs.readFileSync(new URL(import.meta.url), "utf8");
  // 只检查签名模型表本身，不做全文匹配（注释里可以解释为什么不用位置参数）。
  const model = self.match(/const WEB_SIGNATURE = \{[^}]*\}/);
  assert.ok(model, "必须存在 WEB_SIGNATURE 签名模型表");
  assert.doesNotMatch(model[0], /positional/, "签名模型表不得把位置参数列为某个宿主版本的特性");
});
