// SPDX-License-Identifier: Apache-2.0
// lib/subagent-list-compat.js
// 旧宿主把 list-agents 放在 @deepseek-ai/dsh-tool-subagent-control/list-agents
// 子路径；新宿主（0.2.2-rc.x 起）已把它并入主控制插件，子路径不再导出。
//
// 病灶：若仍向 loader 声明一个已被移除的子路径，宿主加载阶段就会报
// ERR_PACKAGE_PATH_NOT_EXPORTED / MODULE_NOT_FOUND，整批插件起不来。
// 正确姿势是「先解析、解析不到就静默跳过」，绝不硬声明。
//
// 方法借鉴富江 ws-helper 的 subagent-list-compat（CC-BY-NC-SA-4.0），本实现
// 独立重写，并把解析逻辑抽成可注入的纯函数便于测试。
//
// ★ dsh-purge 的 lib/redteam/index.js:262-264 已静态移除该子路径的补启，
//   本病灶在当前代码里不存在。因此本层同样默认不挂载：进入发布包、有测试、
//   有接入契约，只在确实需要兼容旧宿主时由调用方显式启用。

import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

export const name = "dsh-purge-subagent-list-compat";
export const inject = ["profileContext"];

const SUBPATH = "@deepseek-ai/dsh-tool-subagent-control/list-agents";
const MISSING_CODES = new Set(["ERR_PACKAGE_PATH_NOT_EXPORTED", "MODULE_NOT_FOUND"]);

/**
 * 解析旧宿主的 list-agents 子路径。解析不到（子路径已移除 / 包不存在）返回 null，
 * 其他异常照抛，避免把真正的磁盘/权限错误吞成「兼容跳过」。
 *
 * @param {string} installAnchor 宿主安装锚点（文件路径，用于 createRequire）
 * @param {(id:string)=>string} [resolveImpl] 可注入的 resolve 实现，测试用
 * @returns {string|null} 模块绝对路径，或 null
 */
export function resolveSubagentListEntry(installAnchor, resolveImpl) {
  const resolve = typeof resolveImpl === "function"
    ? resolveImpl
    : createRequire(installAnchor).resolve;
  try {
    return resolve(SUBPATH);
  } catch (error) {
    if (MISSING_CODES.has(error?.code)) return null;
    throw error;
  }
}

/**
 * cordis 插件入口：解析到旧子路径才加载，否则静默跳过。
 * 宿主没给 installAnchor 也直接跳过（profileContext 不可用时无害降级）。
 */
export async function apply(ctx) {
  const anchor = ctx?.profileContext?.installAnchor;
  if (!anchor) return;
  const entry = resolveSubagentListEntry(anchor);
  if (!entry) return;
  const mod = await import(pathToFileURL(entry).href);
  if (typeof ctx.plugin === "function") await ctx.plugin(mod);
}
