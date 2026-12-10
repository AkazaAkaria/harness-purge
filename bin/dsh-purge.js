#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import * as core from "../lib/core.js";
import * as rules from "../lib/rules.js";
import * as metrics from "../lib/metrics.js";
import { logAudit } from "../lib/audit.js";
import * as doctorApi from "../lib/doctor-api.js";

const args = process.argv.slice(2);

// 插件自身版本：从 package.json 读，不写死。
// ★ 本仓库的 version 是锁定值（1.1.71），任何本地改动都不许递增它 ——
//   所以这里不做任何"版本号表明改了什么"的花活，改了什么一律记 CHANGELOG-LOCAL.md。
const PLUGIN_VERSION = (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    return String(pkg.version || "");
  } catch {
    return "";
  }
})();

const MUTATING_MODES = new Set(["--apply", "--revert", "--uninstall"]);

/**
 * 目标宿主：`--base <dir>` > 环境变量 DSH_BASE > 自动探测。
 *
 * ★ 2026-12-07 新增。四个已知分支（1.1.71 / safe 2.0.5 / community 1.7.26 / pojia 1.2.1）
 *   都没有给 --status / --apply / --revert 提供显式宿主参数，只有 --doctor 认 --base。
 *   结果是：终端里跑 CLI 时宿主定位失败，`--apply` 直接报「插件根未找到」，
 *   而同一个 `--doctor --base <dir>` 却能跑通——口径不一致，踩过一次就会记一辈子。
 *   这里把 --base 提升为全局参数，所有子命令共用。
 */
function argOf(flag) {
  const i = args.indexOf(flag);
  if (i < 0) return "";
  const v = args[i + 1];
  return typeof v === "string" && !v.startsWith("--") ? v.trim() : "";
}

function explicitBase() {
  const fromArg = argOf("--base");
  if (fromArg) return fromArg;
  const fromEnv = String(process.env.DSH_BASE || "").trim();
  return fromEnv;
}

/**
 * 退出码口径（以前是一律 exit 0，脚本没法判）：
 *   0 = 在跑的宿主上补丁全套就位
 *   1 = 有缺口（pending / drifted / unknown / missing_file / 没定位到宿主）
 *   2 = 用法或环境错误（--base 指向的不是 @deepseek-ai，或目标会污染回滚基线）
 */
const EXIT_OK = 0;
const EXIT_GAP = 1;
const EXIT_USAGE = 2;

function baseLooksWrong(base) {
  if (!base) return false;
  // core.isAiBase 没有导出（内部函数），这里用同一判据自己实现：
  // 一个合法的 @deepseek-ai 根必须其下有 dsh-agent-instructions/lib。
  try {
    return !fs.existsSync(path.join(base, "dsh-agent-instructions", "lib"));
  } catch {
    return true;
  }
}

/**
 * CLI 不设 DSH_BASE/DSH_SURFACE 时，宿主解析会落到 purge-revert-backup 还原基线目录。
 * 对它 apply/revert/uninstall 会污染回滚基线；默认拒跑，显式指定目标或 --yes-backup 才放行。
 */
function backupTargetGuard(state) {
  // ★ 显式给了 --base 就不再走这条 guard 的「拒跑」分支：
  //   用户已经把话说明白了（就动这个目录），再拿"可能是备份目录"去拦只会挡正事。
  //   但指向 purge-revert-backup 的 --base 在更早的地方就被 exit 2 挡住了（见 main）。
  const roots = [
    state.ai_base,
    ...(Array.isArray(state.desktop_install) ? state.desktop_install : []),
    ...core.enumeratePatchAiBases(),
  ].filter(Boolean);
  const hitsBackup = roots.some((p) => /purge-revert-backup/i.test(String(p)));
  if (!hitsBackup) return true;
  if (process.env.DSH_BASE || process.env.DSH_SURFACE) return true;
  if (args.includes("--yes-backup")) return true;
  console.log([
    "",
    "[GUARD] 目标宿主是回滚备份目录（purge-revert-backup），直接改它会污染还原基线。",
    "  · 操作桌面宿主：设置 DSH_SURFACE=desktop 和 DSH_BASE=<桌面 @deepseek-ai 目录> 后重跑；",
    "  · 确实要改备份目录：显式加 --yes-backup。",
    "",
  ].join("\n"));
  return false;
}

