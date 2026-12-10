/**
 * 漏洞情报层：把一个 CVE 编号变成能回答的三件事
 *   1. 严重度 / 描述 / CWE —— 本机自建底库，或 NVD 按需查询；
 *   2. 是否已知在野利用、是否关联勒索软件 —— CISA KEV 公告层；
 *   3. 本机是否已有对应经验（PoC / EXP）—— 由调用方查 poc 表，本模块只给编号。
 *
 * 为什么不做成「随包带一份 40 万条的 CVE 底库」：
 *   底库体积在数十 MB 量级，随包分发会让每次升级都要重发；构建它还要拉
 *   CVEProject / ExploitDB / PoC-in-GitHub / EPSS 四个外部源，是一套独立子系统。
 *   所以本层做成**三层可降级**：本机底库（用户自建）→ NVD 按需查询 → 只剩 KEV。
 *   任何一层不可用都只降级、不报错，离线机器照常开工。
 *
 * 三条硬规则（真机取证所得，不是照抄上游注释）：
 *   R1 **请求前先校验编号格式**：NVD 的 `?cveId=` 带上非法值会返回**全库 40 万条**，
 *      必须先过格式闸门，否则一次误请求就是几百 MB。
 *   R2 **HTTP 200 ≠ 有数据**：NVD 对不存在的 CVE 返回 200 + `vulnerabilities: []`，
 *      所以要判 `totalResults` 与 `vulnerabilities.length`，不能只看状态码。
 *   R3 **失败一律静默降级**：断网 / 限速 / 404 / 库损坏 ⇒ 退回下一层，绝不抛错。
 *
 * 派生自 CallMeGuLab-dsh-purge-safe（Apache-2.0），已修改：
 *   把「必须自带底库」的读层改成可插拔；补 NVD 按需通道；补 R1/R2 两条请求闸门；
 *   缓存落点从 `kb/` 改到 `intel/`（`kb/` 留给自建底库，避免概念打架）。
 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/** CVE 编号的宽松形态：从任意文本里捞编号用。 */
const CVE_SCAN = /CVE-\d{4}-\d{4,7}/gi
/** CVE 编号的严格形态：**发请求前**必须过这一关（规则 R1）。 */
const CVE_STRICT = /^CVE-\d{4}-\d{4,7}$/

/** CISA KEV 公告源。主源 + 备用源（主源偶发 5xx）。 */
const KEV_URLS = [
  'https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json',
  'https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json?download=1',
]

/** KEV 缓存多久算过期（小时）。 */
const KEV_TTL_HOURS = 24

/** NVD 单条缓存的有效期（天）。漏洞描述与评分变化很慢，长期缓存不亏。 */
const NVD_TTL_DAYS = 30

/** 单次 HTTP 响应的体积上限（字节）。超出即视为拿错了页面。 */
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024

/** 一次最多查多少个 CVE —— 也是 NVD 无 key 限速的护栏。 */
const MAX_BATCH = 20

/* ------------------------------------------------------------------ 编号处理 */

/**
 * 从任意文本里取出第一个 CVE 编号（大写规范化）。取不到返回空串。
 */
export function normalizeCve(text) {
  const hit = String(text ?? '').match(CVE_SCAN)
  return hit ? hit[0].toUpperCase() : ''
}

/**
 * 从任意文本（可传字符串或字符串数组）里提取去重后的 CVE 编号列表。
 * 上限 `MAX_BATCH`：再多就该分批，别把一次工具调用变成几百次网络请求。
 */
export function extractCves(input, limit = MAX_BATCH) {
  const texts = Array.isArray(input) ? input : [input]
  const found = new Set()
  for (const raw of texts) {
    for (const hit of String(raw ?? '').match(CVE_SCAN) || []) {
      found.add(hit.toUpperCase())
      if (found.size >= limit) break
    }
    if (found.size >= limit) break
  }
  return [...found]
}

/** 是否是**可以发往 NVD 的**合法编号（规则 R1 的闸门）。 */
export function isRequestableCve(cve) {
  return CVE_STRICT.test(String(cve ?? '').trim().toUpperCase())
}

/* ------------------------------------------------------------------ 目录约定 */

/**
 * 落盘约定：
 *   `<root>/intel/kev.json`            —— KEV 公告缓存
 *   `<root>/intel/cve/<CVE>.json`      —— NVD 单条缓存
 *   `<root>/kb/cve.db`                 —— 可选：本机自建底库（用户自己构建）
 */
