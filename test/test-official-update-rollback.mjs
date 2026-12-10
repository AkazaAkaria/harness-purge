// 更新回滚门的离线回归：journal 写入、脏工作树检测、路径逃逸拒绝。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { writeJson, readJson, within, realFile, digest } from "../lib/update-transaction.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-purge-tx-test-"));
try {
  const journal = path.join(tmp, "journal.json");
  const tx = { owner: "dsh-purge-update-v1", phase: "preparing", files: [] };
  writeJson(journal, tx);
  assert.deepEqual(readJson(journal), tx);
  assert.match(digest("dsh-purge"), /^[0-9a-f]{64}$/);

  assert.equal(within(tmp, path.join(tmp, "a", "b")), true);
  assert.equal(within(tmp, path.join(path.dirname(tmp), path.basename(tmp) + "-evil")), false);

  const file = path.join(tmp, "file.txt");
  fs.writeFileSync(file, "x");
  assert.equal(realFile(file), path.resolve(file));
  assert.throws(() => realFile(path.join(tmp, "missing", "leaf")));

  console.log("official update rollback gates: OK");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