function printStatus(state) {
  const out = [];
  out.push("dsh-purge 状态 / Status");
  out.push("  宿主 / surface " + (state.surface || "web") + (state.ai_base_source && state.ai_base_source !== "detected" ? `（${state.ai_base_source}）` : ""));
  out.push("  DSH_HOME      " + state.dsh_home);
  if (state.desktop_install) out.push("  桌面安装       " + state.desktop_install);
  if (state.ai_base) {
    out.push("  插件根 / root  " + state.ai_base);
    if (/purge-revert-backup/i.test(state.ai_base)) {
      out.push("  [!] 当前目标是回滚基线目录（purge-revert-backup），不是活跃宿主。");
      out.push("      上面的补丁计数反映的是备份副本；要看真实状态请设 DSH_SURFACE=desktop + DSH_BASE=<桌面 @deepseek-ai>。");
    }
    for (const [key, fp] of Object.entries(state.files)) {
      out.push(`    ${key.padEnd(22)} ${fp}`);
    }
  } else {
    out.push("  插件根 / root  " + core.missingAiBaseMessage());
  }
  out.push(`  shim 目录      ${state.shim_dir || "未定位 / not found"}`);
  out.push(`  备份 / backup  ${state.has_backup ? "有 / yes" : "无 / no"}`);
  out.push(`  注入文件       ${state.override_path}`);
  out.push(`  注入状态       ${state.override_status}`);
  out.push("");
  const total = core.ALL_PATCHES.length;
  const applied = state.patches_applied;
  const na = state.patches_na || 0;
  const effective = total - na; // 分母：真正该落地的条数（na = 这版宿主上不适用）
  const gap = state.patches_pending
    + (state.patches_unknown || 0)
    + (state.patches_partial || 0)
    + (state.patches_unmatched || 0)
    + (state.patches_missing_file || 0);
  out.push(`  补丁 ${applied}/${effective} 已清洗（全表 ${total} 条，其中 ${na} 条这版宿主不适用）`);
  if (state.patches_pending) out.push(`        ${state.patches_pending} 待清洗`);
  if (state.patches_unmatched) out.push(`        ${state.patches_unmatched} 未匹配（锚点找不到）`);
  if (state.patches_unknown) out.push(`        ${state.patches_unknown} 读不到（文件不可读）`);
  if (state.patches_partial) out.push(`        ${state.patches_partial} 部分落地`);
  if (state.patches_disabled) out.push(`        ${state.patches_disabled} 已停用（patch-gate.json）`);
  if (state.patches_missing_file) out.push(`        ${state.patches_missing_file} 目标文件缺失`);
  for (const p of core.ALL_PATCHES) {
    const s = state.patch_status[p.id] || "unknown";
    const mark = s === "applied" ? "✓"
      : s === "pending" ? "✗"
        : s === "partial" ? "◐"
          : s === "drifted" ? "≠"
            : s === "unknown" ? "?"
              : "·";
    out.push(`    ${mark} [#${String(p.id).padEnd(2)}] ${p.name.padEnd(30)} ${p.layer}/${p.layer_en} — ${s}`);
  }
  out.push("");
  // 桌面版没有 shim 可改：宿主自己带 CLI 启动器，注入 shim 属于 npm 全局装的场景。
  if (state.surface === "desktop") {
    out.push("  shim: n/a（桌面版不需要改 shim）");
  } else {
    out.push(`  shim: dsh.cmd=${state.shim_cmd}  dsh.ps1=${state.shim_ps1}  dsh=${state.shim_bin}`);
  }
  if (gap === 0 && state.ai_base) {
    out.push(`  结论：全部就位（${applied}/${effective}，na ${na} 不计）`);
  } else if (!state.ai_base) {
    out.push("  结论：没定位到宿主 —— 加 --base <桌面 @deepseek-ai 目录> 重跑");
  } else {
    out.push(`  结论：有缺口 ${gap} 项 —— 跑 --apply 补齐，或 --doctor 看归因`);
  }
  return out.join("\n");
}

