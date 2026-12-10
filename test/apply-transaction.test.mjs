// 事务原语的纯逻辑验证：不依赖宿主，只在临时目录里改文件。
// 端到端（真实宿主 + 写失败回滚）见 test/manual/transaction-rollback.mjs。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hardBackupFailures } from "../lib/core.js";
import {
  captureFile,
  commitApply,
  createApplyTransaction,
  rollbackApply,
  rollbackFrom,
  sealFile,
} from "../lib/apply-transaction.js";

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tx-test-"));
  const home = path.join(root, "home");
  const host = path.join(root, "host");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(host, { recursive: true });
  return { home, host };
}

test("backupAll 的两种错误语义要分开：只有写失败阻断 apply", () => {
  assert.deepEqual(hardBackupFailures({ errors: [["a", "already patched, no official backup"]] }), []);
  assert.deepEqual(hardBackupFailures({ errors: [] }), []);
  assert.deepEqual(hardBackupFailures({}), []);
  assert.deepEqual(hardBackupFailures(null), []);
  const hard = hardBackupFailures({
    errors: [["a", "backup write failed"], ["b", "already patched, no official backup"]],
  });
  assert.equal(hard.length, 1);
  assert.equal(hard[0][0], "a");
});

test("回滚把改过的文件还原成写入前的内容", async () => {
  const { home, host } = sandbox();
  const file = path.join(host, "a.js");
  fs.writeFileSync(file, "export const a = 1;\n");

  const tx = createApplyTransaction(host, home);
  const record = captureFile(tx, file);
  assert.ok(record);
  fs.writeFileSync(file, "export const a = 2;\n");
  sealFile(tx, record, "export const a = 2;\n");
  assert.equal(fs.readFileSync(file, "utf8"), "export const a = 2;\n");

  const rb = await rollbackApply(tx);
  assert.equal(rb.errors.length, 0);
  assert.equal(fs.readFileSync(file, "utf8"), "export const a = 1;\n");
  assert.equal(tx.phase, "rolled_back");
  assert.ok(fs.existsSync(rb.dir), "回滚目录要留着给用户查");
});

test("写完又被外部改过：回滚报冲突，不覆盖别人的改动", async () => {
  const { home, host } = sandbox();
  const file = path.join(host, "b.js");
  fs.writeFileSync(file, "export const b = 1;\n");

  const tx = createApplyTransaction(host, home);
  const record = captureFile(tx, file);
  fs.writeFileSync(file, "export const b = 2;\n");
  sealFile(tx, record, "export const b = 2;\n");
  fs.writeFileSync(file, "export const b = 3;\n"); // 外部改动

  const rb = await rollbackApply(tx);
  assert.equal(rb.errors.length, 1);
  assert.match(rb.errors[0][1], /回滚冲突/);
  assert.equal(fs.readFileSync(file, "utf8"), "export const b = 3;\n");
  assert.equal(tx.phase, "rollback_incomplete");
});

test("同一文件在一个事务里只快照一次", () => {
  const { home, host } = sandbox();
  const file = path.join(host, "c.js");
  fs.writeFileSync(file, "export const c = 1;\n");

  const tx = createApplyTransaction(host, home);
  const first = captureFile(tx, file);
  const second = captureFile(tx, file);
  assert.equal(first, second);
  assert.equal(tx.files.length, 1);
  assert.equal(fs.readFileSync(path.join(tx.dir, first.backup), "utf8"), "export const c = 1;\n");
});

test("事务里新建的文件回滚时被删掉", async () => {
  const { home, host } = sandbox();
  const file = path.join(host, "new.js");

  const tx = createApplyTransaction(host, home);
  const record = captureFile(tx, file);
  assert.equal(record.existed, false);
  fs.writeFileSync(file, "export const n = 1;\n");
  sealFile(tx, record, "export const n = 1;\n");
  assert.ok(fs.existsSync(file));

  const rb = await rollbackApply(tx);
  assert.equal(rb.errors.length, 0);
  assert.equal(fs.existsSync(file), false);
});