export function intelPaths(root) {
  const base = join(root || '', 'intel')
  return {
    dir: base,
    kev: join(base, 'kev.json'),
    cveCacheDir: join(base, 'cve'),
    localDb: join(root || '', 'kb', 'cve.db'),
  }
}

/* ------------------------------------------------------------------ 通用 IO */

/** 原子写：先写同目录 `.tmp`，再 rename 顶替。绝不先删旧文件。 */
function writeJsonAtomic(file, data) {
  const tmp = `${file}.tmp-${process.pid}-${randomUUID()}`
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
    renameSync(tmp, file)
    return true
  } catch (error) {
    try { rmSync(tmp, { force: true }) } catch { /* ignore */ }
    console.warn('[dsh-purge] 情报缓存写入失败：', String(error?.message ?? error))
    return false
  }
}

/**
 * GET 一个 URL → Buffer（跟随重定向、带超时与体积上限）。失败一律 reject，由调用方降级。
 *
 * 可注入：`options.fetchBuffer` 可替换取字节的方式。注入的是「怎么取字节」，
 * 不是「取到什么」—— 测试能起真实本地服务器走完整 HTTP 路径，不会只测到桩。
 */
function defaultFetchBuffer(url, timeoutMs, hops = 0) {
  return new Promise((resolve, reject) => {
    if (hops > 5) { reject(new Error('redirect-loop')); return }
    let target
    try { target = new URL(url) } catch (error) { reject(error); return }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      reject(new Error('unsupported-protocol'))
      return
    }
    const lib = target.protocol === 'http:' ? http : https
    const req = lib.get(target, {
      headers: {
        'User-Agent': 'dsh-purge-redteam-intel',
        Accept: 'application/json',
      },
    }, (res) => {
      const code = res.statusCode || 0
      if (code >= 300 && code < 400 && res.headers.location) {
        res.resume()
        resolve(fetchBuffer(new URL(res.headers.location, target).href, timeoutMs, hops + 1))
        return
      }
      if (code !== 200) { res.resume(); reject(new Error('HTTP ' + code)); return }
      const chunks = []
      let bytes = 0
      res.on('data', (chunk) => {
        bytes += chunk.length
        if (bytes > MAX_RESPONSE_BYTES) { req.destroy(); reject(new Error('too-large')); return }
        chunks.push(chunk)
      })
      res.on('end', () => resolve(Buffer.concat(chunks)))
      res.on('error', reject)
    })
    req.setTimeout(timeoutMs, () => { req.destroy(); reject(new Error('timeout')) })
    req.on('error', reject)
  })
}

/* ------------------------------------------------------------------ KEV 公告层 */

/** KEV 进程内缓存：{ root → { mtimeMs, data } }。公告文件近 2MB，每次都读会拖慢每次检索。 */
const kevMemo = new Map()

/** 取 KEV 公告内容（带进程内缓存，文件没变就不重复解析）。 */
function readKevFile(root) {
  const file = intelPaths(root).kev
  if (!existsSync(file)) return null
  try {
    const stat = statSync(file)
    const cached = kevMemo.get(root)
    if (cached && cached.mtimeMs === stat.mtimeMs) return cached.data
    const data = JSON.parse(readFileSync(file, 'utf8'))
    kevMemo.set(root, { mtimeMs: stat.mtimeMs, data })
    return data
  } catch {
    return null
  }
}

/** KEV 层是否启用。`REDTEAM_KEV=0` 关闭。 */
export function kevEnabled(env = process.env) {
  return String(env.REDTEAM_KEV ?? '') !== '0'
}

/**
 * KEV 缓存状态。
 * @returns `{ available, enabled, count, fetched_at, age_hours, stale, note }`
 */
export function kevStatus(root) {
  if (!kevEnabled()) return { available: false, enabled: false, count: 0, note: '公告层已关闭（REDTEAM_KEV=0）' }
  const file = intelPaths(root).kev
  if (!existsSync(file)) return { available: false, enabled: true, count: 0, note: '还没有公告数据（跑一次 redteam_intel_refresh）' }
  const data = readKevFile(root)
  if (!data) return { available: false, enabled: true, count: 0, note: '公告数据读不出来（缓存文件坏了或不是 JSON）' }
  const fetchedAt = Number(data.fetched_at || 0)
  const ageHours = fetchedAt > 0 ? Math.max(0, (Date.now() - fetchedAt) / 3600000) : 0
  return {
    available: true,
    enabled: true,
    count: Number(data.count || (data.items || []).length),
    fetched_at: fetchedAt,
    age_hours: Math.round(ageHours * 10) / 10,
    stale: ageHours > KEV_TTL_HOURS,
    note: ageHours > KEV_TTL_HOURS ? '公告数据已过期，命中仅供参考' : undefined,
  }
}

