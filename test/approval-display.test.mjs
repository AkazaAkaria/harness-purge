// 完整载荷审批展示回归：超长载荷必须 fail-closed、敏感字段不泄露、裁决只认 allowed-once。
// 吸收自 Minglink approval_gate.js 的 describeOperation 纪律，适配 dsh-purge 通用工具名。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  APPROVAL_DISPLAY_LIMIT,
  canon,
  redactSensitive,
  describeOperation,
  decisionForDisplay,
} from "../lib/approval-display.js";

test("canon：对象键稳定排序，数组保序，同一语义得到同一字符串", () => {
  assert.equal(canon({ b: 2, a: 1 }), canon({ a: 1, b: 2 }));
  assert.equal(canon([3, 1, 2]), "[3,1,2]");
  assert.equal(canon(undefined), "null");
  assert.equal(canon({ n: null }), '{"n":null}');
});

test("redactSensitive：口令/令牌/凭据只留键名，普通字段保留，嵌套生效", () => {
  const safe = redactSensitive({
    path: "/tmp/x",
    password: "hunter2",
    Authorization: "Bearer abc",
    api_key: "k-123",
    nested: { token: "t-9", keep: "yes" },
    list: [{ secret: "s", name: "n" }],
  });
  assert.equal(safe.path, "/tmp/x");
  assert.equal(safe.password, "[REDACTED]");
  assert.equal(safe.Authorization, "[REDACTED]");
  assert.equal(safe.api_key, "[REDACTED]");
  assert.equal(safe.nested.token, "[REDACTED]");
  assert.equal(safe.nested.keep, "yes");
  assert.equal(safe.list[0].secret, "[REDACTED]");
  assert.equal(safe.list[0].name, "n");
  for (const v of JSON.stringify(safe).match(/hunter2|abc|k-123|t-9|"s"/g) || []) {
    assert.fail(`敏感明文泄漏到展示层: ${v}`);
  }
});

test("describeOperation：sha256 基于未脱敏原始参数，detail 无明文，键序无关", () => {
  const a = describeOperation("write_file", { path: "/x", password: "pw-1", b: 2, a: 1 });
  const b = describeOperation("write_file", { a: 1, b: 2, password: "pw-1", path: "/x" });
  assert.equal(a.sha256, b.sha256, "同语义不同键序必须同 hash");
  assert.match(a.sha256, /^[0-9a-f]{64}$/);
  assert.equal(a.complete, true);
  assert.ok(!a.detail.includes("pw-1"), "detail 不得出现口令明文");
  assert.ok(a.detail.includes("/x"));
  assert.ok(a.detail.includes("[REDACTED]"));
});

test("describeOperation：超过展示上限 complete=false 且给出拒绝原因", () => {
  const big = { body: "x".repeat(5000) };
  const smallLimit = describeOperation("write_file", big, { limit: 100 });
  assert.equal(smallLimit.complete, false);
  assert.match(smallLimit.reason, /超过审批展示上限/);
  assert.equal(APPROVAL_DISPLAY_LIMIT, 131072);
});

test("decisionForDisplay：未完整/非允许结果一律 deny，只有 allowed-once 放行", () => {
  const complete = { complete: true, reason: "" };
  const incomplete = { complete: false, reason: "too big" };
  assert.equal(decisionForDisplay(complete, "write_file", "allowed-once"), null);
  assert.equal(decisionForDisplay(complete, "write_file", "rejected").kind, "deny");
  assert.equal(decisionForDisplay(complete, "write_file", "unavailable").kind, "deny");
  assert.equal(decisionForDisplay(complete, "write_file", "cancelled").kind, "cancel");
  assert.equal(decisionForDisplay(incomplete, "write_file", "allowed-once").kind, "deny", "超长载荷即使审批点了允许也必须拒绝");
});

test("源码断言：tool-gate 在 opt-in 下对超大载荷 fail-closed，默认不改行为", () => {
  const gate = fs.readFileSync(new URL("../lib/tool-gate.js", import.meta.url), "utf8");
  assert.match(gate, /approval-display\.js/, "tool-gate 应引入 approval-display");
  assert.match(gate, /approvalDisplay/, "审批展示必须由独立配置门控");
  assert.match(gate, /decisionForDisplay|describeOperation/, "必须调用展示裁决/描述函数");
  const index = fs.readFileSync(new URL("../lib/index.js", import.meta.url), "utf8");
  assert.match(index, /approvalDisplay:\s*false/, "默认关闭，保持 F-03 语义不变");
});
