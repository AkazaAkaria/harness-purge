/**
 * 情报保鲜：nuclei 模板库整目录替换 + CISA KEV 公告刷新。
 *
 * 设计约束（与参考实现 CallMeGuLab-dsh-purge-safe 一致）：
 *   · 只动「插件自己那份」模板库（root/toolkit/nuclei-templates 或配置指向 root 内）；
 *   · 先下到 staging，数量对得上才整目录换掉，失败保留旧库；
 *   · 刷新期间用 wx 锁，多进程/多窗口不会同时替换；
 *   · KEV / 模板任一失败都只降级，不阻断面板与检索。
 */
import { execFileSync } from 'node:child_process'
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { extractZipArchive } from '../zip-extract.js'
import { intelStatus, localDbStatus, refreshKev } from './intel.js'
import { loadPlatformConfig, nucleiTemplatesDirOf } from './platform-config.js'
import { ownsTemplatesDir, refreshTemplateIndex, templateDirCandidates } from './template-freshness.js'

/** 模板库保鲜窗口（小时）。7 天，与模板索引 TTL 对齐。 */
export const TEMPLATE_TTL_HOURS = 168
/** 锁的租约：超过 10 分钟视为上次进程已死。 */
const LOCK_STALE_MS = 10 * 60 * 1000
const MIN_TEMPLATES = 50

/** 下载源：tar.gz 优先（小），zip 兜底。 */
const TEMPLATE_URLS = [
  { kind: 'tgz', url: 'https://codeload.github.com/projectdiscovery/nuclei-templates/tar.gz/refs/heads/main' },
  { kind: 'tgz', url: 'https://ghproxy.net/https://github.com/projectdiscovery/nuclei-templates/archive/refs/heads/main.tar.gz' },
  { kind: 'zip', url: 'https://codeload.github.com/projectdiscovery/nuclei-templates/zip/refs/heads/main' },
  { kind: 'zip', url: 'https://ghproxy.net/https://github.com/projectdiscovery/nuclei-templates/archive/refs/heads/main.zip' },
]

function statePath(root) {
  return join(root, 'kb', 'intel-freshness.json')
}

function readState(root) {
  try {
    const raw = JSON.parse(readFileSync(statePath(root), 'utf8'))
    return raw && typeof raw === 'object' ? raw : {}
  } catch { return {} }
}

function writeState(root, patch) {
  const file = statePath(root)
  mkdirSync(dirname(file), { recursive: true })
  const next = Object.assign({}, readState(root), patch, { updated_at: Date.now() })
  const tmp = file + '.tmp-' + process.pid
  writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8')
  renameSync(tmp, file)
  return next
}

/** 目录里的 yaml/yml 数量（上限保护，避免异常目录拖死面板）。 */
export function countTemplates(dir, cap = 200000) {
  let n = 0
  const walk = (current) => {
    if (n >= cap) return
    let entries
    try { entries = readdirSync(current, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (n >= cap) return
      const full = join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (/\.(yaml|yml)$/i.test(entry.name)) n++
    }
  }
  if (dir) walk(dir)
  return n
}

/**
 * 模板库快照：目录、是否自有、数量、年龄、是否过期。
 * 数量优先用上次刷新写入的缓存（目录 mtime 未变才可信），避免每次面板刷新都 walk 1.4 万个文件。
 */
export function templatesSnapshot(root, options = {}) {
  const cfg = options.config || loadPlatformConfig(root)
  const candidates = templateDirCandidates(root, cfg.nucleiTemplatesDir || '')
  let dir = ''
  for (const candidate of candidates) {
    try {
      if (candidate && existsSync(candidate) && statSync(candidate).isDirectory()) { dir = candidate; break }
    } catch { /* 下一个 */ }
  }
  dir = dir || nucleiTemplatesDirOf(cfg, root) || ''
  const state = readState(root)
  let mtime = 0
  try { mtime = dir ? statSync(dir).mtimeMs : 0 } catch { mtime = 0 }
  const cached = state.templates_dir === dir && Number(state.templates_dir_mtime) === Number(mtime)
    ? Number(state.templates_count) || 0
    : 0
  const count = dir ? (cached || countTemplates(dir)) : 0
  const refreshedAt = Number(state.templates_refreshed_at) || mtime || 0
  const ageHours = refreshedAt ? Math.max(0, (Date.now() - refreshedAt) / 3600000) : null
  return {
    dir: dir || null,
    owned: dir ? ownsTemplatesDir(dir, root) : false,
    count,
    refreshed_at: refreshedAt,
    age_hours: ageHours === null ? null : Math.round(ageHours * 10) / 10,
    ttl_hours: TEMPLATE_TTL_HOURS,
    stale: ageHours === null ? true : ageHours > TEMPLATE_TTL_HOURS,
    last_error: String(state.templates_error || ''),
  }
}

function tryLock(lockPath) {
  mkdirSync(dirname(lockPath), { recursive: true })
  try {
    writeFileSync(lockPath, String(process.pid), { flag: 'wx' })
    return true
  } catch (error) {
    if (error && error.code === 'EEXIST') {
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS) {
          unlinkSync(lockPath)
          return tryLock(lockPath)
        }
      } catch { /* 锁刚被释放 */ }
    }
    return false
  }
}

