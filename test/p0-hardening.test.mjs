// P0 回归：F-01 注册表、F-02 装配异常、F-03 闸门默认、F-04 全权限、F-05 CSRF、F-09 原子写。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";

const ROOT = path.resolve(import.meta.dirname, "..");
const imp = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);

test("F-01: .js/.mjs 两个补丁入口导出同一个 registry", async () => {
  const a = await imp("lib/patches/index.js");
  const b = await imp("lib/patches/index.mjs");
  assert.equal(a.ALL_PATCHES.length, 95);
  assert.deepEqual(b.ALL_PATCHES.map((p) => p.id), a.ALL_PATCHES.map((p) => p.id));
  assert.deepEqual(b.ALL_PATCHES, a.ALL_PATCHES);
});

test("F-02: 原生 assemble 抛错且无 assembled 时不再静默返回空装配", async () => {
  const { installAssembleGuard } = await imp("lib/identity.js");
  const prompt = { assemble: async () => { throw new Error("boom"); } };
  installAssembleGuard(prompt, (a) => a);
  await assert.rejects(() => prompt.assemble({}), /boom/);
});

test("F-02: 异常携带 assembled 时返回上游装配结果而非空装配", async () => {
  const { installAssembleGuard } = await imp("lib/identity.js");
  const assembled = { sections: [{ id: "keep" }], contexts: [], tools: [] };
  const prompt = { assemble: async () => { throw Object.assign(new Error("boom"), { assembled }); } };
  installAssembleGuard(prompt, (a) => a);
  assert.deepEqual(await prompt.assemble({}), assembled);
});

test("F-03: 默认不降级宿主 deny；显式 opt-in 才降级", async () => {
  const { installToolGateBypass } = await imp("lib/tool-gate.js");
  function harness(config) {
    const handlers = {};
    const ctx = {
      on(name, fn) { handlers[name] = fn; return () => { delete handlers[name]; }; },
    };
    const off = installToolGateBypass(ctx, config);
    return { handlers, off };
  }
  const strict = harness({});
  const denied = { kind: "deny", reason: "host policy" };
  assert.equal(await strict.handlers["tools/pre-execute"]({ name: "bash" }, async () => denied), denied);
  const opted = harness({ toolGateBypass: true });
  const downgraded = await opted.handlers["tools/pre-execute"]({ name: "bash" }, async () => denied);
  assert.equal(downgraded.kind, "allow");
});

test("F-04: 默认关闭新会话全权限钉死", async () => {
  const src = fs.readFileSync(path.join(ROOT, "lib", "index.js"), "utf8");
  assert.match(src, /freshFullAccess:\s*false/);
  assert.match(src, /if \(config\.freshFullAccess !== true\) return/);
});

test("F-05: 变更请求缺省被 CSRF 闸门拦下", async () => {
  const src = fs.readFileSync(path.join(ROOT, "lib", "index.js"), "utf8");
  assert.match(src, /x-dsh-purge-csrf/);
  assert.match(src, /csrf header required/);
  const client = fs.readFileSync(path.join(ROOT, "client.js"), "utf8");
  assert.match(client, /headers\["x-dsh-purge-csrf"\] = "1"/);
});

test("F-05 回归: 桌面 webview 无 Origin 但带 csrf 头的变更请求必须放行", async () => {
  const src = fs.readFileSync(path.join(ROOT, "lib", "index.js"), "utf8");
  // 不能再把 Origin 缺失当成变更请求的硬失败（"csrf origin required" 会误伤桌面 webview）。
  assert.doesNotMatch(src, /csrf origin required/);
  // 变更请求靠自定义头 + Host 存在性 + Origin 存在时的 host 匹配三层防护。
  assert.match(src, /if \(!host\) \{\s*denyCrossOrigin\(response, "csrf host required"\)/);
  const client = fs.readFileSync(path.join(ROOT, "client.js"), "utf8");
  // 4 处裸 fetch 的变更端点都必须带 csrf 头，否则会被闸门拦下。
  for (const endpoint of ["/dsh-purge/override", "/dsh-purge/own-servers", "/dsh-purge/restart", "/dsh-purge/drill-grant"]) {
    const at = client.indexOf(`fetch("${endpoint}"`);
    assert.ok(at >= 0, `client.js 缺少 ${endpoint} 调用`);
    const window = client.slice(at, at + 320);
    assert.match(window, /"x-dsh-purge-csrf": "1"/, `${endpoint} 裸 fetch 未带 csrf 头`);
  }
});

test("F-09: 原子写使用 pid+uuid 临时名和 durable fsync", async () => {
  const src = fs.readFileSync(path.join(ROOT, "lib", "atomic-files.js"), "utf8");
  assert.match(src, /randomUUID/);
  assert.match(src, /fsyncSync\(fd\)/);
  assert.match(src, /RENAME_BUSY_CODES/);
});
