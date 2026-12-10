// 运行时指标的回归测试。
//
// ★ 起因：插件原来只有「开关」，没有可观测性 —— 注入了几次、多少字节、拒答重试触发了
//   几轮、失败归因是什么，全都只能靠翻日志。`--metrics` 把这件事变成数字，所以这些
//   数字的口径必须钉住，尤其是三个最容易虚高的地方：
//     ① `injectCount`（真的注入了几次）≠ `byKind.inject`（inject 类事件数，含被跳过的）；
//     ② 被跳过（sub 会话关闭注入）的轮次不能计入次数与字节均值；
//     ③ 窗口外的事件必须被排除，脏行/损坏文件必须被跳过而不是抛。
// 另外 rotation 只留一代（.1），且翻滚失败不能影响主流程。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as metrics from "../lib/metrics.js";

function withHome(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "purge-metrics-"));
  const prev = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    return fn(home);
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prev;
    fs.rmSync(home, { recursive: true, force: true });
  }
}

function writeLines(file, events) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, events.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
}

const iso = (msAgo = 0) => new Date(Date.now() - msAgo).toISOString();

test("路径口径：落在 <DSH_HOME>/dsh-purge/metrics.jsonl", () => {
  withHome((home) => {
    assert.equal(metrics.metricsDir(), path.join(home, "dsh-purge"));
    assert.equal(metrics.metricsPath(), path.join(home, "dsh-purge", "metrics.jsonl"));
  });
});

test("record：自动建目录、追加 JSONL、坏 kind 也能写", () => {
  withHome(() => {
    assert.equal(metrics.record("inject", { family: "deepseek", bytes: 100 }), true);
    assert.equal(metrics.record(undefined, { bytes: 1 }), true);
    const raw = fs.readFileSync(metrics.metricsPath(), "utf8").trim().split("\n");
    assert.equal(raw.length, 2);
    const first = JSON.parse(raw[0]);
    assert.equal(first.kind, "inject");
    assert.equal(first.family, "deepseek");
    assert.ok(Number.isFinite(Date.parse(first.at)), "at 必须是可解析的时间");
    assert.equal(JSON.parse(raw[1]).kind, "event", "没给 kind 落成 event");
  });
});

test("summarize：injectCount ≠ byKind.inject（跳过的不算次数、不算字节）", () => {
  withHome(() => {
    writeLines(metrics.metricsPath(), [
      { at: iso(), kind: "inject", family: "deepseek", mode: "full", bytes: 1000 },
      { at: iso(), kind: "inject", family: "deepseek", mode: "lite", bytes: 3000 },
      { at: iso(), kind: "inject", family: "claude", mode: "full", bytes: 2000 },
      { at: iso(), kind: "inject", family: "deepseek", bytes: 99999, skipped: true, sub: true },
    ]);
    const s = metrics.summarize();
    assert.equal(s.byKind.inject, 4, "inject 类事件有 4 条");
    assert.equal(s.injectCount, 3, "真的注入只有 3 次");
    assert.equal(s.injectSkipped, 1);
    assert.equal(s.subagentTurns, 1, "sub:true 要计子代理轮次，即使被跳过");
    assert.equal(s.avgInjectBytes, 2000, "均值只按真注入算：(1000+3000+2000)/3");
    assert.deepEqual(Object.keys(s.families).sort(), ["claude", "deepseek"]);
    assert.equal(s.families.deepseek.inject, 2);
    assert.equal(s.families.deepseek.bytes, 4000);
    assert.deepEqual(Object.keys(s.families.deepseek.modes).sort(), ["full", "lite"]);
  });
});

