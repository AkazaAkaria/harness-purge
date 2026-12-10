/**
 * 模板库保鲜：让「本机 nuclei 模板库有多新」变成**可见、可判、可重建**的事。
 *
 * 为什么要单独一层：
 *   模板库有 1.4 万个 yaml，逐个解析要秒级；所以检索走落盘索引缓存
 *   （`<root>/pocs/.nuclei-index.json`）。缓存一旦与实际目录脱节，
 *   「先查现成的」这一层就会**拿旧模板当新模板用** —— 比没有更危险，
 *   因为它看起来是查到了。
 *
 * 原来那层缓存的判据只有两条：目录路径相同 + 缓存不超过 7 天。
 * **目录路径相同不等于内容相同**：用户跑一次 `nuclei -update-templates`，
 * 或者插件自己那份被 git 更新过，路径一个字没变，索引却要再陈旧 7 天。
 *
 * 本模块给出三条判据：
 *   F1 **目录被动过 ⇒ 索引过期**：目录 mtime 晚于索引构建时刻就算数。
 *      目录 mtime 在直接子项增删时更新；换模板库必然增删文件 ⇒ 抓得住。
 *      （纯内容改写不改目录 mtime，这是已知边界，靠手动保鲜与 7 天兜底。）
 *   F2 **目录是插件自己那份才谈得上"刷新"**：用户自己维护的
 *      `~/.local/nuclei-templates` 只读不动 —— 那是用户的资产。
 *   F3 **状态要能一眼看出旧不旧**：有没有库、多少模板、索引多旧、目录动过没有。
 *
 * 本模块**不下载模板**。拉 1.4 万个文件是重操作，要 git 链、要网络、
 * 要磁盘，属于独立子系统；这里只做「保鲜」这一侧：索引跟得上内容、旧不旧看得见。
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync, mkdirSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, relative, isAbsolute, sep } from 'node:path'

/** 索引缓存的最长寿命（天）。即使目录 mtime 没变（纯内容改写），到点也重建。 */
export const INDEX_MAX_AGE_DAYS = 7

/**
 * 索引新鲜度判据（纯函数，便于单测）。
 *
 * ★ 判据 F1 用的是「**值比较**」而不是「大小比较」：
 *   目录 mtime 记的是「索引构建时看到的那个 mtime」，构建完再读一次，
 *   两个值不一致就是被动过。
 *   早前用的是「目录 mtime 晚于索引构建时刻」—— 目录 mtime 带亚毫秒小数
 *   （NTFS 100ns 精度），而构建时刻是整数毫秒，**同一毫秒内的写入会被
 *   误判成被动过** ⇒ 索引刚建好就被判过期 ⇒ 每次检索都重扫 1.4 万个 yaml。
 *   比值不会犯这个错：同一毫秒内建索引，mtime 前后一致。
 *
 * @param {object} input
 *   - `dir` 当前模板目录（没有则空串）
 *   - `cachedDir` 索引缓存里记的目录
 *   - `builtAt` 索引构建时刻（毫秒）
 *   - `dirMtimeMs` 当前目录的 mtime（毫秒）
 *   - `cachedDirMtimeMs` 索引缓存里记的目录 mtime（旧缓存没有 ⇒ 用不到这条）
 * @returns `{ ok, reason, age_ms, age_days, dir_changed }`
 *   `ok` 为真表示这份索引可以直接用。
 */
export function indexFreshness(input = {}) {
  const dir = String(input.dir || '')
  const cachedDir = String(input.cachedDir || '')
  const builtAt = Number(input.builtAt) || 0
  const dirMtimeMs = Number(input.dirMtimeMs) || 0
  const cachedDirMtimeMs = Number(input.cachedDirMtimeMs)
  const now = Number(input.now) || Date.now()

  if (!dir) return { ok: false, reason: 'no-dir', age_ms: 0, age_days: 0, dir_changed: false }
  if (!cachedDir) return { ok: false, reason: 'no-cache', age_ms: 0, age_days: 0, dir_changed: false }
  if (cachedDir !== dir) return { ok: false, reason: 'dir-changed', age_ms: 0, age_days: 0, dir_changed: true }

  const ageMs = builtAt > 0 ? Math.max(0, now - builtAt) : Number.POSITIVE_INFINITY
  const ageDays = Number.isFinite(ageMs) ? Math.round((ageMs / 86400000) * 10) / 10 : null

  /* 判据 F1：目录被动过 ⇒ 内容可能已经变了。
     有缓存记录的 mtime 就比值（准）；老缓存没有这条记录，退回时间比较并留 1 秒容差。 */
  let dirChanged = false
  if (Number.isFinite(cachedDirMtimeMs)) {
    dirChanged = Math.abs(dirMtimeMs - cachedDirMtimeMs) > 1
  } else if (dirMtimeMs > 0 && builtAt > 0) {
    dirChanged = dirMtimeMs - builtAt > 1000
  }
  if (dirChanged) return { ok: false, reason: 'dir-touched', age_ms: ageMs, age_days: ageDays, dir_changed: true }
  if (!Number.isFinite(ageMs)) return { ok: false, reason: 'no-build-time', age_ms: ageMs, age_days: ageDays, dir_changed: false }
  if (ageMs >= INDEX_MAX_AGE_DAYS * 86400000) {
    return { ok: false, reason: 'too-old', age_ms: ageMs, age_days: ageDays, dir_changed: false }
  }
  return { ok: true, reason: 'fresh', age_ms: ageMs, age_days: ageDays, dir_changed: false }
}