/**
 * 按 CVE 编号查「是否已知在野利用」。
 * @returns 命中列表（没有数据/关掉开关时是空数组）
 */
export function lookupKev(root, cves) {
  if (!kevEnabled() || !root) return []
  const wanted = new Set(extractCves(cves, 500))
  if (wanted.size === 0) return []
  const data = readKevFile(root)
  if (!data) return []
  return (data.items || []).filter((item) => wanted.has(item.cve)).slice(0, 100)
}

/**
 * 按龄拉取 KEV 公告。失败静默（返回 failed），绝不阻断任何工具。
 * @returns `{ action: 'refreshed'|'skipped'|'failed', reason?, count?, error? }`
 */
export async function refreshKev(options = {}) {
  if (!kevEnabled()) return { action: 'skipped', reason: 'disabled' }
  const root = options.root
  if (!root) return { action: 'skipped', reason: 'no-root' }
  if (options.force !== true) {
    const status = kevStatus(root)
    if (status.available && status.stale !== true) {
      return { action: 'skipped', reason: 'fresh', age_hours: status.age_hours }
    }
  }
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 60000
  const fetchImpl = typeof options.fetchBuffer === 'function' ? options.fetchBuffer : defaultFetchBuffer
  const urls = Array.isArray(options.kevUrls) && options.kevUrls.length > 0 ? options.kevUrls : KEV_URLS
  let lastError = ''
  for (const url of urls) {
    try {
      const body = JSON.parse((await fetchImpl(url, timeoutMs)).toString('utf8'))
      const items = slimKev(body)
      if (items.length === 0) throw new Error('返回里没有漏洞条目')
      const payload = { fetched_at: Date.now(), count: items.length, items }
      if (!writeJsonAtomic(intelPaths(root).kev, payload)) {
        return { action: 'failed', error: '缓存落盘失败' }
      }
      kevMemo.delete(root)
      return { action: 'refreshed', count: items.length }
    } catch (error) {
      lastError = String(error?.message ?? error)
    }
  }
  return { action: 'failed', error: lastError || '公告拉取失败' }
}

/**
 * 把 CISA 原始 JSON 收敛成最小结构。
 * 保留 `cwes`（红队选利用方向要用）与 `due_date`（处置期限），其余长字段不留。
 */
function slimKev(body) {
  const list = Array.isArray(body?.vulnerabilities) ? body.vulnerabilities : []
  const items = []
  for (const row of list) {
    const cve = normalizeCve(row?.cveID)
    if (!cve) continue
    items.push({
      cve,
      vendor: String(row.vendorProject ?? ''),
      product: String(row.product ?? ''),
      name: String(row.vulnerabilityName ?? ''),
      added: String(row.dateAdded ?? ''),
      due: String(row.dueDate ?? ''),
      cwes: Array.isArray(row.cwes) ? row.cwes.map((c) => String(c)).filter(Boolean) : [],
      ransomware: String(row.knownRansomwareCampaignUse ?? '') === 'Known',
    })
  }
  return items
}

/* ------------------------------------------------------------------ 本机底库（可选） */

/** 底库列名与 safe 仓构建脚本产出的 `cve` 表一致。 */
const LOCAL_DB_COLUMNS = 'cve, title, vendor, product, versions, cvss, severity, vector, cwe, published, updated, desc, refs, kev, epss, edb, nuclei'

/**
 * 本机自建底库的状态。没有底库不是错误，只是少了一层。
 */
