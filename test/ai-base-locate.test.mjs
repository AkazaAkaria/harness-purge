// 宿主定位 + 入参面 + 补丁开关闸的回归测试。
//
// ★ 起因（2026-12-07 实测）：1.1.71 的 `findAiBase()` 在纯 Node 进程里恒 null ——
//   它内部走 `adapterFor(detectSurface())`，surface 恒落 "web"，然后 `findAiBaseWeb()`
//   因为目标在桌面安装目录里被 `isInsideDesktopInstall()` 挡掉，一路返回 null。
//   后果：终端里跑 `dsh-purge --status` 报「插件根未找到」，而同一台机器上
//   `patchStatus(<真路径>)` 却能正确读到 76/19 —— 说明**读文件那条路是好的，
//   只有定位与参数面坏了**。这组用例把修好的三条通路钉住：
//     ① `findAiBase({surface})` 认显式 surface，且 desktop / web 分槽不互相污染；
//     ② `gatherState({aiBase})` 认显式宿主，坏路径不再静默退回自动探测；
//     ③ `patchStatus()` 收对象入参不再抛 `The "path" argument must be of type string`。
//
// ★ 同时钉住方向：显式给了 aiBase 但路径不合法时必须**如实报没有**（source=explicit、
//   ai_base=null），不能偷偷退回自动探测 —— 那会让「我指定了一个错目录」看起来像成功。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  findAiBase,
  findAiBaseAny,
  gatherState,
  patchStatus,
  patchStatusDetail,
  patchGatePath,
  readPatchGate,
  patchEnabled,
  resetPathMemo,
  ALL_PATCHES,
} from "../lib/core.js";

/** 造一个「看得出是 @deepseek-ai 宿主」的最小目录：只要有 dsh-agent-instructions/lib 即可。 */
function makeFakeHost(over = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "purge-host-"));
  fs.mkdirSync(path.join(dir, "dsh-agent-instructions", "lib"), { recursive: true });
  fs.writeFileSync(path.join(dir, "dsh-agent-instructions", "lib", "index.js"), "const ORIGINAL = 1;\n", "utf8");
  for (const [rel, body] of Object.entries(over)) {
    const fp = path.join(dir, rel);
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(fp, body, "utf8");
  }
  return dir;
}

function makeFakeHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "purge-home-"));
}

const PROBE_PATCH = {
  id: 9101,
  name: "PROBE_LOCATE",
  layer: "代码",
  layer_en: "Code",
  file: "agent-instructions",
  replacements: [{ pattern: "const ORIGINAL = 1;", replace: "const ORIGINAL = 2;" }],
};

test("findAiBase：认显式 surface，desktop / web 分槽不互相污染", () => {
  resetPathMemo();
  // 不依赖本机装没装桌面版：两个槽各自返回自己那条路的结论，互不覆盖。
  const asDesktop = findAiBase({ surface: "desktop" });
  const asWeb = findAiBase({ surface: "web" });
  assert.equal(asDesktop === null || typeof asDesktop === "string", true);
  assert.equal(asWeb === null || typeof asWeb === "string", true);
  // 再取一次 desktop：槽里已有值就必须给回同一个值（证明没有和 web 抢槽）。
  assert.equal(findAiBase({ surface: "desktop" }), asDesktop);
});

test("findAiBaseAny：不指定 surface 时也要给出结果（desktop 优先，再 web 兜底带逃生口）", () => {
  resetPathMemo();
  const hit = findAiBaseAny();
  assert.equal(hit === null || typeof hit === "string", true);
  if (hit) assert.equal(fs.existsSync(path.join(hit, "dsh-agent-instructions", "lib")), true);
});

