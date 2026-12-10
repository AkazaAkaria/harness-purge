// dsh-purge 分层自检：把 95 条补丁按语义折叠成"能力层"，回答
// "沙箱/审批/注入/身份/回退/网关"这些层是否真的在目标宿主上就绪，
// 而不是把"插件装上了 / 全部补丁 applied"当成"全部通过"。
//
// 来源：F:\Source\Open-Skills\kingcharleslzy-ai-dsh-purge\lib\selfcheck.js
//       的 rollupLayers / tallyPatchStatus / BYPASS_LAYERS 方法（结构/算法吸收，
//       patch id 映射按 dsh-purge 自己的 95 补丁重新编号；不复制其对
//       patch-state.mjs / permission-state.js / community.js / instance.js 的依赖）。
import fs from "node:fs";
import path from "node:path";
import { ALL_PATCHES } from "./patches/index.js";
import * as core from "./core.js";

/**
 * 每层对应 dsh-purge 的一组补丁。ids 用本仓 95 补丁的 id；
 * optionalIds 里的 id 缺失/不适用不会拖垮整层。
 * kind: host=宿主源码补丁，runtime=运行时提示词注入，config=profile 权限选择，layout=宿主磁盘布局。
 */
// 下列 id 全部取自本仓 lib/patches/index.js 的真实补丁表（95 条），按 name 语义归类。
// test/selfcheck.test.mjs 会断言：每个补丁 id 恰好落在一层，且没有不存在的 id。
export const BYPASS_LAYERS = Object.freeze([
  { ids: [1, 2, 3, 100], title: "工作区上下文注入", kind: "host",
    why: "工作区 AGENTS/CLAUDE 指令作为 system 段进入模型，不被作用域前缀压制" },
  { ids: [4, 25, 43], optionalIds: [71, 76], title: "官方身份剥离", kind: "host",
    why: "去掉官方 coding agent 身份句与内置预设身份；#71/#76 依预设而定" },
  { ids: [5, 11, 12, 33, 34, 48, 61, 63], title: "审批与拒绝话术中性化", kind: "host",
    why: "工具描述/提示词不再教模型'沙箱会拒绝、请审批、计划模式拦截'" },
  { ids: [6, 15, 16, 17], title: "沙箱与文件围栏", kind: "host",
    why: "命令不再被 bwrap 等 runner 包住、写文件不再被 FS_SANDBOX_DENIED 拦、edit 不再要求先 read" },
  { ids: [7, 8, 10], title: "默认权限策略", kind: "host",
    why: "默认 danger-full-access、审批默认 never（可被 UI 覆盖，不写死 env）" },
  { ids: [9, 13, 14, 35, 59], title: "审批自动放行", kind: "host",
    why: "审批门直接授信，rejected/cancelled/unavailable 不打断回合；Auto Review 不否决工具" },
  { ids: [36, 101], title: "工具升级/PTC 中性化", kind: "host",
    why: "FS 升级 schema 与 PTC 升级话术不再自我收窄" },
  { ids: [18, 19, 21, 22, 23], title: "工具上限与提醒放宽", kind: "host",
    why: "重复提醒/结果裁剪关闭、bash 等待恢复、read 上限与子代理深度放宽" },
  { ids: [24, 37, 70, 73], title: "预设与子代理不设锁", kind: "host",
    why: "preset fetch 打开、shell 预设网络保留、子代理 scope-lock 中性化" },
  { ids: [26, 28, 80], optionalIds: [28, 80], title: "极简/定制预设保留注入", kind: "host",
    why: "minimal 预设开放注入、保留 phase-1、官方工具集最小化" },
  { ids: [29, 50, 54], title: "外部内容与交付物中性化", kind: "host",
    why: "web/session 引用内容不降级只读，交付物文案不自我设限" },
  { ids: [30, 31, 64, 65], optionalIds: [30, 31, 64, 65], title: "Hooks 不否决回合", kind: "host",
    why: "装了 hooks 时 deny/steer/reject 不再否决整轮" },
  { ids: [32, 53], title: "Web 面身份与禁条中性化", kind: "host",
    why: "Web 面不再自称官方、不再禁止另起服务" },
  { ids: [40, 55, 66, 72, 74, 92], title: "注入不被预设覆盖", kind: "host",
    why: "complete 预设、首轮 assemble、每步 system 替换都保留 dsh-purge 注入" },
  { ids: [45, 46], optionalIds: [45, 46], title: "官方桌面更新接管", kind: "host",
    why: "官方更新 handoff 与 ASCII 处理受控，避免插件被更新覆盖" },
  { ids: [47, 49, 57, 69, 90, 91], title: "模型网关兼容", kind: "host",
    why: "OAuth 不插官方身份、developer/native system role 回退、stream 连接不被打坏" },
  { ids: [51, 52, 93, 94, 95], title: "新会话/日志/遥测默认", kind: "host",
    why: "新会话保持 full access；session log 与产品/会话遥测默认关闭" },
  { ids: [56, 58, 75, 77, 78], title: "回退不残留", kind: "host",
    why: "回退只藏被撤掉的那轮、标记不进模型请求、任务回收与 .bak 恢复" },
  { ids: [60, 62], title: "工具门 fail-open", kind: "host",
    why: "run_code / 无审批通道时放行（用户主动点拒绝仍拒绝）" },
  { ids: [85, 86, 87, 88, 89], title: "会话消息投递与挂载", kind: "host",
    why: "插话/排队 steer 走 next-step、assemble 用返回值、悬空注入块与 system 字段归位" },
  { ids: [38, 39, 42, 67, 68, 96, 97, 98, 99], title: "兼容别名与录制预设", kind: "host",
    why: "旧字段别名、消息节点守卫、office 资源兜底与录制预设保留" },
  { ids: [82, 83, 84], optionalIds: [82, 83, 84], title: "桌面宿主启动兜底", kind: "host",
    why: "缺 DSH_PROFILE 也能定位 profile；退出不弹崩溃框" },
]);

