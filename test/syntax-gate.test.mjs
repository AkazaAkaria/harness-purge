// 语法闸门的纯逻辑验证：不依赖宿主，只依赖 node --check。
// 端到端（真实宿主沙箱 + 95 条补丁）见 test/manual/gate-e2e.mjs。
import test from "node:test";
import assert from "node:assert/strict";
import { checkSyntax, isCheckableSource } from "../lib/syntax-gate.js";

test("模块类型嗅探：ESM / CJS / 普通脚本都判合法", async () => {
  const esm = await checkSyntax("a.js", "import os from 'node:os';\nexport const x = 1;\n");
  assert.equal(esm.ok, true);

  const cjs = await checkSyntax("b.js", "const fs = require('fs');\nmodule.exports = { fs };\n");
  assert.equal(cjs.ok, true);

  const plain = await checkSyntax("c.js", "function f(a) { return a + 1; }\n");
  assert.equal(plain.ok, true);

  // 顶层 await 只在 ESM 合法；按 CJS 解析会失败，双 loader 重试要能救回来。
  const tla = await checkSyntax("d.js", "const v = await Promise.resolve(1);\nexport default v;\n");
  assert.equal(tla.ok, true);
});

test("括号 / 分号 / 截断都判失败", async () => {
  for (const src of [
    "export const x = 1;\n}\n",
    "module.exports = { a: 1 ;\n",
    "function f() {\n  return 1;\n",
  ]) {
    const r = await checkSyntax("bad.js", src);
    assert.equal(r.ok, false, `应当失败：${JSON.stringify(src)}`);
    assert.ok(r.detail && r.detail.length > 0, "失败必须带原因");
    assert.ok(!r.detail.includes("dsh-purge-syntax-"), "原因里不能带临时文件路径");
  }
});

test("非 JS 文件不解析", async () => {
  for (const fp of ["a.md", "a.json", "a.yml", "a.css"]) {
    assert.equal(isCheckableSource(fp), false);
    const r = await checkSyntax(fp, "not javascript {{{");
    assert.equal(r.ok, true);
  }
  assert.equal(isCheckableSource("a.mjs"), true);
  assert.equal(isCheckableSource("a.js"), true);
});

test("同一内容第二次命中缓存", async () => {
  const src = "export const cached = 1;\n";
  const t0 = Date.now();
  await checkSyntax("cache.js", src);
  const first = Date.now() - t0;
  const t1 = Date.now();
  const second = await checkSyntax("cache.js", src);
  const cachedMs = Date.now() - t1;
  assert.equal(second.ok, true);
  assert.ok(cachedMs < first, `缓存应快于首次（${cachedMs}ms vs ${first}ms）`);
});
