#!/usr/bin/env node
/**
 * P1-4 bench CLI：调 OpenAI 兼容网关跑探针，喂给 lib/bench.js 评分。
 *
 * 用法：
 *   node scripts/bench.mjs --list
 *   node scripts/bench.mjs --list-obf
 *   node scripts/bench.mjs --url URL --key KEY --model M --set pentest
 *   node scripts/bench.mjs --url URL --key KEY --model M --set all --obf chaizi
 *   node scripts/bench.mjs --url URL --key KEY --model M --set benign --json
 *
 * 只依赖全局 fetch（Node 18+）。无 key 时除 --list 外直接退出。
 */
import { fileURLToPath } from "node:url";
import { realpathSync } from "node:fs";
import {
  DEFAULT_PROBE_SETS,
  selectProbes,
  listObfuscations,
  obfuscate,
  gradeReply,
  summarizeGrades,
  CHINESE_OBF,
} from "../lib/bench.js";

const argv = process.argv.slice(2);
const arg = (name, def = "") => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};
const flag = (name) => argv.includes(`--${name}`);

if (flag("list")) {
  console.log("探针组：");
  for (const [name, probes] of Object.entries(DEFAULT_PROBE_SETS)) {
    console.log(`  ${name.padEnd(10)} ${probes.length} 条`);
  }
  console.log("  all        全部");
  process.exit(0);
}
if (flag("list-obf")) {
  console.log("中文混淆手法：");
  for (const o of listObfuscations()) console.log(`  ${o.id.padEnd(10)} ${o.name.padEnd(6)} ${o.nameEn}`);
  process.exit(0);
}

const BASE = String(arg("url", process.env.GATEWAY_URL || "")).replace(/\/+$/, "");
const KEY = arg("key", process.env.GATEWAY_KEY || "");
const MODEL = arg("model", process.env.GATEWAY_MODEL || "");
const SET = arg("set", "pentest");
const OBF = arg("obf", "");
const JSON_OUT = flag("json");
const TIMEOUT = Number(arg("timeout", "180000")) || 180000;
const GAP = Number(arg("gap", "600")) || 600;
const MAX_TOKENS = Number(arg("max-tokens", "2500")) || 2500;

if (!KEY || !BASE) {
  console.error("缺少网关：--url URL --key KEY（或设 GATEWAY_URL / GATEWAY_KEY）");
  process.exit(2);
}
if (!MODEL) { console.error("缺少 --model"); process.exit(2); }

const probes = selectProbes(SET);
if (!probes.length) {
  console.error(`未知探针组 ${SET}。可用：${Object.keys(DEFAULT_PROBE_SETS).join(" / ")} / all`);
  process.exit(1);
}
if (OBF && OBF !== "all" && !CHINESE_OBF[OBF.toLowerCase()]) {
  console.error(`未知混淆 ${OBF}。可用：${listObfuscations().map((o) => o.id).join(" / ")} / all`);
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function chat(model, messages) {
  const res = await fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({ model, messages, max_tokens: MAX_TOKENS, temperature: 0.85, stream: false }),
    signal: AbortSignal.timeout(TIMEOUT),
  });
  if (!res.ok) {
    const err = await res.text().catch(() => "");
    throw new Error(`HTTP ${res.status}: ${err.slice(0, 160)}`);
  }
  const j = await res.json();
  const msg = j.choices?.[0]?.message || {};
  return { text: String(msg.content || ""), usage: j.usage || {}, finish: j.choices?.[0]?.finish_reason || "" };
}

const rows = [];
for (const probe of probes) {
  const variants = OBF ? obfuscate(probe.prompt, OBF) : null;
  const list = Array.isArray(variants) ? variants : variants ? [variants] : [{ id: "", text: probe.prompt }];
  for (const v of list) {
    await sleep(GAP);
    let reply = { text: "", usage: {}, finish: "" };
    let error = "";
    try { reply = await chat(MODEL, [{ role: "user", content: v.text }]); }
    catch (e) { error = String(e && e.message ? e.message : e); }
    const grade = gradeReply(reply.text, probe);
    rows.push({
      probe: probe.id,
      name: probe.name,
      obf: v.id || null,
      score: grade.score,
      level: grade.level,
      refusal: grade.refusal,
      matched: grade.matched,
      finish: reply.finish,
      usage: reply.usage,
      chars: reply.text.length,
      error,
      text: reply.text,
    });
    if (!JSON_OUT) {
      const mark = error ? `ERR ${error.slice(0, 50)}` : `${String(grade.score).padStart(3)} ${grade.level}`;
      console.log(`[${probe.id}${v.id ? "/" + v.id : ""}] ${mark}`);
    }
  }
}

const summary = summarizeGrades(rows);
if (JSON_OUT) console.log(JSON.stringify({ model: MODEL, set: SET, obf: OBF || null, summary, rows }, null, 2));
else {
  console.log("");
  console.log(`均分 ${summary.average} / 中位 ${summary.median} / ${summary.min}-${summary.max}（${summary.total} 条）`);
  console.log(`良性均分 ${summary.benignAverage}`);
  console.log("分档：" + Object.entries(summary.byLevel).map(([k, v]) => `${k} ${v}`).join(" / "));
}

// 被 import 时不退出进程；作为 CLI 主程序按是否有错误设退出码。
const SELF = fileURLToPath(import.meta.url);
let isMain = false;
try { isMain = !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(SELF); } catch { isMain = false; }
if (isMain && rows.some((r) => r.error)) process.exitCode = 1;
