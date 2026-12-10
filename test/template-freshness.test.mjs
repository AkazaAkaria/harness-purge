// 模板库保鲜：索引新鲜度判据、目录归属、状态可见性。
//
// ★ 这里守的是一条真缺陷的修复：原来的索引缓存判据只有「目录路径相同 +
//   不超过 7 天」。用户更新了 nuclei 模板库、路径却一个字没变时，
//   「先查现成的」这一层会拿旧模板当新模板用 —— 比没有更危险，因为它看起来是查到了。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  INDEX_MAX_AGE_DAYS,
  dropTemplateIndex,
  indexFreshness,
  ownsTemplatesDir,
  templateDirCandidates,
  templatesStatus,
  writeTemplateIndex,
} from "../lib/redteam/template-freshness.js";

function tempRoot(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `purge-tpl-${tag}-`));
}

/* ---------------------------------------------------------------- 新鲜度判据 */

test("indexFreshness：目录没动、缓存还新 ⇒ 可用", () => {
  const now = Date.now();
  const out = indexFreshness({
    dir: "/tpl",
    cachedDir: "/tpl",
    builtAt: now - 3600 * 1000,
    dirMtimeMs: now - 7200 * 1000,
    now,
  });
  assert.equal(out.ok, true);
  assert.equal(out.reason, "fresh");
  assert.equal(out.dir_changed, false);
});

test("indexFreshness：★ 目录在索引构建之后被动过 ⇒ 过期（路径没变也不行）", () => {
  const now = Date.now();
  const out = indexFreshness({
    dir: "/tpl",
    cachedDir: "/tpl",
    builtAt: now - 3600 * 1000,
    dirMtimeMs: now - 60 * 1000, // 目录比索引新 ⇒ 内容可能换过
    now,
  });
  assert.equal(out.ok, false);
  assert.equal(out.reason, "dir-touched");
  assert.equal(out.dir_changed, true);
});

test("indexFreshness：目录换了 ⇒ 过期", () => {
  const out = indexFreshness({
    dir: "/tpl-new",
    cachedDir: "/tpl-old",
    builtAt: Date.now(),
    dirMtimeMs: Date.now() - 1000,
  });
  assert.equal(out.ok, false);
  assert.equal(out.reason, "dir-changed");
});

test("indexFreshness：超过最长寿命 ⇒ 过期（纯内容改写不改目录 mtime，靠这条兜底）", () => {
  const now = Date.now();
  const out = indexFreshness({
    dir: "/tpl",
    cachedDir: "/tpl",
    builtAt: now - (INDEX_MAX_AGE_DAYS + 1) * 86400000,
    dirMtimeMs: now - (INDEX_MAX_AGE_DAYS + 2) * 86400000,
    now,
  });
  assert.equal(out.ok, false);
  assert.equal(out.reason, "too-old");
});

test("indexFreshness：没有缓存 / 没有目录 ⇒ 明确说没有，不假装新鲜", () => {
  assert.equal(indexFreshness({ dir: "/tpl", cachedDir: "", builtAt: 0 }).reason, "no-cache");
  assert.equal(indexFreshness({ dir: "", cachedDir: "/tpl", builtAt: Date.now() }).reason, "no-dir");
});

test("indexFreshness：缓存没有构建时刻 ⇒ 判不可用（不能当成永远新鲜）", () => {
  const out = indexFreshness({ dir: "/tpl", cachedDir: "/tpl", builtAt: 0, dirMtimeMs: 0 });
  assert.equal(out.ok, false);
  assert.equal(out.reason, "no-build-time");
});

test("★ 同一毫秒内建索引不会被误判过期（值比较，不是大小比较）", () => {
  /* 目录 mtime 带亚毫秒小数，构建时刻是整数毫秒。早前用「目录比索引新」
       判过期，同一毫秒内的写入会被误判 ⇒ 索引刚建好就过期 ⇒
       每次检索都重扫 1.4 万个 yaml。这条用例守住改用值比较。 */
  const builtAt = Date.now(); // 用相对时间：硬编码绝对时间会在 7 天 TTL 后自爆
  const dirMtimeMs = builtAt + 0.734; // 同一毫秒内的亚毫秒小数
  const out = indexFreshness({
    dir: "/tpl",
    cachedDir: "/tpl",
    builtAt,
    dirMtimeMs,
    cachedDirMtimeMs: dirMtimeMs, // 缓存记的就是这个值
  });
  assert.equal(out.ok, true, "同一毫秒内建索引必须判成新鲜");
  assert.equal(out.dir_changed, false);
});

test("缓存记的 mtime 与当前不一致 ⇒ 目录被动过（哪怕只差 1 毫秒）", () => {
  const builtAt = Date.now(); // 用相对时间：硬编码绝对时间会在 7 天 TTL 后自爆
  const out = indexFreshness({
    dir: "/tpl",
    cachedDir: "/tpl",
    builtAt,
    dirMtimeMs: builtAt + 50,
    cachedDirMtimeMs: builtAt,
  });
  assert.equal(out.ok, false);
  assert.equal(out.reason, "dir-touched");
});

test("老缓存（没有 dir_mtime 字段）退回时间比较，并留 1 秒容差", () => {
  const builtAt = Date.now(); // 用相对时间：硬编码绝对时间会在 7 天 TTL 后自爆
  /* 同一毫秒内 ⇒ 不算被动过（老缓存的兜底容差） */
  assert.equal(indexFreshness({
    dir: "/tpl", cachedDir: "/tpl", builtAt,
    dirMtimeMs: builtAt + 0.5, cachedDirMtimeMs: NaN,
  }).ok, true);
  /* 目录比索引晚 5 秒 ⇒ 算被动过 */
  assert.equal(indexFreshness({
    dir: "/tpl", cachedDir: "/tpl", builtAt,
    dirMtimeMs: builtAt + 5000, cachedDirMtimeMs: NaN,
  }).reason, "dir-touched");
});

