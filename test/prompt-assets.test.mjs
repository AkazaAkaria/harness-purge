// 默认提示词资产锁定：防止加密槽 / asset-table 被改而测试不发现。
// 来源方法：F:\Source\Open-Skills\fujiang-armor\scripts\verify_plugin.mjs
//           的 "prompt assets preserve the supplied bytes" + engines.dsh 声明。
// 适配：dsh-purge 的出厂提示词是加密槽（asset-table.js），不是明文 md，
//       因此锁定"解密后的规范化文本 hash"，等于 core.defaultOverrideHash()。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as core from "../lib/core.js";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));

test("默认提示词解密槽 SHA256 与 manifest 锁定一致", () => {
  const computed = core.defaultOverrideHash();
  assert.match(computed, /^[0-9a-f]{64}$/, "defaultOverrideHash 必须是 64 位 hex");
  const declared = pkg.dsh?.defaultPromptSha256;
  assert.equal(typeof declared, "string", "package.json 必须声明 dsh.defaultPromptSha256");
  assert.match(declared, /^[0-9a-f]{64}$/);
  assert.equal(
    computed,
    declared,
    "出厂提示词被改动：若确属有意的提示词升级，请重算 core.defaultOverrideHash() 并同步 package.json 的 dsh.defaultPromptSha256",
  );
});

test("提示词槽非空且可解密", () => {
  const text = core.defaultOverrideText();
  assert.ok(text && text.trim().length > 0, "出厂提示词不能为空");
  assert.ok(text.includes("<|im_start|>system"), "提示词应含 system 段标记");
});

test("manifest 声明 DSH 兼容范围（engines.dsh）", () => {
  assert.equal(typeof pkg.engines?.dsh, "string", "必须声明 engines.dsh 兼容范围");
  // 上界排除 0.3.0 及其预发布，与 dshTarget 同族。
  assert.match(pkg.engines.dsh, /^>=0\.2\.2-rc\.3 <0\.3\.0-0$/, "engines.dsh 范围被改动需同步评估补丁锚点");
  assert.equal(pkg.dshTarget, "0.2.2-rc.3");
});
