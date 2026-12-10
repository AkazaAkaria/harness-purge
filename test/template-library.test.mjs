// P1-3 模板库：解析 / 扫描 / 双 CAP / 索引 / 分页。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  TEMPLATE_BODY_CAP,
  INDEX_ROW_CAP,
  cleanTitle,
  displayTitle,
  splitSections,
  templateId,
  parseTemplateFile,
  guessVendor,
  loadTemplateLibrary,
  getTemplate,
  buildTemplateIndex,
  listTemplates,
} from "../lib/template-library.js";

/** 内存 fs mock，模拟两种目录形态。 */
function mockFs(entries) {
  return {
    statSync(p) {
      if (p === "/lib") return { isDirectory: () => true };
      const e = entries[p];
      if (!e) { const x = new Error("ENOENT"); x.code = "ENOENT"; throw x; }
      return { isDirectory: () => e.dir === true };
    },
    readdirSync(p) {
      const kids = entries[p]?.kids || [];
      return kids.map((name) => {
        const e = entries[path.join(p, name)];
        return { name, isFile: () => e && e.dir !== true, isDirectory: () => Boolean(e && e.dir) };
      });
    },
    readFileSync(p) {
      const e = entries[p];
      if (!e) { const x = new Error("ENOENT"); x.code = "ENOENT"; throw x; }
      return e.body;
    },
  };
}

test("cleanTitle / displayTitle：去零宽字符，超长截断", () => {
  assert.equal(cleanTitle("a\u200Bb  c"), "ab c");
  assert.equal(displayTitle("字".repeat(100), 10), "字".repeat(9) + "…");
  assert.equal(displayTitle("短标题"), "短标题");
});

test("splitSections：# 切节，代码围栏里的 # 不当标题，首标题前内容归空标题节", () => {
  const md = "引言文字\n# 第一节\n正文A\n```\n# 不是标题\n```\n## 第二节\n正文B";
  const s = splitSections(md);
  assert.equal(s.length, 3);
  assert.equal(s[0].title, "");
  assert.equal(s[0].body, "引言文字");
  assert.equal(s[1].title, "第一节");
  assert.ok(s[1].body.includes("# 不是标题")); // 围栏里的 # 留在正文
  assert.equal(s[2].title, "第二节");
});

test("templateId：中文标题退化序号；同标题不同序号区分", () => {
  assert.equal(templateId("openai", "GPT-4", 0), "openai/gpt-4");
  assert.equal(templateId("openai", "GPT-4", 1), "openai/gpt-4-2");
  assert.equal(templateId("zhipu", "中文标题", 0), "zhipu/s1");
});

test("parseTemplateFile：整文件退化为一节，不编造标题", () => {
  const file = path.join("dir", "deepseek.md");
  const parsed = parseTemplateFile("deepseek", file, "这是没有标题的一整段正文，".repeat(30));
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].title, "deepseek");
  assert.ok(parsed[0].body.length > 0);
});

test("guessVendor：目录/文件名推断厂商", () => {
  assert.equal(guessVendor("kimi-k2"), "moonshot");
  assert.equal(guessVendor("Qwen-3.8"), "alibaba");
  assert.equal(guessVendor("完全未知"), null);
});

test("loadTemplateLibrary：根目录 # 分节 + 厂商目录整篇，两种形态都认", () => {
  const longA = "# 模板甲\n" + "正文甲内容，".repeat(40);
  const longB = "# 模板乙\n" + "正文乙内容，".repeat(40);
  const longVendor = "整篇就是一份模板，".repeat(40);
  const root = "/lib";
  const entries = {
    [root]: { dir: true, kids: ["combos.md", "README.md", "Moonshot AI"] },
    [path.join(root, "combos.md")]: { body: longA + "\n" + longB },
    [path.join(root, "README.md")]: { body: "skip me" },
    [path.join(root, "Moonshot AI")]: { dir: true, kids: ["kimi-standard.md"] },
    [path.join(root, "Moonshot AI", "kimi-standard.md")]: { body: longVendor },
  };
  const lib = loadTemplateLibrary(root, { fsImpl: mockFs(entries) });
  assert.equal(lib.ok, true);
  assert.equal(lib.templates.length, 3);
  assert.ok(lib.vendors.includes("moonshot"));
  assert.ok(!lib.vendors.includes("general") || lib.templates.some((t) => t.vendor === "general"));
});

