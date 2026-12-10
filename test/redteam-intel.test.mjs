// 漏洞情报层：编号闸门、KEV 公告、NVD 按需查询、三层降级。
//
// ★ 这些用例起**真实的本地 HTTP 服务器**，走完整网络路径 —— 不是拿桩函数顶掉。
//   桩比真库简单的那部分就是判据盲区：真服务器才会暴露「200 但没有数据」
//   「404」「请求体过大」「重定向」这些真实分支。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  extractCves,
  fetchNvdCve,
  intelStatus,
  isRequestableCve,
  lookupIntel,
  lookupKev,
  lookupNvd,
  normalizeCve,
  refreshIntel,
  refreshKev,
  resetIntelCache,
} from "../lib/redteam/intel.js";

/** 每个用例一个独立数据根。 */
function tempRoot(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `purge-intel-${tag}-`));
}

/**
 * 起一个真服务器。handler 按请求路径返回不同响应。
 * 计数器 `hits` 用来证明「有没有真的发请求」——R1 闸门就靠它。
 */
function startServer(handler) {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url);
    handler(req, res, hits.length);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      resolve({
        hits,
        base: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

/** NVD 真实响应结构（字段名按真机抓取的结果写）。 */
function nvdPayload(id = "CVE-2021-44228") {
  return {
    resultsPerPage: 1,
    totalResults: 1,
    format: "NVD_CVE",
    version: "2.0",
    vulnerabilities: [
      {
        cve: {
          id,
          published: "2021-12-10T10:15:09.143",
          lastModified: "2026-06-16T21:47:34.460",
          descriptions: [{ lang: "en", value: "Apache Log4j2 Remote Code Execution Vulnerability" }],
          metrics: {
            cvssMetricV31: [
              {
                type: "Primary",
                cvssData: {
                  version: "3.1",
                  vectorString: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:C/C:H/I:H/A:H",
                  baseScore: 10,
                  baseSeverity: "CRITICAL",
                },
              },
            ],
          },
          weaknesses: [{ description: [{ lang: "en", value: "CWE-502" }] }],
          references: [{ url: "https://example.invalid/a" }, { url: "https://example.invalid/b" }],
        },
      },
    ],
  };
}

/** CISA KEV 真实响应结构。 */
function kevPayload() {
  return {
    title: "CISA Catalog of Known Exploited Vulnerabilities",
    count: 2,
    vulnerabilities: [
      {
        cveID: "CVE-2021-44228",
        vendorProject: "Apache",
        product: "Log4j2",
        vulnerabilityName: "Apache Log4j2 RCE",
        dateAdded: "2021-12-10",
        dueDate: "2021-12-24",
        knownRansomwareCampaignUse: "Known",
        cwes: ["CWE-502", "CWE-400"],
      },
      {
        cveID: "CVE-2023-1111",
        vendorProject: "Someone",
        product: "Thing",
        vulnerabilityName: "Other",
        dateAdded: "2024-01-01",
        knownRansomwareCampaignUse: "Unknown",
      },
    ],
  };
}

/* ---------------------------------------------------------------- 编号处理 */

test("extractCves：从混合文本里捞出编号、去重、保持首次出现顺序", () => {
  const list = extractCves([
    "在 CVE-2021-44228 与 cve-2023-1111 上有洞",
    "重复提到 CVE-2021-44228",
  ]);
  assert.deepEqual(list, ["CVE-2021-44228", "CVE-2023-1111"]);
});

test("extractCves：上限截断（防止一次工具调用变成几百次网络请求）", () => {
  const many = Array.from({ length: 50 }, (_, i) => `CVE-2024-${10000 + i}`);
  const list = extractCves(many);
  assert.equal(list.length, 20, "默认一次最多 20 个");
  assert.equal(list[0], "CVE-2024-10000");
});

test("normalizeCve：取不到编号返回空串", () => {
  assert.equal(normalizeCve("没有编号的句子"), "");
  assert.equal(normalizeCve(undefined), "");
  assert.equal(normalizeCve("cve-2021-44228"), "CVE-2021-44228");
});

test("isRequestableCve：严格形态闸门", () => {
  assert.equal(isRequestableCve("CVE-2021-44228"), true);
  assert.equal(isRequestableCve("CVE-1999-0001"), true);
  assert.equal(isRequestableCve("NOTACVE"), false);
  assert.equal(isRequestableCve("CVE-2021-44"), false, "位数不足不是合法编号");
  assert.equal(isRequestableCve("CVE-2021-44228 extra"), false, "带尾巴的不是合法编号");
});

/* ---------------------------------------------------------------- R1 闸门 */

test("R1：编号不合法时**一个请求都不发**（否则 NVD 会回全库 40 万条）", async () => {
  const server = await startServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(nvdPayload()));
  });
  try {
    const bad = await fetchNvdCve("NOTACVE", { nvdBase: `${server.base}/cves/2.0` });
    assert.equal(bad.ok, false);
    assert.equal(bad.error, "invalid-cve-id");
    assert.equal(server.hits.length, 0, "非法编号绝不能变成一次真实请求");
  } finally {
    await server.close();
  }
});

