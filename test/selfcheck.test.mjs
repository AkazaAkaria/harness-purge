// 分层自检回归：证明"补丁 applied ≠ 能力层生效"的判定纪律。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ALL_PATCHES } from "../lib/patches/index.js";
import { BYPASS_LAYERS, tallyPatchStatus, rollupLayers, selfCheck } from "../lib/selfcheck.js";

const REAL_IDS = new Set(ALL_PATCHES.map((p) => p.id));

test("BYPASS_LAYERS 覆盖全部 95 个真实补丁，每个 id 恰好一层、无幽灵 id", () => {
  assert.equal(REAL_IDS.size, 95, "补丁总数应冻结为 95");
  const seen = new Map();
  for (const layer of BYPASS_LAYERS) {
    const ids = new Set([...(layer.ids || []), ...(layer.optionalIds || [])]);
    for (const id of ids) {
      assert.ok(REAL_IDS.has(id), `出现不存在的补丁 id ${id}（层：${layer.title}）`);
      assert.ok(!seen.has(id), `补丁 ${id} 同时落在「${seen.get(id)}」与「${layer.title}」`);
      seen.set(id, layer.title);
    }
  }
  for (const p of ALL_PATCHES) assert.ok(seen.has(p.id), `补丁 ${p.id} 未被任何层覆盖`);
  assert.equal(seen.size, REAL_IDS.size, "分层覆盖数应等于补丁总数");
});

test("rollupLayers 空状态/未定位宿主绝不折叠成全部通过", () => {
  const noHost = rollupLayers({}, false);
  assert.ok(noHost.length > 0);
  assert.ok(noHost.every((l) => l.state !== "ok"), "无宿主时没有一层应判为 ok");
  const hostNoStatus = rollupLayers({}, true);
  assert.ok(hostNoStatus.every((l) => l.state === "unknown"), "读不到状态时层状态应为 unknown");
  assert.ok(!hostNoStatus.every((l) => l.ok));
  const withError = rollupLayers({}, true, { statusError: "ENOENT" });
  assert.ok(withError.every((l) => l.state !== "ok"), "读取失败时层不得判为 ok");
  assert.match(withError[0].note, /读取补丁状态失败/);
});

test("rollupLayers 显式漂移/缺失判 broken，pending 不误判 broken", () => {
  const status = Object.fromEntries(ALL_PATCHES.map((p) => [p.id, "applied"]));
  status[3] = "drifted";
  status[17] = "missing_file";
  status[7] = "pending";
  const layers = rollupLayers(status, true);
  const flat = layers.flatMap((l) => l.broken.map((b) => b.id));
  assert.ok(flat.includes(3), "drifted 应进 broken");
  assert.ok(flat.includes(17), "missing_file 应进 broken");
  const pending = layers.flatMap((l) => l.pending);
  assert.ok(pending.includes(7), "pending 应进 pending 列表");
  assert.ok(!flat.includes(7), "pending 不应误报 broken");
});

test("全量 applied 时所有层通过", () => {
  const status = Object.fromEntries(ALL_PATCHES.map((p) => [p.id, "applied"]));
  const layers = rollupLayers(status, true);
  assert.ok(layers.every((l) => l.ok), "全部补丁 applied 时每个宿主层应 ok");
  const tally = tallyPatchStatus(status);
  assert.equal(tally.applied, 95);
  assert.equal(tally.unknown, 0);
});

test("selfCheck 主入口：注入文件缺失不误判全绿，补上后转 ok", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-purge-selfcheck-"));
  try {
    const fakeCore = { patchStatus: async () => Object.fromEntries(ALL_PATCHES.map((p) => [p.id, "applied"])), ALL_PATCHES };
    const before = await selfCheck("F:/fake/base", tmp, { coreModule: fakeCore });
    assert.equal(before.ok, false, "注入文件缺失时整体应不通过");
    fs.writeFileSync(path.join(tmp, "prompt-inject.md"), "# dsh-purge\nidentity seed\n", "utf8");
    const after = await selfCheck("F:/fake/base", tmp, { coreModule: fakeCore });
    assert.equal(after.ok, true, "补丁与注入都就绪后应通过");
    assert.equal(after.state, "ok");
    assert.equal(after.summary.host.total > 0, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("selfCheck 主入口：patchStatus 抛错时保留失败证据，不静默全过", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-purge-selfcheck-"));
  try {
    fs.writeFileSync(path.join(tmp, "prompt-inject.md"), "seed\n", "utf8");
    const fakeCore = { patchStatus: async () => { throw new Error("host read boom"); }, ALL_PATCHES };
    const out = await selfCheck("F:/fake/base", tmp, { coreModule: fakeCore });
    assert.equal(out.ok, false);
    assert.notEqual(out.state, "ok");
    assert.ok(out.layers.some((l) => String(l.note).includes("host read boom")));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
