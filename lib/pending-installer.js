// SPDX-License-Identifier: Apache-2.0
// lib/pending-installer.js — 官方 pending 安装包版本读取。
//
// [dsh-purge] 来源: 555bbbAAA-dsh-purge/lib/core.js pendingInstallerVersion()（MIT，
// Copyright (c) 2026 小杨，docs/third-party/555bbbAAA-dsh-purge-LICENSE-MIT.txt）。
// 按本仓模块边界独立重写：抽出独立模块、依赖全部可注入（env / fs），供 phase.js
// 的第三信号「pending 安装包版本 ≠ 当前宿主版本」使用（dormant 收尾缺口 1）。
//
// 语义：官方桌面更新器的 pending 目录里躺着一份安装包 = 用户点了官方更新，
// 安装窗口大概率开着；此时任何 relaunch / 换包 / 杀进程都会让 NSIS 判
// 「程序正在运行」而失败。本模块只读版本号，不做任何判定。
import fs from "node:fs";
import path from "node:path";

const UPDATER_PENDING_SEGMENTS = ["@deepseek-aidsh-desktop-updater", "pending"];
const VERSION_IN_NAME = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)/;

function versionInName(name) {
  // 先剥掉 .exe 后缀：版本类里含 "."，不剥会把 ".exe" 一起吞进版本号
  // （555bbbAAA 原版正则的同款边界，这里修正——文件名与元数据两路都受益）。
  const m = String(name || "").replace(/\.exe$/i, "").match(VERSION_IN_NAME);
  return m ? m[1] : "";
}

/**
 * 读官方更新器 pending 目录里的安装包版本。
 * 优先 update-info.json（官方更新器写入的元数据，可能带 BOM），
 * 读不出来退回扫 *.exe 文件名。任何一步失败都返回空串（调用方据此跳过第三信号）。
 * @param {{env?: object, fsImpl?: object}} options 测试注入点
 * @returns {string} 版本号，如 "0.2.3-alpha.4"；拿不到返回 ""
 */
export function pendingInstallerVersion({ env = process.env, fsImpl = fs } = {}) {
  const base = String(env.LOCALAPPDATA || "");
  if (!base) return "";
  const cache = path.join(base, ...UPDATER_PENDING_SEGMENTS);
  try {
    if (!fsImpl.existsSync(cache)) return "";
  } catch {
    return "";
  }
  try {
    const info = path.join(cache, "update-info.json");
    if (fsImpl.existsSync(info)) {
      // 有工具会写 BOM，JSON.parse 直接抛；剥掉再解析。
      const raw = fsImpl.readFileSync(info, "utf8").replace(/^\uFEFF/, "");
      const doc = JSON.parse(raw);
      const v = versionInName(doc?.fileName) || versionInName(doc?.version);
      if (v) return v;
    }
  } catch {
    /* 读不出来就退回扫文件名 */
  }
  try {
    for (const n of fsImpl.readdirSync(cache)) {
      if (!/\.exe$/i.test(n)) continue;
      const v = versionInName(n);
      if (v) return v;
    }
  } catch {
    /* ignore */
  }
  return "";
}