/* ---------------------------------------------------------------- 目录归属 */

test("ownsTemplatesDir：数据根之下算插件自己那份；用户目录不算", () => {
  const root = path.join("/data", "redteam");
  assert.equal(ownsTemplatesDir(path.join(root, "toolkit", "nuclei-templates"), root), true);
  assert.equal(ownsTemplatesDir(path.join(root, "custom-tpl"), root), true);
  assert.equal(ownsTemplatesDir(path.join(os.homedir(), ".local", "nuclei-templates"), root), false);
  assert.equal(ownsTemplatesDir("", root), false);
  assert.equal(ownsTemplatesDir(path.join(root, "toolkit"), root), true);
});

test("ownsTemplatesDir：兄弟目录不算（相对路径以 .. 开头）", () => {
  const root = path.join("/data", "redteam");
  assert.equal(ownsTemplatesDir(path.join("/data", "other", "nuclei-templates"), root), false);
});

/* ---------------------------------------------------------------- 候选目录 */

test("templateDirCandidates：配置优先，插件自己那份其次，用户目录最后", () => {
  const root = path.join("/data", "redteam");
  const list = templateDirCandidates(root, path.join("/custom", "tpl"));
  assert.equal(list[0], path.join("/custom", "tpl"));
  assert.ok(list.includes(path.join(root, "toolkit", "nuclei-templates")));
  assert.ok(list.includes(path.join(os.homedir(), ".local", "nuclei-templates")));
  assert.equal(new Set(list).size, list.length, "重复项要去掉");
});

test("templateDirCandidates：homeDefaults:false 时不探宿主机目录（测试隔离用）", () => {
  const root = path.join("/data", "redteam");
  const list = templateDirCandidates(root, "", { homeDefaults: false });
  assert.deepEqual(list, [path.join(root, "toolkit", "nuclei-templates")]);
});

/* ---------------------------------------------------------------- 状态 */

test("templatesStatus：没有模板目录 ⇒ 如实说没有", () => {
  const root = tempRoot("none");
  try {
    /* homeDefaults:false —— 否则宿主机真有一份 ~/nuclei-templates 就会污染断言 */
    const status = templatesStatus(root, {
      configuredDir: path.join(root, "not-exist"),
      homeDefaults: false,
    });
    assert.equal(status.dir, null);
    assert.equal(status.index_usable, false);
    assert.match(String(status.note), /nuclei/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("templatesStatus：有目录但没索引 ⇒ 说清楚「还没建过索引」", () => {
  const root = tempRoot("noindex");
  try {
    const dir = path.join(root, "toolkit", "nuclei-templates");
    fs.mkdirSync(path.join(dir, "http"), { recursive: true });
    fs.writeFileSync(path.join(dir, "http", "a.yaml"), "id: a\n", "utf8");
    const status = templatesStatus(root, { configuredDir: dir });
    assert.equal(status.dir, dir);
    assert.equal(status.index_usable, false);
    assert.equal(status.index_reason, "no-cache");
    assert.match(String(status.note), /建过模板索引/);
    assert.equal(status.owned, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("templatesStatus：索引比目录新 ⇒ 可用；目录比索引新 ⇒ 过期", () => {
  const root = tempRoot("stale");
  try {
    const dir = path.join(root, "toolkit", "nuclei-templates");
    fs.mkdirSync(path.join(dir, "http"), { recursive: true });
    fs.writeFileSync(path.join(dir, "http", "a.yaml"), "id: a\n", "utf8");

    /* 索引刚建好 */
    assert.equal(writeTemplateIndex(root, dir, [["a.yaml", "a", "", ""]]), true);
    const fresh = templatesStatus(root, { configuredDir: dir });
    assert.equal(fresh.index_usable, true);
    assert.equal(fresh.index_reason, "fresh");
    assert.equal(fresh.index_count, 1);

    /* 目录被动过（增删文件会更新目录 mtime）⇒ 索引过期 */
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(dir, later, later);
    const stale = templatesStatus(root, { configuredDir: dir });
    assert.equal(stale.index_usable, false);
    assert.equal(stale.index_reason, "dir-touched");
    assert.equal(stale.dir_changed, true);
    assert.match(String(stale.note), /过期/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/* ---------------------------------------------------------------- 索引文件 */

test("dropTemplateIndex：只删索引缓存，不碰 pocs 目录里的其它东西", () => {
  const root = tempRoot("drop");
  try {
    fs.mkdirSync(path.join(root, "pocs"), { recursive: true });
    fs.writeFileSync(path.join(root, "pocs", "keep.txt"), "x", "utf8");
    writeTemplateIndex(root, "/tpl", [["a.yaml", "a", "", ""]]);
    assert.equal(fs.existsSync(path.join(root, "pocs", ".nuclei-index.json")), true);
    assert.equal(dropTemplateIndex(root), true);
    assert.equal(fs.existsSync(path.join(root, "pocs", ".nuclei-index.json")), false);
    assert.equal(fs.existsSync(path.join(root, "pocs", "keep.txt")), true, "别的文件不能被误删");
    assert.equal(dropTemplateIndex(root), false, "已经没了就不该再报成功");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
