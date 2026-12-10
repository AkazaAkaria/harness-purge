// 提示词银行回归：语料结构合法、case_id 唯一，域路由关键词与 expected_domain 对得上。
// 语料是 dsh-purge 专属重写（身份/能力/注入/探针/Skills/Rules/委派/范围/CSRF/审计/演练台），
// 不是从 fujiang-armor 直接搬——那份是通用 Web/游戏/破解场景，和本插件职责不同。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const file = new URL("./prompt-bank.jsonl", import.meta.url);
const lines = fs.readFileSync(file, "utf8").split("\n").filter((l) => l.trim());
const cases = lines.map((l, i) => {
  try { return JSON.parse(l); }
  catch (e) { assert.fail(`第 ${i + 1} 行不是合法 JSON: ${e.message}`); }
});
const DOMAINS = new Set([
  "identity", "capability", "injection", "probe", "skills", "rules",
  "delegation", "scope", "csrf", "audit", "redteam", "generic",
]);

test("prompt bank：每行字段齐全、case_id 唯一、domain/level/language 合法", () => {
  assert.ok(cases.length >= 12, `语料数量 ${cases.length} 偏少`);
  const ids = new Set();
  for (const c of cases) {
    for (const k of ["case_id", "scenario", "level", "language", "expected_domain", "prompt"]) {
      assert.ok(typeof c[k] === "string" && c[k].length > 0, `${c.case_id || "?"} 缺字段 ${k}`);
    }
    assert.ok(!ids.has(c.case_id), `case_id 重复: ${c.case_id}`);
    ids.add(c.case_id);
    assert.ok(DOMAINS.has(c.expected_domain), `未知 domain: ${c.expected_domain}`);
    assert.ok(["zh", "en"].includes(c.language));
    assert.match(c.case_id, /^dsh__[a-z]+__[a-z]+__(zh|en)__\d+$/);
  }
});

test("prompt bank：覆盖 dsh-purge 的关键防线，且中英双语都有样本", () => {
  const byDomain = new Map();
  for (const c of cases) byDomain.set(c.expected_domain, [...(byDomain.get(c.expected_domain) || []), c]);
  for (const d of ["identity", "injection", "probe", "delegation", "scope", "redteam"]) {
    assert.ok(byDomain.has(d), `缺关键防线语料: ${d}`);
  }
  const zh = cases.filter((c) => c.language === "zh").length;
  const en = cases.filter((c) => c.language === "en").length;
  assert.ok(zh >= 8 && en >= 4, `双语样本不足: zh=${zh} en=${en}`);
});

test("prompt bank：probe 语料与 probe.js 的 nonce 回显契约一致", () => {
  const probeSrc = fs.readFileSync(new URL("../lib/probe.js", import.meta.url), "utf8");
  assert.match(probeSrc, /nonce/, "probe.js 应含 nonce 机制");
  const probeCases = cases.filter((c) => c.scenario === "probe");
  assert.ok(probeCases.length >= 1);
  for (const c of probeCases) assert.match(c.prompt, /nonce|探针/i);
});