function releaseLock(lockPath) {
  try { unlinkSync(lockPath) } catch { /* ignore */ }
}

function download(url, dest, timeoutMs, hops = 0) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('http:') ? http : https
    const req = lib.get(url, { headers: { 'user-agent': 'dsh-purge-intel' } }, (res) => {
      const code = res.statusCode || 0
      if ([301, 302, 303, 307, 308].includes(code) && res.headers.location && hops < 5) {
        res.resume()
        resolve(download(new URL(res.headers.location, url).toString(), dest, timeoutMs, hops + 1))
        return
      }
      if (code !== 200) {
        res.resume()
        reject(new Error('HTTP ' + code))
        return
      }
      const out = createWriteStream(dest)
      res.pipe(out)
      out.on('finish', () => out.close(() => resolve(dest)))
      out.on('error', reject)
    })
    req.setTimeout(timeoutMs, () => req.destroy(new Error('download timeout')))
    req.on('error', reject)
  })
}

function innerTemplatesDir(staging) {
  let entries = []
  try { entries = readdirSync(staging, { withFileTypes: true }) } catch { return '' }
  const dirs = entries.filter((entry) => entry.isDirectory())
  if (dirs.length === 1) {
    const inner = join(staging, dirs[0].name)
    if (countTemplates(inner, 1000) >= MIN_TEMPLATES) return inner
  }
  if (countTemplates(staging, 1000) >= MIN_TEMPLATES) return staging
  return ''
}

function extractArchive(archive, staging, kind, timeoutMs) {
  if (kind === 'tgz') {
    execFileSync('tar', ['-xzf', archive, '-C', staging], { timeout: timeoutMs, stdio: 'ignore' })
    return
  }
  extractZipArchive(archive, staging)
}

function swapDir(source, dest) {
  mkdirSync(dirname(dest), { recursive: true })
  const old = dest + '.old-' + process.pid + '-' + Date.now()
  const had = existsSync(dest)
  if (had) renameSync(dest, old)
  try {
    renameSync(source, dest)
  } catch (error) {
    if (had) {
      try { renameSync(old, dest) } catch { /* 保留 old 路径，至少数据还在 */ }
    }
    throw error
  }
  if (had) {
    try { rmSync(old, { recursive: true, force: true }) } catch { /* 旧目录删不掉不影响新库 */ }
  }
}

/**
 * 刷新模板库。
 * @param options `{ force:boolean, timeoutMs:number }`
 * @returns `{ action, reason?, dir?, count?, age_hours?, error? }`
 */