/* ---------------------------------------------------------------- R2 闸门 */

test("R2：HTTP 200 但 vulnerabilities 为空 ⇒ 判 not-found（不能当成有数据）", async () => {
  const server = await startServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ totalResults: 0, vulnerabilities: [] }));
  });
  try {
    const hit = await fetchNvdCve("CVE-9999-9999999", { nvdBase: `${server.base}/cves/2.0` });
    assert.equal(hit.ok, false);
    assert.equal(hit.error, "not-found");
    assert.equal(server.hits.length, 1);
  } finally {
    await server.close();
  }
});

test("R3：404 / 500 一律静默降级，不抛错", async () => {
  for (const code of [404, 500]) {
    const server = await startServer((req, res) => {
      res.writeHead(code);
      res.end("nope");
    });
    try {
      const hit = await fetchNvdCve("CVE-2021-44228", { nvdBase: `${server.base}/cves/2.0` });
      assert.equal(hit.ok, false, `HTTP ${code} 必须判失败而不是当成功`);
      assert.ok(String(hit.error).includes(String(code)), `错误信息里要能看到状态码，实际：${hit.error}`);
    } finally {
      await server.close();
    }
  }
});

test("R3：连接不通（端口没人听）时静默失败，不抛", async () => {
  const hit = await fetchNvdCve("CVE-2021-44228", { nvdBase: "http://127.0.0.1:1/cves/2.0", timeoutMs: 2000 });
  assert.equal(hit.ok, false);
  assert.ok(hit.error, "失败必须带原因");
});

/* ---------------------------------------------------------------- 正常路径 */

test("正常路径：解析出严重度、评分、CWE、描述与参考链接", async () => {
  const server = await startServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(nvdPayload()));
  });
  try {
    const hit = await fetchNvdCve("CVE-2021-44228", { nvdBase: `${server.base}/cves/2.0` });
    assert.equal(hit.ok, true);
    assert.equal(hit.cve, "CVE-2021-44228");
    assert.equal(hit.cvss, 10);
    assert.equal(hit.severity, "CRITICAL");
    assert.match(hit.vector, /^CVSS:3\.1\//);
    assert.deepEqual(hit.cwe, ["CWE-502"]);
    assert.match(hit.desc, /Log4j2/);
    assert.equal(hit.references.length, 2);
  } finally {
    await server.close();
  }
});

test("CVSS 取值：多版本并存时优先新版本、同版本优先 Primary", async () => {
  const body = nvdPayload();
  body.vulnerabilities[0].cve.metrics = {
    cvssMetricV31: [{ type: "Secondary", cvssData: { baseScore: 7.5, baseSeverity: "HIGH", vectorString: "V31" } }],
    cvssMetricV40: [{ type: "Primary", cvssData: { baseScore: 9.8, baseSeverity: "CRITICAL", vectorString: "V40" } }],
    cvssMetricV30: [{ type: "Primary", cvssData: { baseScore: 9.0, baseSeverity: "CRITICAL", vectorString: "V30" } }],
  };
  const server = await startServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  });
  try {
    const hit = await fetchNvdCve("CVE-2021-44228", { nvdBase: `${server.base}/cves/2.0` });
    assert.equal(hit.cvss, 9.8, "v4.0 比 v3.1 新，要赢");
    assert.equal(hit.vector, "V40");
  } finally {
    await server.close();
  }
});

