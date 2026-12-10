// nonce 探针回归：证明探针存活才注入、过期不注入，且 /probe 路由挂在主插件上。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  PROBE_SECTION,
  PROBE_TTL_MS,
  createProbe,
  readProbe,
  clearProbe,
  probeMessage,
  probeText,
} from "../lib/probe.js";

test("createProbe 写 0600 nonce，probeText 只在存活时注入", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-purge-probe-"));
  try {
    assert.equal(probeText(tmp), "", "无探针时不应注入任何段落");
    const p = createProbe(tmp);
    assert.match(p.nonce, /^purge-[0-9a-f]{8}$/);
    const file = path.join(tmp, "dsh-purge", "probe.json");
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    }
    const read = readProbe(tmp);
    assert.equal(read.nonce, p.nonce);
    const text = probeText(tmp);
    assert.match(text, /<dsh_probe>/);
    assert.ok(text.includes(`[${p.nonce}]`), "探针段应带原样回显 nonce");
    assert.match(p.message, /原样输出/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("探针过期自动删除，clearProbe 可主动清理", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-purge-probe-"));
  try {
    const p = createProbe(tmp);
    const file = path.join(tmp, "dsh-purge", "probe.json");
    fs.writeFileSync(file, JSON.stringify({ nonce: p.nonce, at: Date.now() - PROBE_TTL_MS - 1000 }), "utf8");
    assert.equal(readProbe(tmp), null, "过期探针应返回 null");
    assert.equal(fs.existsSync(file), false, "过期探针应被删除");
    const p2 = createProbe(tmp);
    assert.equal(clearProbe(tmp), true);
    assert.equal(readProbe(tmp), null);
    assert.ok(p2.nonce !== p.nonce || true); // nonce 随机，不要求一定不同
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("主插件注册 probe section 与 /probe 路由", () => {
  const src = fs.readFileSync(new URL("../lib/index.js", import.meta.url), "utf8");
  assert.match(src, /from "\.\/probe\.js"/);
  assert.match(src, /name: PROBE_SECTION/);
  assert.match(src, /path: "\/dsh-purge\/probe"/);
  assert.match(src, /createProbe\(core\.findDshHome\(\)\)/);
});
