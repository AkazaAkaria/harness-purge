// 红队 schema 的覆盖度/回报族表：建表、列、索引与迁移幂等。
//
// 背景：任务板与 Agent Teams 这条线依赖六张事实表（asset_coverage /
// host_coverage / host_finding / agent_report / data_proof / cleanup_item）。
// 缺表 ⇒ 任务板没有数据源，只能显示空队列；缺 agent_report 的两列 ⇒
// waiting 回报永生、无法与共享任务板对齐。
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { DDL, migrate } from "../lib/redteam/schema.js";

const TABLES = [
  "asset_coverage",
  "host_coverage",
  "host_finding",
  "agent_report",
  "data_proof",
  "cleanup_item",
];

function tableNames(db) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
}
function columnNames(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name);
}
function indexNames(db) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map((r) => r.name);
}

test("DDL 建出六张覆盖度/回报族表", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(DDL);
    const names = tableNames(db);
    for (const t of TABLES) {
      assert.ok(names.includes(t), `DDL 必须建出 ${t}`);
    }
  } finally {
    db.close();
  }
});

test("agent_report 带 acknowledged_at 与 team_task_id 两列", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(DDL);
    const cols = columnNames(db, "agent_report");
    assert.ok(cols.includes("acknowledged_at"), "必须有 acknowledged_at（回报确认态）");
    assert.ok(cols.includes("team_task_id"), "必须有 team_task_id（共享任务板关联）");
  } finally {
    db.close();
  }
});

test("索引齐备：agent_report 的 session / parent 与各覆盖表 asset 索引", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(DDL);
    const idx = indexNames(db);
    for (const want of [
      "ix_agent_report_session",
      "ix_agent_report_parent",
      "ix_asset_coverage_asset",
      "ix_host_coverage_asset",
      "ix_host_finding_asset",
    ]) {
      assert.ok(idx.includes(want), `必须建出索引 ${want}`);
    }
  } finally {
    db.close();
  }
});

test("DDL 重复执行不报错（幂等）", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(DDL);
    assert.doesNotThrow(() => db.exec(DDL), "DDL 必须可重复执行");
    assert.doesNotThrow(() => db.exec(DDL));
  } finally {
    db.close();
  }
});

test("老库缺列时 migrate 补齐 agent_report 两列", () => {
  const db = new DatabaseSync(":memory:");
  try {
    // 模拟老库：agent_report 存在但缺两列。
    db.exec(`CREATE TABLE agent_report (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      parent_session TEXT,
      role TEXT,
      label TEXT,
      status TEXT NOT NULL,
      blocked_reason TEXT,
      needs TEXT,
      summary TEXT,
      created_at TEXT
    )`);
    migrate(db);
    const cols = columnNames(db, "agent_report");
    assert.ok(cols.includes("acknowledged_at"), "migrate 必须补出 acknowledged_at");
    assert.ok(cols.includes("team_task_id"), "migrate 必须补出 team_task_id");
  } finally {
    db.close();
  }
});

test("migrate 可重复执行不抛错（老库 + 新库都安全）", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(DDL);
    assert.doesNotThrow(() => migrate(db), "migrate 在新库上必须可重复执行");
    assert.doesNotThrow(() => migrate(db));
    // 老库路径也走一遍
    const db2 = new DatabaseSync(":memory:");
    try {
      db2.exec(`CREATE TABLE agent_report (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, status TEXT NOT NULL)`);
      assert.doesNotThrow(() => migrate(db2));
      assert.doesNotThrow(() => migrate(db2));
    } finally {
      db2.close();
    }
  } finally {
    db.close();
  }
});

test("覆盖度表能写入并按 asset_id 反查（任务板的数据通路）", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(DDL);
    db.prepare(
      "INSERT INTO asset_coverage (asset_id, surface, web, status, updated_at) VALUES (?, ?, ?, ?, ?)",
    ).run(7, "done", "pending", "open", "2026-11-25T00:00:00Z");
    const row = db.prepare("SELECT * FROM asset_coverage WHERE asset_id = ?").get(7);
    assert.ok(row, "必须能按 asset_id 取回覆盖度");
    assert.equal(row.surface, "done");
    assert.equal(row.web, "pending");

    db.prepare(
      "INSERT INTO agent_report (session_id, status, acknowledged_at, team_task_id) VALUES (?, ?, ?, ?)",
    ).run("sess-1", "waiting", "2026-11-25T00:00:00Z", "task-3");
    const rep = db.prepare("SELECT * FROM agent_report WHERE session_id = ?").get("sess-1");
    assert.equal(rep.team_task_id, "task-3");
    assert.ok(rep.acknowledged_at, "确认态必须能落库");
  } finally {
    db.close();
  }
});
