// 诊断层自身的回归：静态 key 集必须覆盖补丁引用的全部 file key。
// 这类错误不会让任何测试变红，只会让补丁永远落不了地（#101 曾指向不存在的 tool-executor-ptc）。
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { ALL_PATCHES } from "../lib/patches/index.js";
import { staticTargetKeysFromRepo, deadFileKeys, referencedFileKeys, coverageAbsentKeys, dedupeSkillEntries } from "../lib/diagnostics.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const KEYS = staticTargetKeysFromRepo(ROOT);

test("补丁引用的 file key 都已登记（无死键）", () => {
  assert.deepEqual(deadFileKeys(ALL_PATCHES, KEYS), []);
});

test("静态 key 集包含动态构造的几个键", () => {
  // pi-ai-* 由 listPiAiApiFiles 动态产出，nestedTargetFiles 的四个键靠展开合并，
  // 只扫 targetFiles 字面量会漏掉它们。
  for (const key of [
    "pi-ai-completions",
    "pi-ai-anthropic-messages",
    "system-prompt-nested",
    "hooks-claude-code-nested",
    "api-session-controller-types",
    "dsh-tools-ptc",
  ]) {
    assert.ok(KEYS.includes(key), `静态 key 集缺少 ${key}`);
  }
});

test("#99 只挂在 types/agent.js 的键上", () => {
  const p99 = ALL_PATCHES.find((p) => p.id === 99);
  assert.deepEqual(p99.file, ["api-session-controller-types"]);
});

test("#71 是可选预设，没装时不报 missing_file", () => {
  const p71 = ALL_PATCHES.find((p) => p.id === 71);
  assert.equal(p71.optional, true);
});

test("referencedFileKeys 只保留补丁真引用的 key", () => {
  const keys = referencedFileKeys([
    { id: 1, file: "alpha" },
    { id: 2, file: ["beta", "alpha"] },
    { id: 3, file: "" },
    { id: 4 },
  ]);
  assert.deepEqual(keys, ["alpha", "beta"]);
  const real = referencedFileKeys(ALL_PATCHES);
  // 0 补丁引用的纯登记 key 不能进覆盖率分母。
  assert.equal(real.includes("agent-instructions-bootstrap"), false);
  assert.equal(real.includes("compaction-instant-client"), false);
  // 但实际被补丁引用的 key 必须在（status=null 退化为全集）。
  for (const key of ["user-approval-invariant", "system-prompt-nested", "tool-web-nested", "hooks-codex"]) {
    assert.ok(real.includes(key), `缺少被引用的 key ${key}`);
  }
});

test("coverageAbsentKeys 按引用补丁状态区分豁免与真实缺口", () => {
  const patches = [
    { id: 1, file: "main-path" },
    { id: 2, file: "variant-applied" },
    { id: 3, file: "variant-na" },
    { id: 4, file: "pending-path" },
    { id: 5, file: "mixed-variant" },
    { id: 6, file: "mixed-variant" },
  ];
  const status = {
    1: "applied", 2: "applied", 3: "na", 4: "pending", 5: "applied", 6: "drifted",
  };
  const referenced = referencedFileKeys(patches);
  const { exempt, missing } = coverageAbsentKeys(patches, status, referenced, ["main-path"]);
  // mixed-variant 有一个引用补丁是 drifted（还需工作），所以算真实缺口而非豁免。
  assert.deepEqual(exempt, ["variant-applied", "variant-na"]);
  assert.deepEqual(missing, ["mixed-variant", "pending-path"]);
});

test("dedupeSkillEntries：同名技能去重，目录形态优先", () => {
  const entries = [
    { name: "alpha", file: "skills/alpha.md", isDir: false },
    { name: "alpha", file: "skills/alpha/SKILL.md", isDir: true },
    { name: "beta", file: "skills/beta/SKILL.md", isDir: true },
    { name: "beta", file: "skills/beta.md", isDir: false },
  ];
  const { unique, duplicates } = dedupeSkillEntries(entries);
  assert.equal(duplicates, 2);
  assert.equal(unique.length, 2);
  // 同名两份都优先取目录形态（宿主按技能根顺序先加载它）。
  assert.equal(unique.find((e) => e.name === "alpha").file, "skills/alpha/SKILL.md");
  assert.equal(unique.find((e) => e.name === "beta").file, "skills/beta/SKILL.md");
  // 无重复时原样返回，不误计。
  const solo = dedupeSkillEntries([{ name: "gamma", file: "x", isDir: false }]);
  assert.equal(solo.duplicates, 0);
  assert.deepEqual(solo.unique.map((e) => e.name), ["gamma"]);
});
