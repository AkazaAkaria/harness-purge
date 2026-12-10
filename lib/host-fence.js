// 宿主请求围栏：判断「这个请求该不该进插件路由」。
//
// ★ 为什么要有这一层（与既有 CSRF 校验的分工）：
//   既有三层校验（自定义头 / sec-fetch-site / Origin 与 Host 同源）防的是
//   **跨站提交**（CSRF）。但 DNS rebinding 场景下，攻击页面的域名先解析到
//   127.0.0.1，浏览器发出的 Host 与 Origin **都是攻击者域名**，两者自洽 ⇒
//   「Origin == Host」这种自比较挡不住它。唯一无法被攻击页面伪造的是
//   **Host 指向本机**这件事（回环 / 监听器绑定地址 / 显式信任清单）。
//   ⇒ 本模块只回答「Host 是否属于本机」，不重复 CSRF 那几层。
//
// 来源：kingcharleslzy-ai/dsh-purge（MIT, Copyright (c) 2026 小杨）的
// hostTrustedHosts / trustedHostnames / authorityHostname / isLoopbackHostname 思路，
// 按本仓结构独立实现（未复制其代码文本）。
//
// ★ 边界：只读宿主状态，不写盘、不改配置、不发请求。
import { isIP } from "node:net";

/**
 * 从 `host[:port]` 形式的 authority 里取出主机名部分。
 *
 * 覆盖：IPv6 裸写与方括号形式、端口、IPv4、域名、末尾根点。
 *
 * @param {string} raw Host 头或绑定地址。
 * @returns {string} 小写主机名；无法解析时返回空串。
 */
export function authorityHostname(raw) {
  const text = String(raw || "").trim();
  if (!text) return "";
  if (isIP(text) === 6) return text.toLowerCase();
  const bracket = text.startsWith("[");
  const match = bracket
    ? /^\[([^\]]+)\](?::(\d+))?$/.exec(text)
    : /^([a-z0-9._-]+)(?::(\d+))?$/i.exec(text);
  if (!match || (match[2] && Number(match[2]) > 65535)) return "";
  if (bracket && isIP(match[1]) !== 6) return "";
  return match[1].replace(/\.$/, "").toLowerCase();
}

/**
 * 把 `::ffff:7f00:1` 这类十六进制 IPv4 尾巴还原成点分形式。
 *
 * @param {string} tail 形如 `7f00:1` 的两段十六进制。
 * @returns {string} 点分 IPv4；无法解析时返回空串。
 */
export function hexTailToIpv4(tail) {
  const match = String(tail).match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (!match) return "";
  const high = Number.parseInt(match[1], 16);
  const low = Number.parseInt(match[2], 16);
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".");
}

/**
 * 本机回环地址判定：localhost、127/8 整段、`::1` 及其 IPv4-mapped 形式。
 *
 * 与宿主 `dsh-host-webserver` 的 `range() === "loopback"` 对齐口径，
 * 否则绑定这类地址时本机访问会被误拒。
 *
 * @param {string} hostname 已规范化的小写主机名。
 * @returns {boolean} 是否属于回环。
 */
export function isLoopbackHostname(hostname) {
  if (!hostname) return false;
  if (hostname === "localhost") return true;
  // IPv4-mapped：::ffff:a.b.c.d 或 ::ffff:7f00:1（十六进制尾巴）
  const mapped = hostname.match(/^::ffff:(.+)$/i);
  if (mapped) {
    return isLoopbackHostname(mapped[1].includes(":") ? hexTailToIpv4(mapped[1]) : mapped[1]);
  }
  if (hostname === "::1" || hostname === "0:0:0:0:0:0:0:1") return true;
  return isIP(hostname) === 4 && hostname.startsWith("127.");
}

/**
 * 计算允许的非回环 Host 集合。
 *
 * 来源：监听器自己的绑定地址（0.0.0.0 / :: 视为不限定）+ 宿主声明的受信主机
 * + `PURGE_TRUSTED_HOSTS` 环境变量里的额外授权。回环不在此逐个列举。
 *
 * @param {string} bindHost 监听器绑定地址。
 * @param {string[]} [hostEntries] 额外受信主机名列表。
 * @returns {Set<string>} 小写主机名集合。
 */
export function trustedHostnames(bindHost, hostEntries = []) {
  const names = new Set();
  const bind = authorityHostname(bindHost);
  if (bind && bind !== "0.0.0.0" && bind !== "::") names.add(bind);
  const entries = [...hostEntries, ...(process.env.PURGE_TRUSTED_HOSTS || "").split(/[;,\s]+/)];
  for (const entry of entries) {
    const name = authorityHostname(entry);
    if (name) names.add(name);
  }
  return names;
}

/**
 * 读取宿主声明的受信主机名（`connection.trustedHosts`）。
 *
 * DSH 本体按这份清单放行 `/api`，而插件面板原先只认回环 + 监听地址，
 * 于是同一台机器上会出现「宿主能进、面板 403」。读宿主清单让两边口径一致。
 *
 * @param {object} ctx 插件上下文；桌面端可能没有 connection 服务。
 * @returns {string[]} 受信主机名数组；读不到时返回空数组。
 */
export function hostTrustedHosts(ctx) {
  try {
    const svc = typeof ctx?.get === "function" ? ctx.get("connection") : ctx?.connection;
    const list = svc && Array.isArray(svc.trustedHosts) ? svc.trustedHosts : null;
    if (!list) return [];
    return list.filter((entry) => typeof entry === "string" && entry.trim() !== "");
  } catch {
    return [];
  }
}

/**
 * Host 是否属于本机。
 *
 * @param {string} host Host 头原文。
 * @param {Set<string>} trusted 允许的非回环主机名集合。
 * @returns {boolean} 是否放行。
 */
export function hostIsLocal(host, trusted) {
  const hostname = authorityHostname(host);
  if (!hostname) return false;
  if (isLoopbackHostname(hostname)) return true;
  return trusted instanceof Set ? trusted.has(hostname) : false;
}