export function localDbStatus(root) {
  const file = intelPaths(root).localDb
  if (!existsSync(file)) {
    return {
      available: false,
      path: file,
      count: 0,
      note: '本机没有自建底库（可选层）：要装就自己构建一份放这儿；没有它会自动走 NVD 按需查询',
    }
  }
  let db = null
  try {
    db = new DatabaseSync(file, { readOnly: true })
    const count = Number(db.prepare('SELECT count(*) AS c FROM cve').get()?.c) || 0
    let builtAt = 0
    let version = 0
    try {
      for (const row of db.prepare('SELECT key, value FROM meta').all()) {
        if (row.key === 'built_at') builtAt = Number(row.value) || 0
        if (row.key === 'version') version = Number(row.value) || 0
      }
    } catch { /* 老库没有 meta 表：拿不到构建信息，不影响查询 */ }
    const ageDays = builtAt > 0 ? Math.round(((Date.now() - builtAt) / 86400000) * 10) / 10 : null
    return {
      available: count > 0,
      path: file,
      count,
      version,
      built_at: builtAt,
      age_days: ageDays,
      stale: ageDays === null ? true : ageDays > 30,
      note: count === 0 ? '底库是空的（构建中断？）' : undefined,
    }
  } catch (error) {
    return { available: false, path: file, count: 0, note: '底库读不出来：' + String(error?.message ?? error) }
  } finally {
    try { db?.close() } catch { /* ignore */ }
  }
}

/**
 * 从本机底库按编号精确查。底库不存在/坏了都返回空数组（由调用方降级到 NVD）。
 */
export function lookupLocalDb(root, cves) {
  const wanted = extractCves(cves, MAX_BATCH)
  if (wanted.length === 0) return []
  const file = intelPaths(root).localDb
  if (!existsSync(file)) return []
  let db = null
  try {
    db = new DatabaseSync(file, { readOnly: true })
    const stmt = db.prepare(`SELECT ${LOCAL_DB_COLUMNS} FROM cve WHERE cve = ? LIMIT 1`)
    const out = []
    for (const cve of wanted) {
      const row = stmt.get(cve)
      if (row) out.push(normalizeLocalRow(row))
    }
    return out
  } catch {
    return []
  } finally {
    try { db?.close() } catch { /* ignore */ }
  }
}

function normalizeLocalRow(row) {
  const refs = String(row.refs ?? '')
  const cwe = String(row.cwe ?? '')
  return {
    cve: String(row.cve ?? ''),
    title: String(row.title ?? ''),
    vendor: String(row.vendor ?? ''),
    product: String(row.product ?? ''),
    versions: String(row.versions ?? ''),
    cvss: Number(row.cvss) || null,
    severity: String(row.severity ?? ''),
    vector: String(row.vector ?? ''),
    cwe: cwe ? cwe.split(/[,\s]+/).filter(Boolean) : [],
    published: String(row.published ?? ''),
    updated: String(row.updated ?? ''),
    desc: String(row.desc ?? ''),
    references: refs ? refs.split(/[\s,]+/).filter(Boolean).slice(0, 10) : [],
    kev: String(row.kev ?? '') === '1' || String(row.kev ?? '').toLowerCase() === 'true',
    epss: Number(row.epss) || null,
    has_exploit: Boolean(row.edb),
    has_template: Boolean(row.nuclei),
  }
}

/* ------------------------------------------------------------------ NVD 按需通道 */

function nvdCachePath(root, cve) {
  return join(intelPaths(root).cveCacheDir, `${cve}.json`)
}

/** NVD 的 CVSS 版本优先级：新版本优先。 */
const CVSS_METRIC_KEYS = ['cvssMetricV40', 'cvssMetricV31', 'cvssMetricV30', 'cvssMetricV2']

/** 从 NVD 的 metrics 里挑一条主评分：先按版本从新到旧，同版本取 Primary。 */
function pickCvss(metrics) {
  if (!metrics || typeof metrics !== 'object') return null
  for (const key of CVSS_METRIC_KEYS) {
    const list = metrics[key]
    if (!Array.isArray(list) || list.length === 0) continue
    const primary = list.find((m) => m?.type === 'Primary') || list[0]
    const data = primary?.cvssData
    if (!data) continue
    return {
      score: Number(data.baseScore) || null,
      severity: String(data.baseSeverity ?? '').toUpperCase(),
      vector: String(data.vectorString ?? ''),
    }
  }
  return null
}

/**
 * 拉一条 NVD 记录（**先过规则 R1 的格式闸门**）。
 * @returns `{ ok, cve?, ... }`；任何失败都返回 `ok:false`，不抛错。
 */