/* ---------------------------------------------------------------- 缓存 */

test("缓存：第二次查不再发请求（命中磁盘缓存）", async () => {
  const server = await startServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(nvdPayload()));
  });
  const root = tempRoot("cache");
  try {
    const first = await lookupNvd(root, "CVE-2021-44228", { nvdBase: `${server.base}/cves/2.0` });
    assert.equal(first.ok, true);
    assert.equal(first.source, "nvd");
    const second = await lookupNvd(root, "CVE-2021-44228", { nvdBase: `${server.base}/cves/2.0` });
    assert.equal(second.ok, true);
    assert.equal(second.source, "cache");
    assert.equal(server.hits.length, 1, "命中缓存后不该再发第二次请求");
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("offline 模式：没有缓存时明确报 no-cache，且不发请求", async () => {
  const server = await startServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(nvdPayload()));
  });
  const root = tempRoot("offline");
  try {
    const hit = await lookupNvd(root, "CVE-2021-44228", { nvdBase: `${server.base}/cves/2.0`, offline: true });
    assert.equal(hit.ok, false);
    assert.equal(hit.error, "no-cache");
    assert.equal(server.hits.length, 0, "离线模式一个请求都不该发");
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("缓存写盘用 tmp + rename，不留半截文件", async () => {
  const server = await startServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(nvdPayload()));
  });
  const root = tempRoot("atomic");
  try {
    await lookupNvd(root, "CVE-2021-44228", { nvdBase: `${server.base}/cves/2.0` });
    const cacheDir = path.join(root, "intel", "cve");
    const names = fs.readdirSync(cacheDir);
    assert.deepEqual(names, ["CVE-2021-44228.json"], "只该有最终文件，不该有 tmp 残留");
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/* ---------------------------------------------------------------- KEV 公告层 */

test("KEV：拉取落盘后能查到「是否在野利用」与勒索软件标记", async () => {
  const server = await startServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(kevPayload()));
  });
  const root = tempRoot("kev");
  try {
    const result = await refreshKev({ root, kevUrls: [`${server.base}/kev.json`] });
    assert.equal(result.action, "refreshed");
    assert.equal(result.count, 2);

    const hits = lookupKev(root, ["CVE-2021-44228"]);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].ransomware, true, "CISA 标了 Known 勒索软件");
    assert.equal(hits[0].vendor, "Apache");
    assert.deepEqual(hits[0].cwes, ["CWE-502", "CWE-400"], "CWE 要留下（红队选方向要用）");

    const miss = lookupKev(root, ["CVE-2020-0000"]);
    assert.equal(miss.length, 0);
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("KEV：拉取失败时静默返回 failed，旧缓存保留", async () => {
  const server = await startServer((req, res) => {
    res.writeHead(500);
    res.end("boom");
  });
  const root = tempRoot("kev-fail");
  try {
    const result = await refreshKev({ root, kevUrls: [`${server.base}/kev.json`] });
    assert.equal(result.action, "failed");
    assert.ok(result.error);
    assert.equal(fs.existsSync(path.join(root, "intel", "kev.json")), false, "失败不该写出一个坏缓存");
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("KEV：新鲜时不重复拉（按龄跳过）", async () => {
  const server = await startServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(kevPayload()));
  });
  const root = tempRoot("kev-fresh");
  try {
    await refreshKev({ root, kevUrls: [`${server.base}/kev.json`] });
    const again = await refreshKev({ root, kevUrls: [`${server.base}/kev.json`] });
    assert.equal(again.action, "skipped");
    assert.equal(again.reason, "fresh");
    assert.equal(server.hits.length, 1, "新鲜期不该再打服务器");
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("KEV：进程内缓存按 mtime 失效，换文件后读到新的", async () => {
  const root = tempRoot("kev-memo");
  try {
    fs.mkdirSync(path.join(root, "intel"), { recursive: true });
    const file = path.join(root, "intel", "kev.json");
    fs.writeFileSync(file, JSON.stringify({ fetched_at: Date.now(), count: 1, items: [{ cve: "CVE-2021-44228" }] }), "utf8");
    resetIntelCache();
    assert.equal(lookupKev(root, ["CVE-2021-44228"]).length, 1);

    fs.writeFileSync(file, JSON.stringify({ fetched_at: Date.now(), count: 2, items: [{ cve: "CVE-2022-0001" }] }), "utf8");
    // ★ 显式把 mtime 往前拨。
    //   文件系统时间戳粒度不统一（NTFS 约 10ms，FAT 约 2s），「连写两次」可能落在同一 tick，
    //   此时缓存命中旧数据是**用例自己造出来的**偶发，不是被测行为。
    //   mtime 既然是判据，就把它钉死，别让用例依赖文件系统的时间精度。
    const bumped = new Date(Date.now() + 5000);
    fs.utimesSync(file, bumped, bumped);
    assert.equal(lookupKev(root, ["CVE-2022-0001"]).length, 1, "mtime 变了要重新读，不能吃旧缓存");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/* ---------------------------------------------------------------- 门面 */

test("门面：lookupIntel 合并 KEV 与 NVD，并统计来源", async () => {
  const server = await startServer((req, res) => {
    if (req.url.includes("kev.json")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(kevPayload()));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(nvdPayload()));
  });
  const root = tempRoot("facade");
  try {
    await refreshKev({ root, kevUrls: [`${server.base}/kev.json`] });
    const out = await lookupIntel(root, ["CVE-2021-44228"], { nvdBase: `${server.base}/cves/2.0` });
    assert.equal(out.requested, 1);
    assert.equal(out.found, 1);
    assert.equal(out.kev_hits, 1);
    assert.equal(out.items[0].severity, "CRITICAL");
    assert.equal(out.items[0].kev.in_kev, true);
    assert.equal(out.items[0].kev.ransomware, true);
    assert.equal(out.sources.nvd, 1);
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("门面：识别不出编号时如实说「没识别出」，不返回空壳成功", async () => {
  const out = await lookupIntel(tempRoot("none"), ["这里没有编号"]);
  assert.equal(out.requested, 0);
  assert.equal(out.items.length, 0);
  assert.match(String(out.note), /CVE/);
});

test("门面：KEV 命中但没有详情时，来源标 none、仍要报出在野利用信号", async () => {
  const server = await startServer((req, res) => {
    if (req.url.includes("kev.json")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(kevPayload()));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ totalResults: 0, vulnerabilities: [] }));
  });
  const root = tempRoot("kev-only");
  try {
    await refreshKev({ root, kevUrls: [`${server.base}/kev.json`] });
    const out = await lookupIntel(root, ["CVE-2023-1111"], { nvdBase: `${server.base}/cves/2.0` });
    assert.equal(out.found, 0, "NVD 没这条 ⇒ found 为 0");
    assert.equal(out.kev_hits, 1, "但 KEV 命中了，在野利用信号必须保留");
    assert.equal(out.items[0].kev.in_kev, true);
    assert.equal(out.items[0].kev.ransomware, false);
    assert.match(String(out.items[0].note), /没有这条记录/);
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("门面：本机没有自建底库时降级不受影响（可选层缺失不是错误）", async () => {
  const root = tempRoot("nodb");
  try {
    const status = intelStatus(root);
    assert.equal(status.local_db.available, false);
    assert.equal(status.layers.local_db, false);
    assert.equal(status.layers.nvd_on_demand, true);
    assert.ok(status.note, "要告诉使用者怎么把这层用起来");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("refreshIntel：刷新公告并预热 NVD 缓存", async () => {
  const server = await startServer((req, res) => {
    if (req.url.includes("kev.json")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(kevPayload()));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(nvdPayload()));
  });
  const root = tempRoot("refresh");
  try {
    const out = await refreshIntel(root, {
      cves: ["CVE-2021-44228"],
      kevUrls: [`${server.base}/kev.json`],
      nvdBase: `${server.base}/cves/2.0`,
    });
    assert.equal(out.action, "refreshed");
    assert.equal(out.kev.action, "refreshed");
    assert.equal(out.nvd.action, "refreshed");
    assert.equal(out.nvd.count, 1);
    assert.equal(fs.existsSync(path.join(root, "intel", "cve", "CVE-2021-44228.json")), true);
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
