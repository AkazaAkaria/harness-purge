// lib/patch-overrides.js 回归：schema 过滤、mtime 缓存、单条读取、体积上限。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const imp = (rel) => import(pathToFileURL(path.join(import.meta.dirname, "..", rel)).href);

function tmpHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "patch-ov-"));
  fs.mkdirSync(path.join(home, "dsh-purge"), { recursive: true });
  return home;
}

function writeOverrides(home, obj) {
  const file = path.join(home, "dsh-purge", "patch-overrides.json");
  fs.writeFileSync(file, JSON.stringify(obj));
  return file;
}

test("无 home / 无文件返回 null", async () => {
  const { readOverrides } = await imp("lib/patch-overrides.js");
  assert.equal(readOverrides(""), null);
  assert.equal(readOverrides(tmpHome()), null);
});

test("只认数字键与字符串 pattern，过滤原型污染键", async () => {
  const { readOverrides, getPatternOverride } = await imp("lib/patch-overrides.js");
  const home = tmpHome();
  writeOverrides(home, {
    "1": { "0": { pattern: "P0" }, "2": { pattern: 42 }, x: { pattern: "bad" } },
    __proto__: { "0": { pattern: "poison" } },
    "nope": { "0": { pattern: "bad" } },
    "2": [],
  });
  const got = readOverrides(home);
  assert.deepEqual(got, { "1": { "0": { pattern: "P0" } } });
  assert.equal(getPatternOverride(home, 1, 0), "P0");
  assert.equal(getPatternOverride(home, 1, 2), "");
  assert.equal(({}).pattern, undefined);
});

test("mtime 变化后重读，未变化走缓存", async () => {
  const { readOverrides, clearOverrideCache } = await imp("lib/patch-overrides.js");
  const home = tmpHome();
  clearOverrideCache();
  const file = writeOverrides(home, { "5": { "1": { pattern: "old" } } });
  assert.equal(readOverrides(home)["5"]["1"].pattern, "old");
  writeOverrides(home, { "5": { "1": { pattern: "new" } } });
  // 同一毫秒写盘 mtime 可能相同，显式抬高 mtime 保证缓存键变化。
  const st = fs.statSync(file);
  fs.utimesSync(file, st.atime, new Date(st.mtimeMs + 1000));
  assert.equal(readOverrides(home)["5"]["1"].pattern, "new");
});

test("超大文件与坏 JSON 回退 null", async () => {
  const { readOverrides, clearOverrideCache } = await imp("lib/patch-overrides.js");
  const home = tmpHome();
  clearOverrideCache();
  const file = path.join(home, "dsh-purge", "patch-overrides.json");
  fs.writeFileSync(file, "x".repeat(131073));
  assert.equal(readOverrides(home), null);
  fs.writeFileSync(file, "{bad json");
  assert.equal(readOverrides(home), null);
});

test("文件名与锚点覆盖分开，避免概念混淆", async () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, "..", "lib", "patch-overrides.js"), "utf8");
  assert.match(src, /PATCH_OVERRIDES_FILE = "patch-overrides\.json"/);
  // 常量与实际拼路径处都不能指向锚点覆盖文件（注释里提到区分是允许的）。
  assert.doesNotMatch(src, /=\s*"anchor-overrides\.json"/);
  assert.match(src, /join\(String\(home\), "dsh-purge", PATCH_OVERRIDES_FILE\)/);
});