const NA_LIKE = new Set(["na", "not_applicable", "disabled", "off", "skipped"]);
const APPLIED = new Set(["applied"]);
const BROKEN = new Set(["drifted", "unmatched", "missing_file", "partial", "partial_applied"]);
const PENDING = new Set(["pending"]);

function categorize(statusText) {
  const s = String(statusText ?? "");
  if (APPLIED.has(s)) return "applied";
  if (NA_LIKE.has(s)) return "absent";
  if (PENDING.has(s)) return "pending";
  if (BROKEN.has(s)) return "broken";
  return "unknown";
}

export function tallyPatchStatus(status, patches = ALL_PATCHES) {
  const counts = { applied: 0, total: patches.length, na: 0, pending: 0, drifted: 0, unmatched: 0, missing_file: 0, unknown: 0 };
  for (const p of patches) {
    const s = String(status?.[p.id] ?? "unknown");
    if (s === "applied") counts.applied += 1;
    else if (s in counts && s !== "total") counts[s] += 1;
    else counts.unknown += 1;
  }
  return counts;
}

/**
 * 把 patchStatus 的逐补丁状态折叠成层。
 * 关键纪律：status 为空（读不到宿主）绝不能折叠成"全部通过"。
 */
export function rollupLayers(status, hasHost, options = {}) {
  const statusFailed = Boolean(options.statusError);
  // 全局事实优先于单层 optional：宿主没定位 / 状态表为空 / 读取失败时，
  // 任何层（包括全是 optional 的层）都不能折叠成 ok。
  const globalUnknown = statusFailed || !hasHost || !status || Object.keys(status).length === 0;
  const patches = options.patches || ALL_PATCHES;
  const meta = new Map(patches.map((p) => [p.id, p]));
  const layers = [];
  for (const layer of BYPASS_LAYERS) {
    const layerOptional = new Set(layer.optionalIds || []);
    const rows = layer.ids.map((id) => {
      const m = meta.get(id);
      return {
        id,
        optional: m ? Boolean(m.optional) : layerOptional.has(id),
        status: status?.[id] || (hasHost ? "unknown" : "unlocated"),
      };
    });
    const present = rows.filter((r) => !r.optional && categorize(r.status) !== "absent");
    const applied = rows.filter((r) => categorize(r.status) === "applied");
    const pending = rows.filter((r) => categorize(r.status) === "pending" && !r.optional);
    const broken = rows.filter((r) => categorize(r.status) === "broken" && !r.optional);
    const unknown = globalUnknown || rows.some((r) => categorize(r.status) === "unknown" && !r.optional);
    const absent = rows.filter((r) => categorize(r.status) === "absent");
    const state = broken.length ? "broken"
      : unknown ? "unknown"
        : pending.length ? "pending"
          : "ok";
    layers.push({
      title: layer.title, why: layer.why, kind: layer.kind, ids: layer.ids,
      ok: state === "ok", state,
      applied: applied.length, required: present.length, total: rows.length,
      pending: pending.map((r) => r.id),
      absent: absent.map((r) => r.id),
      broken: broken.map((r) => ({ id: r.id, status: r.status })),
      note: statusFailed
        ? `读取补丁状态失败：${options.statusError}；本层未被核对`
        : unknown ? "宿主未定位或状态不完整，无法核对本层；不代表补丁未生效"
          : absent.length === rows.length ? "目标插件/预设未安装，本层不适用"
            : "",
    });
  }
  return layers;
}