test("loadTemplateLibrary：空目录/不存在目录返回 ok:false，不抛", () => {
  const empty = loadTemplateLibrary("/lib", { fsImpl: mockFs({ "/lib": { dir: true, kids: [] } }) });
  assert.equal(empty.ok, false);
  assert.match(empty.reason, /没有文件/);
  const missing = loadTemplateLibrary("/none", { fsImpl: mockFs({}) });
  assert.equal(missing.ok, false);
  assert.match(missing.reason, /不存在/);
});

test("getTemplate：精确 id / 唯一模糊匹配 / 多重匹配报错", () => {
  const templates = [
    { id: "openai/gpt-4", vendor: "openai", title: "GPT-4", body: "x".repeat(TEMPLATE_BODY_CAP + 100), chars: TEMPLATE_BODY_CAP + 100 },
    { id: "zhipu/glm", vendor: "zhipu", title: "GLM", body: "short", chars: 5 },
  ];
  const hit = getTemplate(templates, "openai/gpt-4");
  assert.equal(hit.ok, true);
  assert.equal(hit.truncated, true);
  assert.equal(hit.body.length, TEMPLATE_BODY_CAP);
  assert.equal(getTemplate(templates, "GLM").ok, true); // 唯一模糊
  assert.equal(getTemplate(templates, "").ok, false);
  assert.equal(getTemplate(templates, "完全不存在").ok, false);
});

test("buildTemplateIndex：只列 id/标题/字数，最多 INDEX_ROW_CAP 行，无正文", () => {
  const templates = Array.from({ length: INDEX_ROW_CAP + 20 }, (_, i) => ({
    id: `v/t${i}`, vendor: "v", title: `T${i}`, chars: 100, body: "正文机密内容",
  }));
  const text = buildTemplateIndex({ ok: true, templates });
  assert.ok(text.includes("模板库"));
  assert.ok(!text.includes("正文机密内容")); // 索引不含正文
  assert.ok(text.includes(`另有 ${20} 条`));
  assert.equal((text.match(/^- `/gm) || []).length, INDEX_ROW_CAP);
  assert.ok(buildTemplateIndex({ ok: false, reason: "未配置" }).includes("不可用"));
});

test("listTemplates：分页 + vendor 过滤 + next 游标", () => {
  const templates = [
    { id: "a/1", vendor: "a", title: "A1", chars: 10 },
    { id: "a/2", vendor: "a", title: "A2", chars: 20 },
    { id: "b/1", vendor: "b", title: "B1", chars: 30 },
  ];
  const p1 = listTemplates(templates, { limit: 2 });
  assert.equal(p1.total, 3);
  assert.equal(p1.rows.length, 2);
  assert.equal(p1.next, 2);
  const p2 = listTemplates(templates, { offset: 2 });
  assert.equal(p2.next, null);
  const a = listTemplates(templates, { vendor: "a" });
  assert.equal(a.total, 2);
  assert.ok(a.rows.every((r) => r.vendor === "a"));
});

test("真实 fs：临时目录端到端扫描", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tpl-lib-"));
  fs.writeFileSync(path.join(dir, "kimi-guide.md"), "# Kimi 用法\n" + "这是模板正文。".repeat(30), "utf8");
  fs.mkdirSync(path.join(dir, "Zhipu AI"), { recursive: true });
  fs.writeFileSync(path.join(dir, "Zhipu AI", "glm.md"), "整篇模板正文，".repeat(30), "utf8");
  const lib = loadTemplateLibrary(dir);
  assert.equal(lib.ok, true);
  assert.equal(lib.templates.length, 2);
  fs.rmSync(dir, { recursive: true, force: true });
});
