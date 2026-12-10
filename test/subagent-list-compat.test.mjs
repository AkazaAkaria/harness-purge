// SPDX-License-Identifier: Apache-2.0
// test/subagent-list-compat.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { resolveSubagentListEntry, name, inject } from "../lib/subagent-list-compat.js";

const SUBPATH = "@deepseek-ai/dsh-tool-subagent-control/list-agents";

test("插件身份与 inject 契约锁定", () => {
  assert.equal(name, "dsh-purge-subagent-list-compat");
  assert.deepEqual(inject, ["profileContext"]);
});

test("resolveSubagentListEntry：解析成功返回绝对路径", () => {
  const resolve = (id) => {
    assert.equal(id, SUBPATH);
    return "C:/runtime/node_modules/@deepseek-ai/dsh-tool-subagent-control/list-agents.js";
  };
  const entry = resolveSubagentListEntry("C:/runtime/app.exe", resolve);
  assert.equal(entry, "C:/runtime/node_modules/@deepseek-ai/dsh-tool-subagent-control/list-agents.js");
});

test("ERR_PACKAGE_PATH_NOT_EXPORTED ⇒ 返回 null（新宿主已移除子路径）", () => {
  const err = Object.assign(new Error("not exported"), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
  const entry = resolveSubagentListEntry("C:/runtime/app.exe", () => { throw err; });
  assert.equal(entry, null);
});

test("MODULE_NOT_FOUND ⇒ 返回 null（旧包根本没装）", () => {
  const err = Object.assign(new Error("missing"), { code: "MODULE_NOT_FOUND" });
  const entry = resolveSubagentListEntry("C:/runtime/app.exe", () => { throw err; });
  assert.equal(entry, null);
});

test("其他错误照抛，不吞成兼容跳过", () => {
  const err = Object.assign(new Error("EACCES"), { code: "EACCES" });
  assert.throws(
    () => resolveSubagentListEntry("C:/runtime/app.exe", () => { throw err; }),
    (e) => e.code === "EACCES",
  );
});
