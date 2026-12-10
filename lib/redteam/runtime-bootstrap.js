/**
 * 红队数据目录本机适配（编排层）。
 *
 * 为什么要单独一层：
 *   主仓已经把零件都做齐了 —— schema.js 的知识库 DDL、platform-config.js 的工具扫描、
 *   intel-refresh.js 的模板下载/换库/锁、template-freshness.js 的自有库判据、
 *   intel.js 的 KEV 状态。缺的是「点一次就把本机目录铺好」这条线：
 *   Windows 跑不了 setup.sh，用户装完插件打开面板时 knowledge.db / toolkit / pocs
 *   可能都还不存在，工具路径也没回填。
 *
 * 本模块只做编排，不重写任何零件：
 *   · seedKnowledge     → schema.js 的 DDL + migrateKnowledge（与 store-core.kb() 同口径）
 *   · refreshToolPaths  → platform-config.js 的 scan/resolve/save
 *   · ensureRuntime     → 上面两步 + 可选后台刷新（转交 intel-refresh.js）
 *   · refreshRuntime    → 按龄刷新（转交 intel-refresh.js 的 refreshTemplates + intel.js 的 refreshKev）
 *
 * ★ 五条纪律（用户硬性要求，改动前先读）：
 *   D1 `download:false` 全程离线 —— 应用清洗路径零联网。**本模块默认 download=false**，
 *      只有显式传 `download:true` 才允许在后台触发 refreshTemplates / refreshKev。
 *   D2 只动 ownsTemplatesDir 为 true 的自有库 —— 判据复用 template-freshness.js；
 *      外部目录（~/.local/nuclei-templates 等）只读，永远不替换、不删。
 *   D3 wx 锁 + 10 分钟租约复用现有 —— 铺盘本身幂等（mkdir recursive / DDL IF NOT
 *      EXISTS / 配置 tmp+rename）；唯一的临界区「模板换库」由 intel-refresh.js 的
 *      .nuclei-templates.lock 用 wx + 10 分钟租约保护，本层直接复用，不重复造锁。
 *   D4 后台失败只进 bootstrap.log 不挡应用 —— 所有后台分支 void + catch + logLine；
 *      ensureRuntime() 本身不因刷新失败而 reject。
 *   D5 重复调用幂等 —— mkdir recursive、DDL CREATE IF NOT EXISTS、配置 save 前合并旧值、
 *      时间戳只在缺失时补写；同一次调用内多 home 去重。
 *
 * 派生自 CallMeGuLab-dsh-purge-safe（Apache-2.0）lib/redteam/bootstrap-runtime.js 的编排结构：
 * 下载链、lock、swap、zip 解包、KEV 拉取一律不复制，改接主仓已实现的 intel-refresh.js。
 */
import { appendFileSync, existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { HAS_FTS5, KNOWLEDGE_DDL, POC_FTS_DDL, migrateKnowledge } from './schema.js'
import {
  loadPlatformConfig, nucleiTemplatesDirOf, redteamRoot, resolveAllTools,
  savePlatformConfig, scanFolderForTools, toolkitDirOf,
} from './platform-config.js'
import {
  dropTemplateIndex, looksLikeTemplates, ownsTemplatesDir,
  templateDirCandidates, templatesStatus,
} from './template-freshness.js'
import {
  refreshIntelBundle, refreshTemplates, templatesSnapshot, TEMPLATE_TTL_HOURS,
} from './intel-refresh.js'
import { kevStatus, refreshKev } from './intel.js'

/**
 * D3 落实方式：本层刻意**不造自己的锁**。
 *   · 铺盘（mkdir recursive / DDL IF NOT EXISTS / 配置 tmp+rename）本身幂等，多进程并发安全；
 *   · 真正的临界区是模板换库，已由 intel-refresh.js 的 `.nuclei-templates.lock`
 *     用 wx + 10 分钟租约保护（LOCK_STALE_MS）—— 直接复用，不重复造锁。
 */
/** 模板刷新窗口环境变量：0 关闭自动刷新；缺省用 intel-refresh.js 的 168h。 */
export const TEMPLATE_REFRESH_ENV = 'REDTEAM_TEMPLATE_REFRESH_HOURS'

/** 日志：失败只进 bootstrap.log，不抛、不挡应用。 */
export function logLine(root, msg) {
  try {
    mkdirSync(root, { recursive: true })
    appendFileSync(join(root, 'bootstrap.log'), new Date().toISOString() + ' ' + String(msg) + '\n', 'utf8')
  } catch { /* 日志失败不挡应用 */ }
}

/** DSH_HOME 候选：显式环境变量优先，macOS 应用支持目录其次，~/.dsh 兜底。 */
export function collectHomes(env = process.env) {
  const homes = []
  const push = (home) => {
    const dir = String(home || '').trim()
    if (!dir || homes.includes(dir)) return
    homes.push(dir)
  }
  push(env.DSH_HOME)
  if (process.platform === 'darwin') {
    push(join(homedir(), 'Library', 'Application Support', 'DeepSeek Harness', 'dsh-home'))
  }
  const fallback = join(homedir(), '.dsh')
  if (existsSync(fallback) || !homes.length) push(fallback)
  return homes.filter((home, i) => i === 0 || existsSync(home))
}

/** 刷新窗口（小时）：环境变量 > 主仓 168h；0 关闭。 */
export function templateRefreshHours(env = process.env) {
  const raw = Number(env[TEMPLATE_REFRESH_ENV])
  if (Number.isFinite(raw) && raw >= 0) return raw
  return TEMPLATE_TTL_HOURS
}

/** 把数据根下的固定目录铺好（幂等）。 */
export function ensureRuntimeDirs(root) {
  const base = root || redteamRoot()
  const dirs = [base, join(base, 'engagements'), join(base, 'pocs'), join(base, 'toolkit')]
  for (const dir of dirs) mkdirSync(dir, { recursive: true })
  return { root: base, dirs }
}

/**
 * 铺知识库并统计 poc 条数（幂等）。
 * 与 store-core.kb() 用同一套 DDL / migrateKnowledge；这里开完就关，
 * 不缓存 handle，避免与 store 的数据库句柄互相持有。
 */
export function seedKnowledge(root) {
  const base = root || redteamRoot()
  mkdirSync(base, { recursive: true })
  mkdirSync(join(base, 'pocs'), { recursive: true })
  const dbPath = join(base, 'knowledge.db')
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(HAS_FTS5 ? KNOWLEDGE_DDL + POC_FTS_DDL : KNOWLEDGE_DDL)
    migrateKnowledge(db)
    const row = db.prepare('SELECT COUNT(*) AS n FROM poc').get()
    return { path: dbPath, pocs: Number(row && row.n) || 0 }
  } finally {
    db.close()
  }
}