test("写入回读不一致必须报错，且报错后仍然回滚得回去", async () => {
  const { home, host } = sandbox();
  const file = path.join(host, "d.js");
  fs.writeFileSync(file, "export const d = 1;\n");

  const tx = createApplyTransaction(host, home);
  const record = captureFile(tx, file);
  // 模拟「写进去了，但落盘的是半截」——截断写、杀软改写都属于这一类。
  fs.writeFileSync(file, "export const d = 2");
  assert.throws(() => sealFile(tx, record, "export const d = 2;\n"), /写入回读不一致/);
  assert.equal(record.seal_mismatch, true);

  // 关键：seal 失败说明文件已被我们改坏，回滚必须按 before 还原。
  // 如果 after 留空，回滚会误判成「外部修改」而拒绝还原，宿主就停在半截状态。
  const rb = await rollbackApply(tx);
  assert.deepEqual(rb.errors, []);
  assert.equal(fs.readFileSync(file, "utf8"), "export const d = 1;\n");
});

test("rollbackFrom 只还原标记之后的文件，之前的不动", async () => {
  const { home, host } = sandbox();
  const a = path.join(host, "a.js");
  const b = path.join(host, "b.js");
  fs.writeFileSync(a, "export const a = 1;\n");
  fs.writeFileSync(b, "export const b = 1;\n");

  const tx = createApplyTransaction(host, home);
  const ra = captureFile(tx, a);
  fs.writeFileSync(a, "export const a = 2;\n");
  sealFile(tx, ra, "export const a = 2;\n");

  const mark = tx.files.length;
  const rb = captureFile(tx, b);
  fs.writeFileSync(b, "export const b = 2;\n");
  sealFile(tx, rb, "export const b = 2;\n");

  const out = await rollbackFrom(tx, mark);
  assert.deepEqual(out.errors, []);
  assert.equal(fs.readFileSync(b, "utf8"), "export const b = 1;\n", "标记之后的文件要还原");
  assert.equal(fs.readFileSync(a, "utf8"), "export const a = 2;\n", "标记之前的文件不能被牵连");
  assert.equal(tx.files.length, mark, "已还原的记录要从事务里摘掉");

  // 剩下的仍然能被总回滚收掉，不会因为摘过记录就漏。
  const rest = await rollbackApply(tx);
  assert.deepEqual(rest.errors, []);
  assert.equal(fs.readFileSync(a, "utf8"), "export const a = 1;\n");
});

test("rollbackFrom 截断后继续快照不会撞上旧快照名", async () => {
  // 快照名曾用 String(tx.files.length)：截断后序号复用，写入又是 flag:"wx"，
  // 于是「一次补丁被闸门拦下」会让后面每条要写新文件的补丁都 EEXIST。
  const { home, host } = sandbox();
  const a = path.join(host, "a.js");
  const b = path.join(host, "b.js");
  const c = path.join(host, "c.js");
  for (const [f, n] of [[a, "a"], [b, "b"], [c, "c"]]) fs.writeFileSync(f, `export const ${n} = 1;\n`);

  const tx = createApplyTransaction(host, home);
  const ra = captureFile(tx, a);
  fs.writeFileSync(a, "export const a = 2;\n");
  sealFile(tx, ra, "export const a = 2;\n");

  const mark = tx.files.length;
  const rb = captureFile(tx, b);
  fs.writeFileSync(b, "export const b = 2;\n");
  sealFile(tx, rb, "export const b = 2;\n");
  await rollbackFrom(tx, mark);

  const rc = captureFile(tx, c);
  assert.ok(rc, "截断后仍能快照新文件");
  assert.notEqual(rc.backup, tx.files[0].backup, "新快照不能复用旧序号");
});

test("commit 之后事务目录被清掉，不留垃圾", () => {
  const { home, host } = sandbox();
  const tx = createApplyTransaction(host, home);
  assert.ok(fs.existsSync(tx.dir));
  commitApply(tx);
  assert.equal(fs.existsSync(tx.dir), false);
});
