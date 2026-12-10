// 技能文件的 frontmatter 契约测试。
// 阶段 2.2 合并后统一要求：分类前缀、category/tags、以及原有的 whenToUse/role/enabled。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const SKILLS_DIR = path.join(import.meta.dirname, "..", "skills", "redteam");

function parseFrontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  if (!m) return null;
  const fm = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (kv) fm[kv[1]] = kv[2].trim();
  }
  return { fm, body: text.slice(m[0].length) };
}

const skills = fs
  .readdirSync(SKILLS_DIR, { withFileTypes: true })
  .filter((d) => d.isFile() && d.name.endsWith(".md"))
  .map((d) => d.name.slice(0, -3))
  .sort();

test("技能文件数量为 40", () => {
  assert.equal(skills.length, 40);
});

test("每个技能都有可解析的 frontmatter 与一级内容", () => {
  for (const name of skills) {
    const file = path.join(SKILLS_DIR, name + ".md");
    assert.ok(fs.existsSync(file), `缺技能文件: ${name}`);
    const parsed = parseFrontmatter(fs.readFileSync(file, "utf8"));
    assert.ok(parsed, `frontmatter 解析失败: ${name}`);
    assert.ok(parsed.body.trim().length > 0, `正文为空: ${name}`);
  }
});

test("skill 名与文件名一致", () => {
  for (const name of skills) {
    const { fm } = parseFrontmatter(fs.readFileSync(path.join(SKILLS_DIR, name + ".md"), "utf8"));
    assert.equal(fm.name, name, `文件名与 name 不一致: ${name}`);
  }
});

test("description 带【分类】前缀", () => {
  for (const name of skills) {
    const { fm } = parseFrontmatter(fs.readFileSync(path.join(SKILLS_DIR, name + ".md"), "utf8"));
    assert.match(fm.description ?? "", /^【[^】]+】/, `缺分类前缀: ${name}`);
  }
});

test("category 与 tags 齐备", () => {
  for (const name of skills) {
    const { fm } = parseFrontmatter(fs.readFileSync(path.join(SKILLS_DIR, name + ".md"), "utf8"));
    assert.ok((fm.category ?? "").length > 0, `缺 category: ${name}`);
    assert.match(fm.tags ?? "", /^\[.+\]$/, `tags 应为数组字面量: ${name}`);
  }
});

test("category 与 description 前缀一致", () => {
  for (const name of skills) {
    const { fm } = parseFrontmatter(fs.readFileSync(path.join(SKILLS_DIR, name + ".md"), "utf8"));
    const prefix = /^【([^】]+)】/.exec(fm.description ?? "")?.[1];
    assert.equal(prefix, fm.category, `前缀与 category 不一致: ${name}`);
  }
});

test("whenToUse / role / enabled 齐备且 enabled 为 true", () => {
  for (const name of skills) {
    const { fm } = parseFrontmatter(fs.readFileSync(path.join(SKILLS_DIR, name + ".md"), "utf8"));
    assert.ok((fm.whenToUse ?? "").length > 0, `缺 whenToUse: ${name}`);
    assert.ok((fm.role ?? "").length > 0, `缺 role: ${name}`);
    assert.equal(fm.enabled, "true", `enabled 非 true: ${name}`);
  }
});

test("分级授权约束保留在侦察/验证/内网类技能中", () => {
  // 阶段 2.2 要求：分级口径不能被合并掉。
  // 资产面技能用 T0/T1/T2/T3；未授权利用按 P0/P1 优先级分级。
  for (const name of ["active-scan", "gogo-intranet", "nuclei-scan"]) {
    const text = fs.readFileSync(path.join(SKILLS_DIR, name + ".md"), "utf8");
    assert.match(text, /T0\/T1/, `${name} 缺少 T0/T1 分级约束`);
  }
  const unauth = fs.readFileSync(path.join(SKILLS_DIR, "unauth-exploit.md"), "utf8");
  assert.match(unauth, /RCE（P0/, "unauth-exploit 缺少 P0 优先级约束");
  assert.match(unauth, /（P1）/, "unauth-exploit 缺少 P1 优先级约束");
});

test("本地独有的安装说明未被 CMG 版本覆盖", () => {
  // CMG 删掉了 setup.sh 相关说明；本项目保留。
  const mustKeepSetupNote = ["active-scan", "chisel-tunnel", "fscan-intranet", "gogo-intranet", "shell-handler"];
  for (const name of mustKeepSetupNote) {
    const text = fs.readFileSync(path.join(SKILLS_DIR, name + ".md"), "utf8");
    assert.match(text, /setup\.sh|安装脚本/, `${name} 的安装说明被删掉了`);
  }
});
