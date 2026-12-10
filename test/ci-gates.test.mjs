// P0 第 5 步 CI 门禁的纯逻辑回归。
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {
  collectSourceFiles, syntaxGate, matrixGate, aggregate, CI_SOURCE_DIRS,
} from "../lib/ci-gates.js";

test("collectSourceFiles：只读指定目录、跳过 backup/node_modules/隐藏、相对路径用 /", () => {
  const tree = {
    "lib/a.js": 1, "lib/deep/b.mjs": 1, "lib/skip.cjs": 1,
    "bin/tool.js": 1, "scripts/gen.mjs": 1,
    "lib/.backup/old.js": 1, "lib/node_modules/x.js": 1, "lib/.hidden/h.js": 1,
    "client.js": 1, "README.md": 1,
  };
  const fsImpl = {
    readdirSync(dir) {
      // dir 是绝对路径，取相对 root 的部分
      const rel = path.relative("C:/root", dir).split(path.sep).join("/");
      const kids = new Map();
      for (const key of Object.keys(tree)) {
        if (!key.startsWith(rel + "/")) continue;
        const rest = key.slice(rel.length + 1);
        const [head, ...tail] = rest.split("/");
        kids.set(head, tail.length ? "dir" : "file");
      }
      return [...kids.entries()].map(([name, kind]) => ({
        name, isDirectory: () => kind === "dir", isFile: () => kind === "file",
      }));
    },
    existsSync(p) { return path.relative("C:/root", p).split(path.sep).join("/") === "client.js"; },
  };
  const files = collectSourceFiles({ root: "C:/root", fsImpl });
  assert.ok(files.includes("lib/a.js"));
  assert.ok(files.includes("lib/deep/b.mjs"));
  assert.ok(files.includes("bin/tool.js"));
  assert.ok(files.includes("scripts/gen.mjs"));
  assert.ok(files.includes("client.js"));
  assert.ok(!files.some((f) => f.includes(".backup") || f.includes("node_modules") || f.includes(".hidden")));
  assert.ok(!files.includes("README.md"));
  assert.equal(files.join("|"), [...files].sort().join("|"), "结果稳定排序");
});

test("syntaxGate：全通过 ok，失败逐文件记录", () => {
  const ok = syntaxGate(["a.js", "b.js"], (f) => ({ ok: f !== "b.js", error: f === "b.js" ? "SyntaxError" : "" }));
  assert.equal(ok.ok, false);
  assert.equal(ok.checked, 2);
  assert.deepEqual(ok.failures.map((f) => f.file), ["b.js"]);
  assert.equal(ok.failures[0].error, "SyntaxError");
  const all = syntaxGate(["a.js"], () => ({ ok: true }));
  assert.equal(all.ok, true);
  assert.equal(all.failures.length, 0);
  const thrown = syntaxGate(["x.js"], () => { throw new Error("boom"); });
  assert.equal(thrown.failures[0].error, "boom");
});

test("matrixGate：缺基线 FAIL", () => {
  const g = matrixGate({ baseline: [] });
  assert.equal(g.ok, false);
  assert.equal(g.reason, "missing-baseline");
});

test("matrixGate：clean 基线通过，drift 暴露 added/removed/changed", () => {
  const base = [
    { patch_id: 1, pattern_key: "0", dsh_target: "t1", status: "declared", pattern_sha256_12: "aaa" },
  ];
  const same = JSON.parse(JSON.stringify(base));
  const clean = matrixGate({ baseline: base, build: () => same });
  assert.equal(clean.ok, true);
  assert.equal(clean.counts.total, 1);

  const drifted = matrixGate({
    baseline: base,
    build: () => ([
      { patch_id: 1, pattern_key: "0", dsh_target: "t1", status: "hit", pattern_sha256_12: "aaa" },
      { patch_id: 2, pattern_key: "0", dsh_target: "t1", status: "declared", pattern_sha256_12: "bbb" },
    ]),
  });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.reason, "matrix-drift");
  assert.equal(drifted.counts.changed, 1);
  assert.equal(drifted.counts.added, 1);
});

test("matrixGate：targets 透传给 build", () => {
  let seen;
  matrixGate({
    baseline: [{ patch_id: 1, pattern_key: "0", dsh_target: "t1", status: "declared", pattern_sha256_12: "x" }],
    targets: ["t1", "t2"],
    build: (opts) => { seen = opts.targets; return []; },
  });
  assert.deepEqual(seen, ["t1", "t2"]);
});

test("aggregate：全绿才 ok", () => {
  assert.equal(aggregate([{ name: "a", ok: true }, { name: "b", ok: true }]).ok, true);
  const mixed = aggregate([{ name: "a", ok: true }, { name: "b", ok: false, detail: "x" }]);
  assert.equal(mixed.ok, false);
  assert.equal(mixed.gates.length, 2);
  assert.equal(mixed.gates[1].detail, "x");
  assert.ok(CI_SOURCE_DIRS.includes("lib"));
});