/**
 * 回填工具路径（同步、幂等、零联网）。
 * 与 safe 仓 writeConfig 等价，但工具扫描/解析全走主仓 platform-config.js：
 *   · 清掉已失效的绝对路径；
 *   · 扫 toolkit 目录补一遍；
 *   · resolveAllTools 兜底再补一遍（PATH / 常见安装位置）；
 *   · 用户自己配的 nucleiTemplatesDir 只要还像模板库就原样保留。
 * 换过模板目录时只删 `.nuclei-index.json` 让下次检索重建，不碰用户目录。
 */
export function refreshToolPaths(root, options = {}) {
  const base = root || redteamRoot()
  const prev = loadPlatformConfig(base)
  const toolkit = prev.toolkitDir && existsSync(prev.toolkitDir)
    ? resolve(prev.toolkitDir)
    : toolkitDirOf(prev, base)
  mkdirSync(toolkit, { recursive: true })

  const tools = Object.assign({}, prev.tools || {})
  for (const [id, path] of Object.entries(tools)) {
    if (path && !existsSync(path)) tools[id] = ''
  }
  let assigned = {}
  try { assigned = scanFolderForTools(toolkit, options.scan).assigned || {} } catch { assigned = {} }
  for (const [id, path] of Object.entries(assigned)) {
    if (path && existsSync(path) && !tools[id]) tools[id] = path
  }
  try {
    for (const item of resolveAllTools({ root: base, config: Object.assign({}, prev, { toolkitDir: toolkit, tools }) })) {
      if (item.path && existsSync(item.path) && !tools[item.id]) tools[item.id] = item.path
    }
  } catch { /* PATH 扫描失败不挡 */ }

  const configured = prev.nucleiTemplatesDir && looksLikeTemplates(prev.nucleiTemplatesDir)
    ? prev.nucleiTemplatesDir
    : ''
  const discovered = templateDirCandidates(base, configured).find((d) => looksLikeTemplates(d)) || ''
  const kept = configured || discovered || (nucleiTemplatesDirOf(prev, base) || '')
  const foundAny = Object.values(tools).some((path) => path && existsSync(path))
  const cfg = savePlatformConfig({
    toolkitDir: toolkit,
    nucleiTemplatesDir: kept,
    tools,
    envAdaptConfigured: true,
    envAdaptSkip: prev.envAdaptSkip || !foundAny,
  }, base)
  if (!configured && discovered) {
    try { dropTemplateIndex(base) } catch { /* 下次检索重建 */ }
  }
  return { root: base, toolkit, nucleiTemplatesDir: kept || null, tools: cfg.tools, foundAny }
}

/** 一份只读的运行时快照，供面板 / preflight 共用。 */
export function runtimeStatus(root) {
  const base = root || redteamRoot()
  const cfg = loadPlatformConfig(base)
  return {
    ok: true,
    root: base,
    knowledgePath: join(base, 'knowledge.db'),
    knowledgeExists: existsSync(join(base, 'knowledge.db')),
    pocsDir: join(base, 'pocs'),
    toolkitDir: toolkitDirOf(cfg, base),
    templates: templatesSnapshot(base, { config: cfg }),
    templatesDetail: templatesStatus(base, { configuredDir: cfg.nucleiTemplatesDir || '' }),
    kev: kevStatus(base),
    refreshHours: templateRefreshHours(),
  }
}