export async function refreshTemplates(root, options = {}) {
  const before = templatesSnapshot(root)
  const target = before.dir || join(root, 'toolkit', 'nuclei-templates')
  if (before.dir && !before.owned) {
    return { action: 'skipped', reason: 'not-owned', dir: before.dir, note: '外部模板目录只读，不替换' }
  }
  /* 防呆：配置若把模板目录指到 redteam 根，整目录替换会把整个数据根换掉。 */
  if (before.dir && resolve(before.dir) === resolve(root)) {
    return { action: 'skipped', reason: 'invalid-target', dir: before.dir, note: '模板目录不能等于 redteam 根' }
  }
  if (options.force !== true && before.dir && !before.stale && before.count > 0) {
    return { action: 'kept', reason: 'fresh', dir: before.dir, count: before.count, age_hours: before.age_hours }
  }
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 180000
  const lockPath = join(root, 'toolkit', '.nuclei-templates.lock')
  if (!tryLock(lockPath)) return { action: 'skipped', reason: 'locked', dir: before.dir || target }
  const staging = join(dirname(target), '.nuclei-staging-' + process.pid + '-' + Date.now())
  rmSync(staging, { recursive: true, force: true })
  mkdirSync(staging, { recursive: true })
  let lastError = ''
  try {
    let source = ''
    for (const item of TEMPLATE_URLS) {
      const archive = join(tmpdir(), 'dsh-purge-nuclei.' + (item.kind === 'tgz' ? 'tgz' : 'zip'))
      try {
        await download(item.url, archive, Math.min(timeoutMs, 90000))
        extractArchive(archive, staging, item.kind, Math.min(timeoutMs, 90000))
        const inner = innerTemplatesDir(staging)
        if (inner) { source = inner; break }
        lastError = '下载包里没有模板（' + item.kind + '）'
      } catch (error) {
        lastError = String(error && error.message ? error.message : error)
      } finally {
        try { unlinkSync(archive) } catch { /* ignore */ }
      }
      rmSync(staging, { recursive: true, force: true })
      mkdirSync(staging, { recursive: true })
    }
    if (!source) throw new Error(lastError || '模板下载失败')
    const after = countTemplates(source)
    const had = before.count
    if (had > 0 && after > 0 && after < had * 0.9) {
      throw new Error('刷新结果异常（' + after + ' < ' + had + '×0.9），保留旧库')
    }
    swapDir(source, target)
    try { unlinkSync(join(root, 'pocs', '.nuclei-index.json')) } catch { /* 下次检索重建 */ }
    let indexed = null
    try { indexed = refreshTemplateIndex(root, { configuredDir: target, rebuild: true }) } catch { indexed = null }
    const count = countTemplates(target)
    const mtime = statSync(target).mtimeMs
    writeState(root, {
      templates_refreshed_at: Date.now(),
      templates_count: count,
      templates_dir: target,
      templates_dir_mtime: mtime,
      templates_error: '',
    })
    return {
      action: before.dir ? 'refreshed' : 'installed',
      dir: target,
      count,
      index: indexed,
    }
  } catch (error) {
    const message = String(error && error.message ? error.message : error)
    try { writeState(root, { templates_error: message }) } catch { /* ignore */ }
    return { action: 'failed', dir: before.dir || target, error: message }
  } finally {
    rmSync(staging, { recursive: true, force: true })
    releaseLock(lockPath)
  }
}

/**
 * 面板刷新入口：模板 + KEV 一起跑，互不阻断。
 */
export async function refreshIntelBundle(root, options = {}) {
  let templates
  try { templates = await refreshTemplates(root, options) } catch (error) {
    templates = { action: 'failed', error: String(error && error.message ? error.message : error) }
  }
  let kev
  try {
    kev = await refreshKev({ root, timeoutMs: options.timeoutMs, force: options.force === true })
  } catch (error) {
    kev = { action: 'failed', error: String(error && error.message ? error.message : error) }
  }
  return { templates, kev, local_db: localDbStatus(root) }
}

/** 面板一次取全：底库 + KEV + 模板。 */
export function intelSnapshot(root) {
  return Object.assign({}, intelStatus(root), { templates: templatesSnapshot(root) })
}