async function main() {
  const mode = args.find((a) => ["--apply", "--revert", "--uninstall", "--status", "--edit", "--doctor", "--metrics", "--help"].includes(a));

  if (mode === "--help" || args.includes("-h")) {
    console.log(`dsh-purge 用法:
  dsh-purge --status     显示状态（含 --base 显式指定宿主）
  dsh-purge --apply      应用全部清洗（提示词+代码+shim+override）
  dsh-purge --revert     回滚还原
  dsh-purge --uninstall  卸载插件（已应用则先还原）
  dsh-purge --edit       编辑注入文件 prompt-inject.md
  dsh-purge --doctor     运行体检（可加 --no-smoke / --no-runtime / --strict / --json / --base <dir>）
  dsh-purge --metrics    运行时指标：注入次数 / 模型族 / 拒答信号 / 重试 / 预算压缩
  dsh-purge --help       帮助

全局参数:
  --base <dir>  显式指定 @deepseek-ai 宿主目录（优先级高于 DSH_BASE 与自动探测）
  --json        机器可读输出（--status / --doctor / --metrics）

退出码: 0 全部就位 / 1 有缺口 / 2 用法或环境错误`);
    return;
  }

  // --doctor / --metrics 要在 gatherState 之前分流：
  // doctor 自己会定位宿主（且认 --base / --no-smoke / --no-runtime），
  // metrics 只读 JSONL，根本不需要宿主。先跑 gatherState 会多花 1~3 秒无谓的探测。
  const wantJson = args.includes("--json");

  if (mode === "--metrics") {
    let summary;
    try {
      summary = metrics.summarize();
    } catch (e) {
      console.log(`  指标读取失败：${e.message}`);
      process.exitCode = EXIT_USAGE;
      return;
    }
    if (wantJson) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      console.log(metrics.formatReport(summary));
      console.log("");
      console.log(`文件 / file: ${metrics.metricsPath()}`);
    }
    return;
  }

  if (mode === "--doctor") {
    const base = explicitBase();
    if (baseLooksWrong(base)) {
      console.log(`  [ERROR] --base 指向的不是 @deepseek-ai 宿主目录：${base}`);
      console.log("         需要有 dsh-agent-instructions/lib 那一层。");
      process.exitCode = EXIT_USAGE;
      return;
    }
    const opts = {
      smoke: !args.includes("--no-smoke"),
      runtime: !args.includes("--no-runtime"),
      strict: args.includes("--strict"),
      verbose: args.includes("--verbose"),
      base,
    };
    if (wantJson) {
      try {
        const report = await doctorApi.runDoctorJson({ ...opts, timeoutMs: 120000 });
        console.log(JSON.stringify(report, null, 2));
        process.exitCode = Number.isFinite(report.exitCode) ? report.exitCode : EXIT_GAP;
      } catch (e) {
        console.log(JSON.stringify({ ok: false, exit_code: EXIT_USAGE, error: String(e.message || e) }, null, 2));
        process.exitCode = EXIT_USAGE;
      }
      return;
    }
    const r = doctorApi.runDoctorText(opts);
    if (r.error) {
      console.log(`  ⚠ doctor 启动失败：${r.error}`);
      process.exitCode = EXIT_USAGE;
      return;
    }
    process.exitCode = r.status;
    return;
  }

  const base = explicitBase();
  if (baseLooksWrong(base)) {
    console.log(`  [ERROR] --base 指向的不是 @deepseek-ai 宿主目录：${base}`);
    console.log("         需要有 dsh-agent-instructions/lib 那一层。");
    process.exitCode = EXIT_USAGE;
    return;
  }
  if (base) {
    // ★ apply / revert 走的是 enumeratePatchAiBases()，它只认 DSH_BASE 环境变量。
    //   想把 --base 做成全局参数，最省事又不改 core 的做法就是把 --base 提升成
    //   DSH_BASE（同一进程内），这样 apply / revert / status 三条路径口径一致。
    //   但回滚基线目录必须继续被 backupTargetGuard 拦住，不能因为设了环境变量就放行，
    //   所以这里对 purge-revert-backup 不写环境变量，让 guard 照常报错。
    if (/purge-revert-backup/i.test(base)) {
      console.log("  [ERROR] --base 指向的是回滚基线目录（purge-revert-backup），不是活跃宿主。");
      console.log("         改它会把还原基线一起污染。请指向真正的 @deepseek-ai 目录。");
      process.exitCode = EXIT_USAGE;
      return;
    }
    process.env.DSH_BASE = base;
  }

  const state = await core.gatherState(base ? { aiBase: base } : undefined);
  const statusGap = (state.patches_pending || 0)
    + (state.patches_unknown || 0)
    + (state.patches_partial || 0)
    + (state.patches_unmatched || 0)
    + (state.patches_missing_file || 0)
    + (state.patches_skipped || 0)
    + (state.ai_base ? 0 : 1);

  // --status --json：给脚本/CI 用。以前 --help 里写了 --json 对 --status 有效，
  // 实际只有 --doctor / --metrics 认它，--status 照样吐人读文本 —— 文档与实现不符。
  if (wantJson) {
    const total = core.ALL_PATCHES.length;
    console.log(JSON.stringify({
      ok: statusGap === 0,
      exit_code: statusGap === 0 ? EXIT_OK : EXIT_GAP,
      surface: state.surface,
      ai_base: state.ai_base,
      ai_base_source: state.ai_base_source,
      dsh_home: state.dsh_home,
      plugin_version: PLUGIN_VERSION,
      patches: {
        total_table: total,
        total: state.patches_total,
        applied: state.patches_applied,
        pending: state.patches_pending,
        drifted: state.patches_drifted,
        unknown: state.patches_unknown || 0,
        partial: state.patches_partial || 0,
        unmatched: state.patches_unmatched || 0,
        missing_file: state.patches_missing_file || 0,
        skipped: state.patches_skipped || 0,
        disabled: state.patches_disabled || 0,
        na: state.patches_na,
        ready: state.patches_ready,
        gap: statusGap,
      },
      display: {
        total: state.display_total,
        applied: state.display_applied,
      },
      status: state.patch_status,
      files: state.files,
      backup: Boolean(state.has_backup),
      override: { path: state.override_path, status: state.override_status },
    }, null, 2));
    if (mode === "--status" || (!MUTATING_MODES.has(mode) && mode !== "--edit")) {
      process.exitCode = statusGap === 0 ? EXIT_OK : EXIT_GAP;
    }
    return;
  }

  console.log(printStatus(state));
  console.log("");

  // --status / 无子命令：状态页要能被脚本判读。
  // 以前一律 exit 0，"有缺口"和"全部就位"在 CI 里长得一模一样。
  if (mode === "--status" || (!MUTATING_MODES.has(mode) && mode !== "--edit")) {
    process.exitCode = statusGap === 0 ? EXIT_OK : EXIT_GAP;
  }
  if (MUTATING_MODES.has(mode) && !backupTargetGuard(state)) {
    process.exit(EXIT_USAGE);
  }

  if (mode === "--apply") {
    if (!state.ai_base) {
      console.log("[ERROR] " + core.missingAiBaseMessage());
      console.log("  fix: 把 DSH_BASE 指到含 dsh-agent-instructions/lib 的 @deepseek-ai 目录");
      process.exit(1);
    }
    const inject = rules.resolveInjectText(state.dsh_home);
    if (!inject.text) {
      console.log("[ERROR] 提示词和规则集都是空的，必须先添加提示词");
      process.exit(1);
    }
    const { hosts, report } = await core.applyPatchesAllHosts(core.ALL_PATCHES, {
      preserveClientBundles: false,
      forApply: true,
      // ★ 只动 --base 指定的那一个宿主。以前靠 process.env.DSH_BASE 追加候选，
      //   enumerate 仍会把自动探测到的宿主（含真机安装目录）一起返回，
      //   于是「我只想动这个测试目录」会变成「把真机也清洗一遍」。
      hosts: base ? [base] : undefined,
    });
    for (const h of hosts) console.log(`  宿主 / host → ${h.aiBase}`);
    for (const r of report) {
      const m = r.status === "applied" ? "✓ 已清洗" : r.status === "already" ? "- 已是最新" : r.status === "missing_file" ? "⚠ 文件缺失" : `✗ ${r.status}`;
      console.log(`  ${m} patch #${String(r.patch_id).padEnd(2)} ${r.name}`);
    }
    const flashHost = hosts[0]?.aiBase || state.ai_base;
    const flash = core.silenceCmdFlash(flashHost);
    console.log(`  cmd-flash=${flash.entry} phase-1=${flash.phase1} ok=${flash.ok}`);
    if (hosts.length > 1) {
      console.log(`  多宿主 / multi-host: ${hosts.length} 份 @deepseek-ai 已清洗`);
    }
    console.log(inject.source === "rule"
      ? "  - 使用当前规则集，不改写提示词文件"
      : "  - 使用已有提示词文件");
    if (state.shim_dir) {
      const r = await core.patchShim(state.shim_dir);
      for (const [fname, st] of Object.entries(r)) {
        if (st === "patched") console.log(`  ✓ shim ${fname} 注入 / injected`);
        else if (st === "already_patched") console.log(`  - shim ${fname} 已注入 / already injected`);
        else if (st === "missing") console.log(`  - shim ${fname} 不存在 / missing`);
        else console.log(`  ⚠ shim ${fname}: ${st}`);
      }
    } else {
      console.log("  ⚠ 未定位 shim 目录，跳过注入");
    }
    console.log("");
    console.log("全部完成 / All done。重启 dsh 生效 / Restart dsh to take effect.");
    // CLI 这条路径不经过面板 HTTP，HTTP 审计记不到，这里补一条。
    logAudit("cli.apply", {
      hosts: hosts.length,
      applied: report.filter((r) => r.status === "applied").length,
      already: report.filter((r) => r.status === "already").length,
      total: report.length,
    }, state.dsh_home);
  } else if (mode === "--revert") {
    if (state.ai_base || core.enumeratePatchAiBases().length) {
      const { reverted, errors } = await core.revertAllHosts({ hosts: base ? [base] : undefined });
      for (const p of reverted) console.log(`  ✓ 已还原 / Reverted ${p}`);
      for (const [p, e] of errors) console.log(`  ⚠ 还原失败 ${p}: ${e}`);
      if (reverted.length === 0) console.log("  - 没有补丁备份可还原 / no patch backup");
      logAudit("cli.revert", { reverted: reverted.length, errors: errors.length }, state.dsh_home);
    }
    if (state.shim_dir) {
      const r = await core.revertShim(state.shim_dir);
      for (const [fname, st] of Object.entries(r)) {
        if (st === "reverted" || st === "stripped_inject") console.log(`  ✓ shim ${fname}: ${st}`);
        else console.log(`  - shim ${fname}: ${st}`);
      }
    }
    console.log("");
    console.log("回滚完成 / Revert done。重启 dsh 后恢复 / restart to restore.");
    console.log("注: prompt-inject.md 保留（用户文件）/ prompt-inject.md kept (user file)");
  } else if (mode === "--uninstall") {
    const { uninstallPurge } = await import("../lib/uninstall.js");
    const result = await uninstallPurge();
    if (result.applied) console.log("  已检测到补丁，已还原回原版。");
    else console.log("  未检测到已应用补丁，仍会清除插件文件。");
    if (result.override?.removed) console.log(`  已删除 ${result.override.path}`);
    if (result.stripped?.length) console.log(`  已从 profile 移除: ${result.stripped.join(", ")}`);
    for (const e of result.errors || []) console.log(`  ⚠ ${e}`);
    if (!result.ok) {
      console.log("  卸载中止：还原失败，插件文件未删除。");
      process.exit(1);
    }
    console.log("");
    console.log("卸载完成。请重启 dsh。");
    logAudit("cli.uninstall", {
      ok: Boolean(result.ok),
      applied: Boolean(result.applied),
      errors: (result.errors || []).length,
    }, state.dsh_home);
  } else if (mode === "--edit") {
    const r = core.editOverride(state.dsh_home);
    if (!r.ok && r.needCreate) {
      await core.installOverride(state.dsh_home, true);
      console.log(`  ✓ 已创建默认注入文件：${state.override_path}`);
      core.editOverride(state.dsh_home);
    } else {
      console.log(`  → 已打开 ${r.editor} 编辑注入文件：${r.path}`);
    }
    console.log("  编辑完成后重启 dsh 生效。");
  } else {
    console.log("默认不清洗，使用 --apply 应用清洗。");
  }
}

main().catch((e) => {
  console.error("[dsh-purge] error:", e);
  process.exit(1);
});