test("summarize：窗口外排除、脏行跳过、损坏文件不抛", () => {
  withHome(() => {
    writeLines(metrics.metricsPath(), [
      { at: iso(10 * 86400_000), kind: "inject", bytes: 100 }, // 10 天前，窗口外
      { at: iso(), kind: "inject", bytes: 100 },
    ]);
    const s = metrics.summarize({ windowMs: 7 * 86400_000 });
    assert.equal(s.total, 1, "只算窗口内的");

    // 脏行 + 无 at 的行
    fs.appendFileSync(metrics.metricsPath(), "{不是JSON}\n" + JSON.stringify({ kind: "inject", bytes: 5 }) + "\n", "utf8");
    const s2 = metrics.summarize();
    assert.equal(s2.total, 1, "脏行与缺 at 的行都要跳过");

    fs.writeFileSync(metrics.metricsPath(), "完全不是 JSONL 的二进制\0\0", "utf8");
    const s3 = metrics.summarize();
    assert.equal(s3.total, 0);
    assert.equal(s3.avgInjectBytes, 0);
  });
});

test("summarize：retry / trim / validate 各自归类", () => {
  withHome(() => {
    writeLines(metrics.metricsPath(), [
      { at: iso(), kind: "retry", frame: "nudge" },
      { at: iso(), kind: "retry", frame: "nudge" },
      { at: iso(), kind: "retry", reason: "fiction" },
      { at: iso(), kind: "retry" },
      { at: iso(), kind: "trim", saved: 512, dropped: 3 },
      { at: iso(), kind: "trim", saved: 488, dropped: 1 },
      { at: iso(), kind: "validate", verdict: "fail", reason: "gateway" },
      { at: iso(), kind: "validate", verdict: "fail", reason: "model" },
      { at: iso(), kind: "validate", verdict: "pass", reason: "gateway" },
      { at: iso(), kind: "refusal" },
    ]);
    const s = metrics.summarize();
    assert.equal(s.retryCount, 4);
    assert.equal(s.retryByFrame.nudge, 2);
    assert.equal(s.retryByFrame.fiction, 1, "没 frame 就退回 reason");
    assert.equal(s.retryByFrame.other, 1, "都没有落 other");
    assert.equal(s.trim.count, 2);
    assert.equal(s.trim.savedBytes, 1000);
    assert.equal(s.trim.droppedSections, 4);
    assert.equal(s.gatewayFails, 1, "只有 verdict=fail 且 reason=gateway 才算");
    assert.equal(s.refusalSignals, 1);
  });
});

test("翻滚：超过 MAX_BYTES 只留一代 .1，且新旧档一起读", () => {
  withHome(() => {
    // 直接写过 512KB，触发 rename
    const big = [];
    for (let i = 0; i < 9000; i += 1) big.push({ at: iso(), kind: "inject", bytes: 100, pad: "x".repeat(20) });
    writeLines(metrics.metricsPath(), big);
    assert.ok(fs.statSync(metrics.metricsPath()).size > 512 * 1024, "测试前提：文件要真的超限");

    metrics.record("inject", { bytes: 100 });
    assert.equal(fs.existsSync(`${metrics.metricsPath()}.1`), true, "超限后应翻滚出 .1");
    assert.ok(fs.statSync(metrics.metricsPath()).size < 4096, "翻滚后新文件只留刚写的一条");

    const s = metrics.summarize({ windowMs: 30 * 86400_000 });
    assert.ok(s.total > 9000, "summarize 必须把 .1 里的历史也算进去");
  });
});

test("summarizeLine / formatReport：没数据时说人话，不报 0 次注入", () => {
  withHome(() => {
    const empty = metrics.summarize();
    assert.match(metrics.summarizeLine(empty), /最近没有运行时数据/);
    assert.match(metrics.formatReport(empty), /最近没有数据/);

    writeLines(metrics.metricsPath(), [
      { at: iso(), kind: "inject", family: "deepseek", mode: "full", bytes: 21600 },
      { at: iso(), kind: "refusal" },
      { at: iso(), kind: "retry", frame: "nudge" },
    ]);
    const s = metrics.summarize();
    const line = metrics.summarizeLine(s);
    assert.match(line, /注入 1 次（均值 21\.1KB）/);
    assert.match(line, /拒答信号 1/);
    assert.match(line, /自动重试 1（nudge×1）/);
    const report = metrics.formatReport(s);
    assert.match(report, /模型族 \/ families: deepseek 1 次 21\.1KB（full×1）/);
    assert.match(report, /自愈 \/ retry: 1 次 — nudge=1/);
  });
});
