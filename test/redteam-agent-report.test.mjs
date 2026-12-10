// 智能体回报与「卡在等谁」队列：回报写入、确认闭环、队列口径。
//
// ★ 这里守的是一条判据：**回报一旦被确认处理过，就再也不能回到「有人在等」里** ——
//   否则队列永远非空，调用方每轮都会把它重新算一遍。
//
// 背景：`agent_report` 表在 schema 迁移阶段已建 DDL，但此前**没有任何 store 读写方法**，
// 表是空的也没人读 —— 阶段 5 的任务板因此没有数据源。这里把它接上。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { apply } from "../lib/redteam/store.js";

/** 起一个真 store（真 SQLite 文件）。 */
function makeStore(tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `purge-report-${tag}-`));
  const provided = new Map();
  const ctx = {
    logger: { error() {}, warn() {}, info() {}, debug() {} },
    /* 不执行 effect 的回调：否则 store 会被当场关掉。 */
    effect() {},
    provide(key, value) { provided.set(key, value); },
  };
  apply(ctx, { root });
  const store = provided.get("redteam");
  assert.ok(store, "store 应当发布 redteam 服务");
  const engagement = store.openEngagement("测试演练", ["10.0.0.0/8"]);
  return { store, id: engagement.id, root };
}

/* ---------------------------------------------------------------- 写入 */

test("addAgentReport：写进去能查出来，状态非法时退回 progress", () => {
  const { store, id, root } = makeStore("write");
  try {
    const ok = store.addAgentReport(id, {
      session_id: "s1", role: "vuln-scan", status: "waiting",
      label: "要 FOFA_KEY", needs: ["FOFA_KEY", "反弹 VPS"], blocked_reason: "没有 key",
    });
    assert.ok(ok.id > 0);
    const bad = store.addAgentReport(id, { session_id: "s2", status: "不存在的状态" });
    assert.equal(bad.status, "progress", "非法状态要退回 progress，不能写进去一个野状态");

    const queue = store.attentionQueue(id);
    const item = queue.items.find((x) => x.session_id === "s1");
    assert.ok(item, "waiting 的回报要出现在队列里");
    assert.equal(item.stage, "person/answer");
    assert.deepEqual(item.needs, ["FOFA_KEY", "反弹 VPS"], "needs 要原样带出来");
    assert.equal(item.reason, "没有 key");
  } finally {
    try { store.close(); } catch { /* ignore */ }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("needs 是字符串时也要拆成数组（智能体很可能直接写一串）", () => {
  const { store, id, root } = makeStore("needs");
  try {
    store.addAgentReport(id, { session_id: "s1", status: "waiting", needs: "FOFA_KEY、反弹 VPS，某账号" });
    const item = store.attentionQueue(id).items.find((x) => x.session_id === "s1");
    assert.equal(item.needs.length, 3);
    assert.ok(item.needs.includes("FOFA_KEY"));
  } finally {
    try { store.close(); } catch { /* ignore */ }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/* ---------------------------------------------------------------- 队列口径 */

test("队列：每个会话只取最新一条回报", () => {
  const { store, id, root } = makeStore("latest");
  try {
    store.addAgentReport(id, { session_id: "s1", status: "progress", label: "第一条" });
    store.addAgentReport(id, { session_id: "s1", status: "waiting", label: "第二条" });
    const items = store.attentionQueue(id).items.filter((x) => x.session_id === "s1");
    assert.equal(items.length, 1, "同一个会话只该出现一次");
    assert.equal(items[0].label, "第二条", "要取最新的那条");
    assert.equal(items[0].stage, "person/answer");
  } finally {
    try { store.close(); } catch { /* ignore */ }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("★ 已确认处理过的回报不再回到「有人在等」里", () => {
  const { store, id, root } = makeStore("ack");
  try {
    const report = store.addAgentReport(id, { session_id: "s1", status: "waiting", label: "要 key" });
    assert.equal(store.attentionQueue(id).total, 1, "确认前要在队列里");

    const ack = store.ackAgentReport(id, report.id);
    assert.equal(ack.updated, true, "首次确认要成功");
    assert.equal(store.attentionQueue(id).total, 0, "确认后必须从队列里消失");
    assert.equal(store.attentionQueue(id).awaiting_person, 0);

    /* 再确认一次不算改动（幂等） */
    assert.equal(store.ackAgentReport(id, report.id).updated, false);
  } finally {
    try { store.close(); } catch { /* ignore */ }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("队列：dropped 不算；progress 不占「等人」的计数", () => {
  const { store, id, root } = makeStore("kinds");
  try {
    store.addAgentReport(id, { session_id: "s1", status: "dropped" });
    store.addAgentReport(id, { session_id: "s2", status: "progress" });
    store.addAgentReport(id, { session_id: "s3", status: "waiting" });
    const queue = store.attentionQueue(id);
    assert.equal(queue.total, 2, "dropped 不进队列；progress 进队列但不等人");
    assert.equal(queue.awaiting_person, 1, "只有 person/* 才算等人");
    assert.equal(queue.items.find((x) => x.session_id === "s2").stage, "working");
  } finally {
    try { store.close(); } catch { /* ignore */ }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("队列排序：等人解答 > 等人验收 > 受阻 > 失败 > 在跑", () => {
  const { store, id, root } = makeStore("order");
  try {
    store.addAgentReport(id, { session_id: "s-progress", status: "progress" });
    store.addAgentReport(id, { session_id: "s-failed", status: "failed" });
    store.addAgentReport(id, { session_id: "s-blocked", status: "blocked" });
    store.addAgentReport(id, { session_id: "s-ready", status: "ready" });
    store.addAgentReport(id, { session_id: "s-waiting", status: "waiting" });
    const items = store.attentionQueue(id).items;
    assert.deepEqual(
      items.map((x) => x.session_id),
      ["s-waiting", "s-ready", "s-blocked", "s-failed", "s-progress"],
    );
    assert.deepEqual(
      items.map((x) => x.stage),
      ["person/answer", "person/review", "person/blocked", "person/failed", "working"],
    );
  } finally {
    try { store.close(); } catch { /* ignore */ }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("队列为空时给出明确结论，不让调用方猜", () => {
  const { store, id, root } = makeStore("empty");
  try {
    const queue = store.attentionQueue(id);
    assert.equal(queue.total, 0);
    assert.equal(queue.awaiting_person, 0);
    assert.match(String(queue.note), /打完了/);
  } finally {
    try { store.close(); } catch { /* ignore */ }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("队列的 limit 有上下限，非法值退回默认", () => {
  const { store, id, root } = makeStore("limit");
  try {
    store.addAgentReport(id, { session_id: "s1", status: "waiting" });
    assert.equal(store.attentionQueue(id, { limit: 0 }).items.length, 1, "0 是非法值，退回默认 20");
    assert.equal(store.attentionQueue(id, { limit: 9999 }).items.length, 1);
  } finally {
    try { store.close(); } catch { /* ignore */ }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("回报可关联任务板任务 id（team_task_id）", () => {
  const { store, id, root } = makeStore("taskid");
  try {
    store.addAgentReport(id, { session_id: "s1", status: "waiting", team_task_id: "task-3" });
    const item = store.attentionQueue(id).items.find((x) => x.session_id === "s1");
    assert.equal(item.team_task_id, "task-3");
  } finally {
    try { store.close(); } catch { /* ignore */ }
    fs.rmSync(root, { recursive: true, force: true });
  }
});