/**
 * 这个模板目录是不是「插件自己那份」。
 *
 * 判据 F2：目录在红队数据根之下（或就是默认的 `toolkit/nuclei-templates`）才算。
 * 用户自己维护的目录（`~/.local/nuclei-templates` 等）**只读不动**。
 */
export function ownsTemplatesDir(dir, root) {
  if (!dir || !root) return false
  const target = String(dir)
  const base = String(root)
  if (target === base) return true
  const rel = relative(base, target)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return false
  return rel.split(sep).length > 0
}

/**
 * 模板目录的候选位置（与 store 的探测口径一致，便于独立使用）。
 *
 * @param root 红队数据根。
 * @param configured 配置里指定的目录（优先）。
 * @param options `{ homeDefaults }` —— 是否包含 `~/` 与系统级默认目录，默认 true。
 *   传 false 时只看 `root/toolkit/nuclei-templates`，用于测试隔离：
 *   否则一个临时 root 的测试会被宿主机上真实存在的 `~/nuclei-templates` 污染，
 *   断言「没有模板库」永远失败（这不是代码错，是探测面包含了宿主资产）。
 */
export function templateDirCandidates(root, configured = '', options = {}) {
  const out = []
  if (configured) out.push(configured)
  if (root) out.push(join(root, 'toolkit', 'nuclei-templates'))
  if (options.homeDefaults !== false) {
    out.push(join(homedir(), '.local', 'nuclei-templates'))
    out.push(join(homedir(), 'nuclei-templates'))
    out.push('/usr/share/nuclei-templates')
    out.push('/opt/nuclei-templates')
  }
  return [...new Set(out)]
}

/**
 * 目录里像不像一个模板库（有成批 yaml，或 nuclei 的标准分类子目录）。
 *
 * 早前只判「目录存在」，空目录也算模板库 —— 结果 refreshTemplates 把一个空目录
 * 当现成库跳过下载，面板也把空目录报成「已装模板」。补齐判据（与 safe 仓同口径）：
 *   · 有 http/ssl/dns 任一标准分类子目录 ⇒ 是（nuclei 官方库结构）；
 *   · 或目录下能数出 ≥20 个 yaml/yml（浅扫 cap=20，够快）。
 * 纯手写的小目录（几个 yaml）不算模板库，避免误判用户随手建的文件夹。
 */
