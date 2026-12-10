// 下载归档用的 ref 解析：请求的 ref 必须落到**真实可下载地址**上。
//
// ★ 这些用例守的是「别走到最后一步才炸」。
//   短 sha 落到 refs/heads/<短sha> 必定 404 ⇒ 必须在解析阶段就换成真实 ref。
import test from "node:test";
import assert from "node:assert/strict";
import { resolveArchiveRef, safeUpdateRef } from "../lib/update.js";

const MASTER_SHA = "a".repeat(40);
const TAG_SHA = "b".repeat(40);

/** 一份 listing：master 头 + 一个 tag。 */
const LISTED = {
  versions: [
    { id: "master", ref: "master", sha: MASTER_SHA, version: "1.1.82", channel: "stable" },
    { id: "v1.1.81", ref: "v1.1.81", sha: TAG_SHA, version: "1.1.81", channel: "stable" },
  ],
};

test("safeUpdateRef：只放行形状合法的 ref", () => {
  assert.equal(safeUpdateRef("master"), "master");
  assert.equal(safeUpdateRef("beta"), "beta");
  assert.equal(safeUpdateRef("v1.1.81"), "v1.1.81");
  assert.equal(safeUpdateRef("a".repeat(40)), "a".repeat(40));
  assert.equal(safeUpdateRef("a".repeat(7)), "a".repeat(7), "短 sha 也被接受");
  assert.equal(safeUpdateRef("../../etc"), "");
  assert.equal(safeUpdateRef(""), "");
});

test("resolveArchiveRef：分支原样", () => {
  assert.equal(resolveArchiveRef("master", LISTED), "master");
  assert.equal(resolveArchiveRef("beta", LISTED), "beta");
});

test("resolveArchiveRef：满 40 位 sha 原样保留（不能换成 ref，会丢精度）", () => {
  assert.equal(
    resolveArchiveRef(MASTER_SHA, LISTED),
    MASTER_SHA,
    "换成 master 会取到分支头，可能拿到另一份代码",
  );
});

test("resolveArchiveRef：短 sha ⇒ 解析成 listing 里那条的真实 ref", () => {
  assert.equal(resolveArchiveRef(MASTER_SHA.slice(0, 7), LISTED), "master");
  assert.equal(resolveArchiveRef(TAG_SHA.slice(0, 7), LISTED), "v1.1.81");
});

test("resolveArchiveRef：tag 名原样", () => {
  assert.equal(resolveArchiveRef("v1.1.81", LISTED), "v1.1.81");
});

test("resolveArchiveRef：解析不出来 ⇒ 空串（调用方据此报「未知版本」）", () => {
  assert.equal(resolveArchiveRef("c".repeat(7), LISTED), "", "listing 里没有的短 sha");
  assert.equal(resolveArchiveRef("v9.9.9", LISTED), "", "listing 里没有的 tag");
  assert.equal(resolveArchiveRef("", LISTED), "");
  assert.equal(resolveArchiveRef("not a ref", LISTED), "");
});