/**
 * 首次铺盘。默认 download=false（D1：应用清洗路径零联网）。
 * @param options `{ root, download, background, timeoutMs, refresh }`
 *   - `download:true` 才允许后台拉取模板/KEV；
 *   - `background:true` 时刷新走后台，失败只进 bootstrap.log；
 *   - `refresh:true` 且 download:true 时额外触发一次 refreshIntelBundle（面板「刷新」用）。
 */
export async function ensureRuntime(options = {}) {
  const root = options.root || redteamRoot()
  const download = options.download === true
  const background = options.background === true
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 180000
  ensureRuntimeDirs(root)
  logLine(root, 'ensure start download=' + download + ' background=' + background)

  let knowledge = { path: join(root, 'knowledge.db'), pocs: 0 }
  try { knowledge = seedKnowledge(root) } catch (error) {
    logLine(root, 'kb fail: ' + String(error && error.message ? error.message : error))
  }

  let paths = null
  try { paths = refreshToolPaths(root) } catch (error) {
    logLine(root, 'config fail: ' + String(error && error.message ? error.message : error))
  }

  /* D1：download=false 全程离线。刷新状态权威在 kb/intel-freshness.json，
     由 intel-refresh.js 的 refreshTemplates 写；这里只读快照，不伪造时间戳。 */
  const snapshot = templatesSnapshot(root)
  const templatesDir = snapshot.dir || ''

  /* D3/D4：后台刷新复用 intel-refresh.js 自己的 wx 锁 + 10 分钟租约；
     refreshTemplates 只动 ownsTemplatesDir=true 的自有库（D2），失败只进日志。 */
  if (download && templatesDir && ownsTemplatesDir(templatesDir, root)) {
    const kick = () => {
      void refreshIntelBundle(root, { timeoutMs }).then((out) => {
        logLine(root, 'intel refresh ' + String(out && out.templates && out.templates.action))
      }).catch((error) => {
        logLine(root, 'intel refresh fail: ' + String(error && error.message ? error.message : error))
      })
    }
    if (background) kick()
    else {
      try { await refreshIntelBundle(root, { timeoutMs }) } catch (error) {
        logLine(root, 'intel refresh fail: ' + String(error && error.message ? error.message : error))
      }
    }
  }

  const report = {
    ok: true,
    root,
    knowledgePath: knowledge.path,
    pocs: knowledge.pocs,
    templatesDir: templatesDir || null,
    templates: snapshot.count,
    templatesStatus: templatesStatus(root, { configuredDir: loadPlatformConfig(root).nucleiTemplatesDir || '' }),
    kev: kevStatus(root),
    paths,
  }
  logLine(root, 'ensure done templates=' + report.templates)
  return report
}

/**
 * 按龄刷新（面板/宿主后台用）。零联网路径不要调用本函数。
 * @param options `{ root, force, timeoutMs, hours }`
 */
export async function refreshRuntime(options = {}) {
  const root = options.root || redteamRoot()
  const hours = Number(options.hours) >= 0 ? Number(options.hours) : templateRefreshHours()
  if (hours === 0 && options.force !== true) {
    return { action: 'skipped', reason: 'disabled-by-env' }
  }
  const snapshot = templatesSnapshot(root)
  if (!snapshot.dir) return { action: 'skipped', reason: 'no-templates' }
  if (!ownsTemplatesDir(snapshot.dir, root)) {
    return { action: 'skipped', reason: 'not-owned', dir: snapshot.dir }
  }
  /* 尊重环境变量覆盖的 TTL：未到龄且未强制就不联网（主仓 refreshTemplates 只看固定 168h）。 */
  if (options.force !== true && hours > 0 && snapshot.age_hours !== null && snapshot.age_hours < hours) {
    return { action: 'skipped', reason: 'fresh', age_hours: snapshot.age_hours, ttl_hours: hours }
  }
  let templates
  try {
    templates = await refreshTemplates(root, {
      force: options.force === true,
      timeoutMs: options.timeoutMs,
    })
  } catch (error) {
    templates = { action: 'failed', error: String(error && error.message ? error.message : error) }
  }
  let kev
  try {
    kev = await refreshKev({ root, force: options.force === true, timeoutMs: options.timeoutMs })
  } catch (error) {
    kev = { action: 'failed', error: String(error && error.message ? error.message : error) }
  }
  logLine(root, 'runtime refresh templates=' + templates.action + ' kev=' + kev.action)
  return { templates, kev }
}

export default {
  logLine, collectHomes, templateRefreshHours, ensureRuntimeDirs, seedKnowledge,
  refreshToolPaths, runtimeStatus, ensureRuntime, refreshRuntime,
}
