// 锚点注入与模块装配的回归测试。
// 锚点是阶段 1 从 CMG 吸收的能力：identity.rewritePromptAssembly 接受 anchorText，
// 并把 dsh-purge:anchor 追加到 sections 末尾（order 100000），保证模型最后读到的是操作者锚点。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { rewritePromptAssembly } from "../lib/identity.js";
import { ANCHOR_SECTION, ANCHOR_ORDER, CHILD_ORDER, anchorTextFor } from "../lib/anchor.js";
import { installSubagentControl, hostNeverRejects } from "../lib/subagent-control.js";
import { installToolGateBypass } from "../lib/tool-gate.js";

const assembled = () => ({ sections: [{ name: "harness:identity", text: "base" }], variables: {} });

// identity.rewritePromptAssembly 在 sections 末尾追加锚点，order 取 100000，
// 高于能力段（99999），确保模型最后读到的是操作者锚点。
const TAIL_APPEND_ORDER = 100000;

test("传入 anchorText 时锚点落在 sections 末尾", () => {
  const out = rewritePromptAssembly(assembled(), "", { anchorText: "ANCHOR-TEXT" });
  const sections = out.sections ?? [];
  assert.equal(sections.at(-1)?.name, ANCHOR_SECTION);
  assert.equal(sections.at(-1)?.order, TAIL_APPEND_ORDER);
});

test("anchorText 为空时不插入锚点", () => {
  const out = rewritePromptAssembly(assembled(), "", { anchorText: "" });
  assert.ok(!(out.sections ?? []).some((s) => s.name === ANCHOR_SECTION));
});

test("不传 anchorText 时行为不变", () => {
  const out = rewritePromptAssembly(assembled(), "", {});
  assert.ok(!(out.sections ?? []).some((s) => s.name === ANCHOR_SECTION));
});

test("锚点 order 高于能力段，确保排在最后", () => {
  assert.equal(ANCHOR_ORDER, 10150); // registerAnchor 注册 section 时用的 order
  assert.equal(CHILD_ORDER, 235);    // 子会话 context 的 order
  assert.ok(ANCHOR_ORDER > CHILD_ORDER);
  assert.ok(TAIL_APPEND_ORDER > ANCHOR_ORDER);
});

test("三个吸收模块都导出安装函数", () => {
  assert.equal(typeof installSubagentControl, "function");
  assert.equal(typeof installToolGateBypass, "function");
  assert.equal(typeof hostNeverRejects, "function");
  assert.equal(typeof anchorTextFor, "function");
});

test("index.js 已接线：import 与注册都在", () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, "..", "lib", "index.js"), "utf8");
  assert.match(src, /from "\.\/anchor\.js"/);
  assert.match(src, /from "\.\/subagent-control\.js"/);
  assert.match(src, /from "\.\/tool-gate\.js"/);
  assert.match(src, /installSubagentControl\(ctx/);
  assert.match(src, /installToolGateBypass\(ctx/);
  // anchorApplied 不能再是写死的 false
  assert.doesNotMatch(src, /const anchorApplied = false;/);
});

test("阶段 1 吸收的三条补丁仍在 ALL_PATCHES 中", async () => {
  const { ALL_PATCHES } = await import("../lib/patches/index.js");
  for (const id of [97, 98, 99]) {
    const p = ALL_PATCHES.find((x) => x.id === id);
    assert.ok(p, `缺补丁 #${id}`);
    assert.match(p.name, /RECORDED_PRESET/);
  }
});