test("gatherState：显式 aiBase 生效，且坏路径如实报没有（不偷退回自动探测）", async () => {
  const host = makeFakeHost();
  const home = makeFakeHome();
  try {
    const ok = await gatherState({ aiBase: host, dshHome: home });
    assert.equal(ok.ai_base, path.normalize(host));
    assert.equal(ok.ai_base_source, "explicit");
    assert.ok(ok.patches_total > 0, "给了合法宿主就必须有分母");

    const bad = await gatherState({ aiBase: path.join(home, "nope"), dshHome: home });
    assert.equal(bad.ai_base, null);
    assert.equal(bad.ai_base_source, "explicit");
    assert.equal(bad.patches_total, 0);
  } finally {
    fs.rmSync(host, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("gatherState：类型宽容 —— 字符串当 aiBase、坏值不抛", async () => {
  const home = makeFakeHome();
  try {
    const s = await gatherState(path.join(home, "nope"));
    assert.equal(s.ai_base, null);
    assert.equal(s.ai_base_source, "explicit");
    // 传垃圾也不能炸
    const s2 = await gatherState({ surface: "web", dshHome: home });
    assert.equal(typeof s2.patch_status, "object");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("patchStatus：★对象入参不再抛「path must be of type string」", async () => {
  const host = makeFakeHost();
  try {
    for (const arg of [{ base: host }, { aiBase: host }, { path: host }, { dir: host }, host]) {
      const st = await patchStatus(arg, [PROBE_PATCH], { surface: "desktop" });
      assert.equal(st[PROBE_PATCH.id], "pending", `入参形态 ${JSON.stringify(arg)} 应能正常判定`);
    }
    // 垃圾入参继续容错，全部按「目标文件不存在」处理，而不是崩
    for (const arg of ["", null, {}, { base: "" }]) {
      const st = await patchStatus(arg, [PROBE_PATCH], { surface: "desktop" });
      assert.equal(st[PROBE_PATCH.id], "missing_file");
    }
  } finally {
    fs.rmSync(host, { recursive: true, force: true });
  }
});

test("patchStatusDetail：逐目标明细 + 计数，且 partial 只在 fileAllRequired 时出现", async () => {
  const host = makeFakeHost({
    "dsh-web-app/cordis.patch.yml": "const ORIGINAL = 1;\n",
  });
  try {
    const multi = {
      id: 9102,
      name: "PROBE_MULTI",
      layer: "代码",
      layer_en: "Code",
      file: ["agent-instructions", "web-app"],
      fileAllRequired: true,
      replacements: [{ pattern: "const ORIGINAL = 1;", replace: "const ORIGINAL = 2;" }],
    };
    const r = await patchStatusDetail(host, [multi], { surface: "desktop" });
    assert.equal(r.status[multi.id], "pending", "两个目标都还是原文，应为 pending");
    assert.equal(r.files[multi.id].length, 2, "两个目标各一行明细");
    for (const row of r.files[multi.id]) {
      assert.ok(row.key && row.path && row.status);
    }
    assert.equal(typeof r.counts, "object");
    assert.equal(r.counts.pending, 1);
  } finally {
    fs.rmSync(host, { recursive: true, force: true });
  }
});

test("patchStatus：fileAllRequired 的部分命中报 partial（不再被吞成 applied）", async () => {
  // partial 的成立条件很窄：必须有目标已落地、有目标没落地，且**没有** pending。
  // 所以第二个目标要造成 drifted（原文整段不见了），而不是 pending（pattern 还在）。
  const host = makeFakeHost({
    "dsh-agent-instructions/lib/index.js": "const ORIGINAL = 2;\n", // 已到目标态
    "dsh-web-app/cordis.patch.yml": "totally different text\n", // 漂移：pattern 整段没了
  });
  try {
    const multi = {
      id: 9103,
      name: "PROBE_PARTIAL",
      layer: "代码",
      layer_en: "Code",
      file: ["agent-instructions", "web-app"],
      fileAllRequired: true,
      // 判定「已落地」靠 markers（patchApplied），不是靠 replace 兜底 —— 真补丁都带 markers。
      markers: ["const ORIGINAL = 2;"],
      replacements: [{ pattern: "const ORIGINAL = 1;", replace: "const ORIGINAL = 2;" }],
    };
    const detail = await patchStatusDetail(host, [multi], { surface: "desktop" });
    assert.equal(detail.status[multi.id], "partial");
    const rows = detail.files[multi.id].map((r) => r.status).sort();
    assert.deepEqual(rows, ["applied", "drifted"], "一个已落地、一个漂移");
    // 同样的组合但没有 fileAllRequired：允许只落一部分，按 drifted 报（不会伪报 partial）
    const lenient = { ...multi, id: 9104, fileAllRequired: false };
    const d2 = await patchStatusDetail(host, [lenient], { surface: "desktop" });
    assert.equal(d2.status[lenient.id], "drifted");
  } finally {
    fs.rmSync(host, { recursive: true, force: true });
  }
});

test("补丁开关闸：disabled 不进分母、坏 JSON 当没配（宁可全开）", async () => {
  const home = makeFakeHome();
  const host = makeFakeHost();
  try {
    assert.equal(patchGatePath(home), path.join(home, "dsh-purge", "patch-gate.json"));
    assert.deepEqual(readPatchGate(home), { disabled: [], enabled: [] }, "文件不存在 = 全开");

    fs.mkdirSync(path.join(home, "dsh-purge"), { recursive: true });
    fs.writeFileSync(patchGatePath(home), JSON.stringify({ disabled: [PROBE_PATCH.id], enabled: [] }), "utf8");
    const gate = readPatchGate(home);
    assert.deepEqual(gate.disabled, [PROBE_PATCH.id]);
    assert.equal(patchEnabled(PROBE_PATCH, gate), false);
    assert.equal(patchEnabled({ id: 1 }, gate), true);

    const st = await patchStatus(host, [PROBE_PATCH], { surface: "desktop", gate });
    assert.equal(st[PROBE_PATCH.id], "disabled");

    // ★ 注意：gatherState 只遍历 ALL_PATCHES，探针补丁（9101）不在全表里，
    //   所以验证「关闭进不进分母」必须挑一条**真补丁**。#9 写 dsh-user-approval/lib/index.js，
    //   在假宿主上本来会是 missing_file，被 gate 关掉后必须变成 disabled 且不进分母。
    const REAL_ID = 9;
    fs.writeFileSync(
      patchGatePath(home),
      JSON.stringify({ disabled: [REAL_ID], enabled: [] }),
      "utf8",
    );
    const s = await gatherState({ aiBase: host, dshHome: home });
    assert.equal(s.patch_status[REAL_ID], "disabled");
    assert.equal(s.patches_disabled, 1);
    assert.equal(s.patch_counts.disabled, 1);
    // 关掉的补丁不进分母，也不进缺口
    assert.equal(s.patches_total, Object.keys(s.patch_status).length - s.patches_na - 1,
      "分母 = 全表里这里适用且未被关掉的条数");
    assert.equal(s.patch_status[REAL_ID] === "missing_file", false, "被关掉的不能报成文件缺失");

    // 坏 JSON 不能把整套补丁静默关掉
    fs.writeFileSync(patchGatePath(home), "{ disabled: [1, }", "utf8");
    assert.deepEqual(readPatchGate(home), { disabled: [], enabled: [] });
    const s2 = await gatherState({ aiBase: host, dshHome: home });
    assert.equal(s2.patches_disabled, 0);
    assert.equal(s2.patch_status[REAL_ID] === "disabled", false, "坏 JSON 之后必须恢复默认（全开）");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(host, { recursive: true, force: true });
  }
});

test("optIn / disabledByDefault 的补丁默认不打，被 enabled 点名才打", () => {
  assert.equal(patchEnabled({ id: 9201, optIn: true }, { disabled: [], enabled: [] }), false);
  assert.equal(patchEnabled({ id: 9201, optIn: true }, { disabled: [], enabled: [9201] }), true);
  assert.equal(patchEnabled({ id: 9202, disabledByDefault: true }, { disabled: [], enabled: [] }), false);
  assert.equal(patchEnabled({ id: 9202, disabledByDefault: true }, { disabled: [], enabled: [9202] }), true);
  // disabled 优先级最高：同时在两个列表里按关处理
  assert.equal(patchEnabled({ id: 9203 }, { disabled: [9203], enabled: [9203] }), false);
});

test("ALL_PATCHES 仍是 95 条全表（改代码不能顺手改补丁表）", () => {
  assert.equal(ALL_PATCHES.length, 95);
  const ids = ALL_PATCHES.map((p) => p.id);
  assert.equal(new Set(ids).size, ids.length, "补丁 id 不许重复");
  for (const missing of [20, 27, 41, 44, 79, 81]) {
    assert.equal(ids.includes(missing), false, `#${missing} 是历史缺号`);
  }
});