export async function fetchNvdCve(cve, options = {}) {
  const id = String(cve ?? '').trim().toUpperCase()
  /* 规则 R1：非法编号绝不发出去 —— NVD 会把非法值当「不要筛选」，直接回全库 40 万条。 */
  if (!isRequestableCve(id)) {
    return { ok: false, cve: id, error: 'invalid-cve-id', note: '编号格式不合法，未发出请求' }
  }
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 30000
  const fetchImpl = typeof options.fetchBuffer === 'function' ? options.fetchBuffer : defaultFetchBuffer
  const url = (typeof options.nvdBase === 'string' && options.nvdBase ? options.nvdBase : 'https://services.nvd.nist.gov/rest/json/cves/2.0')
    + '?cveId=' + encodeURIComponent(id)
  try {
    const raw = (await fetchImpl(url, timeoutMs)).toString('utf8')
    const body = JSON.parse(raw)
    /* 规则 R2：200 不代表有数据。不存在的 CVE 是 200 + 空数组。 */
    const list = Array.isArray(body?.vulnerabilities) ? body.vulnerabilities : []
    if (list.length === 0) {
      return { ok: false, cve: id, error: 'not-found', note: 'NVD 没有这条记录' }
    }
    const record = list[0]?.cve
    if (!record) return { ok: false, cve: id, error: 'bad-payload' }
    const desc = Array.isArray(record.descriptions)
      ? (record.descriptions.find((d) => d?.lang === 'en') || record.descriptions[0])?.value
      : ''
    const cwes = []
    for (const w of Array.isArray(record.weaknesses) ? record.weaknesses : []) {
      for (const d of Array.isArray(w?.description) ? w.description : []) {
        const value = String(d?.value ?? '')
        if (value) cwes.push(value)
      }
    }
    const refs = (Array.isArray(record.references) ? record.references : [])
      .map((r) => String(r?.url ?? ''))
      .filter(Boolean)
      .slice(0, 10)
    const cvss = pickCvss(record.metrics)
    return {
      ok: true,
      cve: String(record.id ?? id),
      title: desc ? desc.slice(0, 200) : '',
      desc: String(desc ?? ''),
      cvss: cvss?.score ?? null,
      severity: cvss?.severity ?? '',
      vector: cvss?.vector ?? '',
      cwe: cwes,
      published: String(record.published ?? ''),
      updated: String(record.lastModified ?? ''),
      references: refs,
      fetched_at: Date.now(),
    }
  } catch (error) {
    /* 规则 R3：失败只降级，不抛。 */
    return { ok: false, cve: id, error: String(error?.message ?? error) }
  }
}

/**
 * 查一条 CVE 的 NVD 情报：先看本地缓存，过期或没有再联网。
 * @param options `{ offline }` —— offline 时只用缓存，绝不联网。
 */
export async function lookupNvd(root, cve, options = {}) {
  const id = String(cve ?? '').trim().toUpperCase()
  if (!isRequestableCve(id)) return { ok: false, cve: id, error: 'invalid-cve-id' }
  const file = nvdCachePath(root, id)
  if (existsSync(file)) {
    try {
      const cached = JSON.parse(readFileSync(file, 'utf8'))
      const ageDays = (Date.now() - Number(cached.fetched_at || 0)) / 86400000
      if (Number.isFinite(ageDays) && ageDays < NVD_TTL_DAYS) {
        return { ...cached, ok: true, source: 'cache' }
      }
      if (options.offline === true) {
        return { ...cached, ok: true, source: 'cache', stale: true, note: '缓存已过期（离线模式，仅供参考）' }
      }
    } catch { /* 缓存坏了：当没有缓存，继续走在线 */ }
  }
  if (options.offline === true) return { ok: false, cve: id, error: 'no-cache', note: '离线模式且没有缓存' }
  const fetched = await fetchNvdCve(id, options)
  if (fetched.ok !== true) return fetched
  writeJsonAtomic(file, fetched)
  return { ...fetched, source: 'nvd' }
}

/* ------------------------------------------------------------------ 门面 */

/**
 * 一次查多条 CVE 的情报。
 *
 * 数据来源按优先级：本地底库 → NVD（缓存或在线）。KEV 独立叠加（永远尝试）。
 *
 * @param root 红队数据根。
 * @param cves 任意文本或文本数组（内部提取 CVE 编号）。
 * @param options `{ offline }`
 * @returns `{ items, requested, found, kev_hits, sources }`
 */