function runtimeLayer(dshHome) {
  let file = "";
  let text = "";
  try {
    file = core.findOverrideFile(dshHome);
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    return { file, bytes: 0, ok: false, note: `注入文件不可读：${e.message}` };
  }
  const bytes = Buffer.byteLength(text, "utf8");
  return {
    file, bytes, ok: bytes > 0,
    note: bytes > 0 ? `注入文件 ${bytes} 字节，作为 dsh-purge section 参与 system prompt 组装`
      : "注入文件为空：插件能加载但没有内容可注入",
  };
}

/**
 * 分层自检主入口。
 * @param aiBase 目标宿主 @deepseek-ai 根（空则只做运行时/布局层）。
 * @param dshHome DSH 数据目录（默认 core.findDshHome()）。
 */
export async function selfCheck(aiBase, dshHome = core.findDshHome(), options = {}) {
  const services = options.coreModule || core;
  let status = {};
  let statusError = "";
  if (aiBase) {
    try {
      status = await services.patchStatus(aiBase, services.ALL_PATCHES || ALL_PATCHES);
    } catch (e) {
      status = {};
      statusError = String(e?.message || e);
    }
  }
  const layers = rollupLayers(status, Boolean(aiBase), {
    statusError, patches: services.ALL_PATCHES || ALL_PATCHES,
  });

  // 未分组进任何层的必需补丁，若目标文件缺失，也要可见，不能被小计数掩盖。
  const grouped = new Set(BYPASS_LAYERS.flatMap((l) => l.ids));
  const missing = (services.ALL_PATCHES || ALL_PATCHES).filter(
    (p) => !grouped.has(p.id) && !p.optional && status?.[p.id] === "missing_file",
  );
  if (missing.length) {
    layers.push({
      title: "其他必需目标文件", kind: "host",
      why: "安装缺少必需目标文件，需要核对目标路径或安装完整性",
      ids: missing.map((p) => p.id), ok: false, state: "broken",
      applied: 0, total: missing.length, required: missing.length,
      pending: [], broken: missing.map((p) => ({ id: p.id, status: "missing_file" })),
    });
  }

  const runtime = runtimeLayer(dshHome);
  layers.push({
    title: "运行时提示词注入", kind: "runtime", ids: [],
    why: "prompt-inject.md 作为 dsh-purge section 每步重贴进 system prompt",
    ok: runtime.ok, state: runtime.ok ? "ok" : "broken",
    applied: runtime.ok ? 1 : 0, total: 1, required: 1,
    pending: [], broken: runtime.ok ? [] : [{ id: "inject", status: "empty" }],
    detail: runtime,
  });

  const byKind = (kind) => layers.filter((l) => l.kind === kind && l.applicable !== false);
  const summarize = (list) => ({ ok: list.every((l) => l.ok), passed: list.filter((l) => l.ok).length, total: list.length });
  const failed = layers.filter((l) => !l.ok);
  const brokenLayers = layers.filter((l) => l.state === "broken");
  const pendingLayers = layers.filter((l) => l.state === "pending");
  const unknownLayers = layers.filter((l) => l.state === "unknown");
  return {
    ok: failed.length === 0,
    state: brokenLayers.length ? "broken" : pendingLayers.length ? "pending"
      : unknownLayers.length ? "unknown" : "ok",
    needsApply: brokenLayers.length === 0 && pendingLayers.length > 0,
    summary: {
      host: summarize(byKind("host")),
      runtime: summarize(byKind("runtime")),
      pending: { layers: pendingLayers.length, patches: pendingLayers.reduce((n, l) => n + l.pending.length, 0) },
      broken: { layers: brokenLayers.length },
      unknown: { layers: unknownLayers.length },
    },
    patch: tallyPatchStatus(status, services.ALL_PATCHES || ALL_PATCHES),
    layers,
    hints: failed.map((l) => ({
      title: l.title,
      action: l.kind === "runtime"
        ? "写入 prompt-inject.md 或在插件设置里保存一次提示词"
        : l.state === "unknown"
          ? "宿主未定位或状态不完整；先确认 DSH_BASE / PURGE_DSH_CLI，不据此重装"
          : "对照 docs/patch-order.md 检查该层补丁锚点",
    })),
  };
}