export function looksLikeTemplates(dir) {
  if (!dir || !existsSync(dir)) return false
  let stat
  try {
    stat = statSync(dir)
    if (!stat.isDirectory()) return false
  } catch { return false }
  try {
    for (const sub of ['http', 'ssl', 'dns']) {
      if (existsSync(join(dir, sub))) return true
    }
  } catch { /* 继续数 yaml */ }
  let n = 0
  const walk = (base, depth) => {
    if (n >= 20 || depth > 6) return
    let entries
    try { entries = readdirSync(base, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (n >= 20) return
      if (entry.isDirectory()) walk(join(base, entry.name), depth + 1)
      else if (/\.ya?ml$/i.test(entry.name)) n += 1
    }
  }
  walk(dir, 0)
  return n >= 20
}

/** 读索引缓存的元信息（不解析全部 items）。 */
function readCacheMeta(cachePath) {
  if (!existsSync(cachePath)) return null
  try {
    const cached = JSON.parse(readFileSync(cachePath, 'utf8'))
    if (!cached || !Array.isArray(cached.items)) return null
    return {
      dir: String(cached.dir || ''),
      builtAt: Number(cached.built_at || 0),
      count: cached.items.length,
      dirMtimeMs: Number(cached.dir_mtime),
    }
  } catch {
    return null
  }
}

/** 读某个目录当前的 mtime（读不到就是 0）。 */
export function dirMtimeOf(dir) {
  try { return dir ? statSync(dir).mtimeMs : 0 } catch { return 0 }
}

/**
 * 模板库状态（面板 / 工具 / preflight 共用一份）。
 *
 * @param root 红队数据根。
 * @param options `{ configuredDir, homeDefaults }` —— 配置里指定的模板目录（优先）；
 *   `homeDefaults:false` 只探测插件自己那份，供测试隔离宿主资产。
 */
export function templatesStatus(root, options = {}) {
  const candidates = templateDirCandidates(root, options.configuredDir || '', options)
  const dir = candidates.find((candidate) => looksLikeTemplates(candidate)) || ''
  const cachePath = root ? join(root, 'pocs', '.nuclei-index.json') : ''
  const meta = cachePath ? readCacheMeta(cachePath) : null
  const dirMtimeMs = dirMtimeOf(dir)
  const freshness = indexFreshness({
    dir,
    cachedDir: meta?.dir || '',
    builtAt: meta?.builtAt || 0,
    dirMtimeMs,
    cachedDirMtimeMs: meta?.dirMtimeMs,
  })
  return {
    dir: dir || null,
    owned: ownsTemplatesDir(dir, root),
    index_built_at: meta?.builtAt || 0,
    index_count: meta?.count || 0,
    index_age_days: freshness.age_days,
    /* 索引还能不能直接用：不能就要重建。 */
    index_usable: freshness.ok,
    index_reason: freshness.reason,
    /* 目录在索引构建后被动过 —— 内容可能已经变了。 */
    dir_changed: freshness.dir_changed,
    dir_mtime: dirMtimeMs || null,
    max_age_days: INDEX_MAX_AGE_DAYS,
    note: !dir
      ? '本机没有 nuclei 模板库；要用模板层就先装一份（nuclei -update-templates 或 setup.sh）'
      : (!meta
        ? '还没有建过模板索引；跑一次模板保鲜就会生成'
        : (freshness.ok
          ? '索引与目录一致'
          : '索引已过期（' + freshness.reason + '），检索到的可能是旧模板；跑一次模板保鲜重建')),
  }
}

/**
 * 保鲜：重建模板索引缓存。
 *
 * **只重建索引，不下载、不删除、不替换模板目录** —— 那是用户的资产。
 *
 * @param root 红队数据根。
 * @param options `{ configuredDir, rebuild }` —— `rebuild:false` 时只在索引过期时才重建。
 * @returns `{ action, reason?, status }`
 */
export function refreshTemplateIndex(root, options = {}) {
  if (!root) return { action: 'skipped', reason: 'no-root' }
  const status = templatesStatus(root, options)
  if (!status.dir) return { action: 'skipped', reason: 'no-templates', status }
  if (options.rebuild === false && status.index_usable) {
    return { action: 'skipped', reason: 'already-fresh', status }
  }
  /* 索引重建由 store 负责（它才有遍历模板目录那套解析逻辑）。
     这里只提供判据与落点，避免把同一套 yaml 解析写两遍。 */
  const cachePath = join(root, 'pocs', '.nuclei-index.json')
  return {
    action: 'needs-rebuild',
    reason: status.index_usable ? 'forced' : status.index_reason,
    cache_path: cachePath,
    status,
  }
}

/** 把索引缓存删掉 —— 换过模板目录后调用，下一次检索会重建。 */
export function dropTemplateIndex(root) {
  if (!root) return false
  const cachePath = join(root, 'pocs', '.nuclei-index.json')
  try {
    if (!existsSync(cachePath)) return false
    /* 只删这一个缓存文件，不碰 pocs 目录里的其它东西。 */
    unlinkSync(cachePath)
    return true
  } catch {
    return false
  }
}

/**
 * 写一个新的索引缓存（由 store 遍历完模板目录后调用）。
 *
 * 记下 `dir_mtime` —— 构建时看到的目录 mtime。下次比对时用**值比较**
 * 判断目录有没有被动过（同一毫秒内的写入不会误判，见 indexFreshness 的说明）。
 */
export function writeTemplateIndex(root, dir, items) {
  if (!root) return false
  const cachePath = join(root, 'pocs', '.nuclei-index.json')
  try {
    mkdirSync(join(root, 'pocs'), { recursive: true })
    writeFileSync(cachePath, JSON.stringify({
      built_at: Date.now(),
      dir,
      dir_mtime: dirMtimeOf(dir),
      items,
    }), 'utf8')
    return true
  } catch {
    return false
  }
}