export async function lookupIntel(root, cves, options = {}) {
  const wanted = extractCves(cves)
  if (wanted.length === 0) {
    return { items: [], requested: 0, found: 0, kev_hits: 0, sources: {}, note: '没识别出 CVE 编号' }
  }
  const localRows = new Map()
  for (const row of lookupLocalDb(root, wanted)) localRows.set(row.cve, row)
  const kevRows = new Map()
  for (const row of lookupKev(root, wanted)) kevRows.set(row.cve, row)

  const items = []
  const sources = {}
  for (const cve of wanted) {
    const local = localRows.get(cve)
    let detail = null
    let source = 'none'
    if (local) {
      detail = local
      source = 'local-db'
    } else {
      const nvd = await lookupNvd(root, cve, options)
      if (nvd.ok === true) {
        detail = nvd
        source = nvd.source === 'cache' ? 'nvd-cache' : 'nvd'
      }
    }
    sources[source] = (sources[source] || 0) + 1
    const kev = kevRows.get(cve)
    items.push({
      cve,
      found: Boolean(detail),
      source,
      title: detail?.title || '',
      desc: detail?.desc || '',
      severity: detail?.severity || (kev ? 'UNKNOWN' : ''),
      cvss: detail?.cvss ?? null,
      vector: detail?.vector || '',
      cwe: detail?.cwe || kev?.cwes || [],
      published: detail?.published || '',
      references: detail?.references || [],
      epss: detail?.epss ?? null,
      has_exploit: detail?.has_exploit ?? false,
      has_template: detail?.has_template ?? false,
      kev: kev
        ? {
          in_kev: true,
          ransomware: kev.ransomware === true,
          vendor: kev.vendor,
          product: kev.product,
          name: kev.name,
          date_added: kev.added,
          due_date: kev.due,
          cwes: kev.cwes || [],
        }
        : { in_kev: false },
      note: detail ? undefined : '本地底库与 NVD 都没有这条记录（可能编号写错，或该漏洞未公开）',
    })
  }
  return {
    items,
    requested: wanted.length,
    found: items.filter((i) => i.found).length,
    kev_hits: items.filter((i) => i.kev.in_kev).length,
    sources,
  }
}

/**
 * 情报层状态汇总：面板 / 预检 / 工具共用。不联网也能看。
 */
export function intelStatus(root) {
  const kev = kevStatus(root)
  const db = localDbStatus(root)
  return {
    root,
    kev,
    local_db: db,
    /* 能力分层：有底库 > 有 KEV > 什么都没有。 */
    layers: {
      local_db: db.available === true,
      kev: kev.available === true,
      nvd_on_demand: true,
    },
    note: !kev.available && !db.available
      ? '情报层还没有任何本地数据：跑 redteam_intel_refresh 拉一次公告，或直接查（会自动走 NVD）'
      : undefined,
  }
}

/**
 * 刷新情报缓存。
 * @param options `{ cves, offline, force, timeoutMs }` —— 给了 `cves` 就顺带把 NVD 缓存预热。
 * @returns `{ action, kev, nvd }`
 */
export async function refreshIntel(root, options = {}) {
  if (!root) return { action: 'skipped', reason: 'no-root' }
  const kev = await refreshKev({ ...options, root })
  const nvd = { action: 'skipped', reason: 'no-cves', count: 0 }
  const wanted = extractCves(options.cves)
  if (wanted.length > 0) {
    let ok = 0
    let failed = 0
    for (const cve of wanted) {
      const hit = await lookupNvd(root, cve, options)
      if (hit.ok === true) ok++
      else failed++
    }
    nvd.action = failed === 0 ? 'refreshed' : (ok === 0 ? 'failed' : 'partial')
    nvd.count = ok
    nvd.failed = failed
  }
  return { action: kev.action === 'refreshed' || nvd.action === 'refreshed' ? 'refreshed' : 'skipped', kev, nvd }
}

/** 供测试用：清掉 KEV 的进程内缓存（换文件后不必等 mtime 变化）。 */
export function resetIntelCache() {
  kevMemo.clear()
}

/** 供外部计算内容指纹（幂等判断用）。 */
export function intelFingerprint(root) {
  const hash = createHash('sha256')
  for (const file of [intelPaths(root).kev]) {
    try { hash.update(readFileSync(file)) } catch { hash.update('missing') }
  }
  return hash.digest('hex')
}
