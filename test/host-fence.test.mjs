// 宿主请求围栏：Host 本机性判定。
//
// ★ 这一层防的是 DNS rebinding：攻击页面的域名先解析到 127.0.0.1，
//   浏览器发出的 Host 与 Origin **都是攻击者域名**，两者自洽 ⇒
//   「Origin == Host」的自比较挡不住它。唯一无法被攻击页面伪造的是
//   「Host 指向本机」。
import test from "node:test";
import assert from "node:assert/strict";
import {
  authorityHostname,
  isLoopbackHostname,
  trustedHostnames,
  hostTrustedHosts,
  hostIsLocal,
} from "../lib/host-fence.js";

test("authorityHostname：解析 Host 头的各种写法", () => {
  assert.equal(authorityHostname("127.0.0.1:43120"), "127.0.0.1");
  assert.equal(authorityHostname("localhost:8080"), "localhost");
  assert.equal(authorityHostname("EXAMPLE.COM"), "example.com");
  assert.equal(authorityHostname("example.com."), "example.com", "末尾根点应剥掉");
  assert.equal(authorityHostname("[::1]:43120"), "::1", "方括号 IPv6");
  assert.equal(authorityHostname("::1"), "::1", "裸 IPv6");
  assert.equal(authorityHostname(""), "");
  assert.equal(authorityHostname("bad host"), "", "含空格的 authority 不接受");
  assert.equal(authorityHostname("[not-ip]"), "", "方括号里非 IPv6 不接受");
});

test("isLoopbackHostname：回环判定覆盖 127/8 整段与 IPv4-mapped", () => {
  assert.equal(isLoopbackHostname("localhost"), true);
  assert.equal(isLoopbackHostname("127.0.0.1"), true);
  assert.equal(isLoopbackHostname("127.0.0.2"), true, "127/8 是整段，不只 127.0.0.1");
  assert.equal(isLoopbackHostname("127.255.255.254"), true);
  assert.equal(isLoopbackHostname("::1"), true);
  assert.equal(isLoopbackHostname("0:0:0:0:0:0:0:1"), true);
  assert.equal(isLoopbackHostname("::ffff:127.0.0.1"), true, "IPv4-mapped 回环");
  assert.equal(isLoopbackHostname("::ffff:7f00:1"), true, "IPv4-mapped 十六进制尾巴");
  assert.equal(isLoopbackHostname("128.0.0.1"), false);
  assert.equal(isLoopbackHostname("10.0.0.1"), false);
  assert.equal(isLoopbackHostname("attacker.example"), false);
  assert.equal(isLoopbackHostname(""), false);
});

test("trustedHostnames：绑定地址与显式信任清单，0.0.0.0 不算具体主机", () => {
  const set = trustedHostnames("192.168.1.10:43120", ["lab.example", "10.1.2.3"]);
  assert.ok(set.has("192.168.1.10"), "绑定地址应被信任");
  assert.ok(set.has("lab.example"), "显式清单应被信任");
  assert.ok(set.has("10.1.2.3"), "显式清单应被信任");
  const any = trustedHostnames("0.0.0.0");
  assert.equal(any.size, 0, "0.0.0.0 不限定主机，不应进信任集合");
  const any6 = trustedHostnames("::");
  assert.equal(any6.size, 0, ":: 不限定主机，不应进信任集合");
});

test("hostTrustedHosts：读宿主 connection.trustedHosts，读不到返回空", () => {
  const ctx = { get: (name) => (name === "connection" ? { trustedHosts: ["h1", "h2", "", 3] } : undefined) };
  assert.deepEqual(hostTrustedHosts(ctx), ["h1", "h2"], "只保留非空字符串");
  assert.deepEqual(hostTrustedHosts({ get: () => undefined }), []);
  assert.deepEqual(hostTrustedHosts({}), []);
  assert.deepEqual(hostTrustedHosts(null), []);
  assert.deepEqual(hostTrustedHosts({ get: () => { throw new Error("x"); } }), [], "读取抛错不得冒泡");
});

test("hostIsLocal：DNS rebinding 场景被拒", () => {
  const trusted = new Set();
  // 攻击者域名解析到 127.0.0.1，但 Host 头写的是攻击者域名（浏览器行为）。
  assert.equal(hostIsLocal("attacker.example:43120", trusted), false, "rebinding 必须被拒");
  assert.equal(hostIsLocal("attacker.example", trusted), false);
});

test("hostIsLocal：回环与信任清单放行，其余拒绝", () => {
  const trusted = trustedHostnames("0.0.0.0", ["lab.example"]);
  assert.equal(hostIsLocal("127.0.0.1:43120", trusted), true);
  assert.equal(hostIsLocal("127.0.0.2:43120", trusted), true, "127/8 整段放行");
  assert.equal(hostIsLocal("localhost:43120", trusted), true);
  assert.equal(hostIsLocal("[::1]:43120", trusted), true);
  assert.equal(hostIsLocal("lab.example", trusted), true, "信任清单放行");
  assert.equal(hostIsLocal("evil.example", trusted), false);
  assert.equal(hostIsLocal("", trusted), false, "无 Host 头必须拒");
});
