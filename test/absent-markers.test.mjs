// absentMarkers / naWithout 引擎语义回归测试（2026-12-09 施工项 3）。
//
// ★ 语义源自 dsh-purge-021rc2（Apache-2.0 官方续更线），按本仓状态机独立重写：
//   - absentMarkers：声明的标记全部不在宿主 = 补丁已达成（删除型补丁的完成判据）。
//   - naWithout：判定锚不在 = 这份构建上本补丁无事可做，按 na 记（located file 口径）。
// ★ 021rc2 的测试纪律（test/patches.test.mjs:153-158）：naWithout 的 token 必含
//   "[dsh-purge]" 私有标记且真被某补丁产出 —— 防止未来拿官方原文当判定锚，
//   官方一改文案判定锚就悄悄失效。
import { test } from "node:test";
import assert from "node:assert/strict";
import { filePatchOutcome, rollupPatchStatus } from "../lib/core.js";
import { ALL_PATCHES } from "../lib/patches/index.js";

/** 删除型补丁：pattern 是本插件写进宿主的痕迹，absentMarkers 是删除完成的证据。 */
const DELETE_PATCH = {
  id: 9001,
  name: "PROBE_DELETE",
  file: "probe.js",
  replacements: [{ pattern: "  // [dsh-purge] legacy injected line\n", replace: "" }],
  absentMarkers: ["// [dsh-purge] legacy injected line"],
};

const NA_WITHOUT_PATCH = {
  id: 9002,
  name: "PROBE_NA_WITHOUT",
  file: "probe.js",
  naWithout: "const [dsh-purge] ANCHOR_V1 = 1;",
  replacements: [{ pattern: "const ORIGINAL = 1;", replace: "const ORIGINAL = 2;" }],
};

test("absentMarkers：标记全部不在 = applied（删除完成即达成）", () => {
  assert.equal(filePatchOutcome("const X = 1;\n", DELETE_PATCH), "applied");
});

test("absentMarkers：标记仍在 = 目标未达成，pattern 还中着按 pending 报", () => {
  const text = "const X = 1;\n  // [dsh-purge] legacy injected line\n";
  assert.equal(filePatchOutcome(text, DELETE_PATCH), "pending");
});

test("absentMarkers 与 forbid 并存：forbid 命中压过 absentMarkers，绝不误报 applied", () => {
  const p = { ...DELETE_PATCH, forbid: ["const BAD = 1;"] };
  // 文本无 absentMarkers 目标（删除达成）但含违禁标记：不得判 applied；
  // pattern 是自标注痕迹 → 落 skipped（无事可做的正常落点）。
  assert.equal(filePatchOutcome("const BAD = 1;\n", p), "skipped");
});

test("naWithout：判定锚不在 = na，不算失败也不算漂移", () => {
  assert.equal(filePatchOutcome("const OTHER = 1;\n", NA_WITHOUT_PATCH), "na");
});

test("naWithout：判定锚在 = 走正常判定（pattern 还中着 → pending）", () => {
  const text = "const [dsh-purge] ANCHOR_V1 = 1;\nconst ORIGINAL = 1;\n";
  assert.equal(filePatchOutcome(text, NA_WITHOUT_PATCH), "pending");
});

test("rollupPatchStatus：全部文件 na 且无写入 = 整条 na", () => {
  assert.equal(
    rollupPatchStatus({ applied: 0, already: 0, missing: 0, notFound: 0, na: 1, keyCount: 1 }),
    "na",
  );
});

test("rollupPatchStatus：na 与待活并存时待活优先（真问题必须露出）", () => {
  assert.equal(
    rollupPatchStatus({ applied: 0, already: 0, missing: 0, notFound: 1, na: 1, keyCount: 2 }),
    "pattern_not_found",
  );
});

test("rollupPatchStatus：na 与已写入并存时写入优先", () => {
  assert.equal(
    rollupPatchStatus({ applied: 1, already: 0, missing: 0, notFound: 0, na: 1, keyCount: 2 }),
    "applied",
  );
});

test("测试纪律：ALL_PATCHES 中任何 naWithout token 必含 [dsh-purge] 私有标记", () => {
  for (const p of ALL_PATCHES) {
    if (!p.naWithout) continue;
    assert.ok(
      String(p.naWithout).includes("[dsh-purge]"),
      `patch #${p.id} 的 naWithout 判定锚必须携带 [dsh-purge] 私有标记，禁止拿官方原文当锚`,
    );
  }
});
