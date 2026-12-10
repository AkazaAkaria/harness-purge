/**
 * 红队子会话的角色稿。
 *
 * 指挥派活时在任务第一行写 `redteamRole: <code>`。
 * 子会话领到这条用户消息时记下角色，组装系统提示词时把
 * `engagements/<靶标>/agents/<code>.md` 原样放进清洗稿和运行环境前提之间。
 * 没有这一行就不猜角色。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isChildAgentContext, isRedteamSession } from '../identity.js'
import { redteamRoot } from './platform-config.js'
import { lookupSessionBinding } from './session-bindings.js'

const ROLE_TAG = /^[ \t]*redteamRole:[ \t]*(recon|assess|vuln-scan|exploit|internal)[ \t]*$/im
const READ_ONLY_TAG = /^[ \t]*redteamReadOnly:[ \t]*true[ \t]*$/im

const roleBySession = new Map()
// 模块级 Map,跨 install/dispose 都不清,长开进程 session id 持续堆积。
// FIFO 兜底:超过 400 淘汰最早 100 条;角色很短(字符串),阈值可以放宽。
const ROLE_SESSION_CAP = 400
const ROLE_SESSION_EVICT = 100

function evictRoleBySessionIfOverflow() {
  if (roleBySession.size < ROLE_SESSION_CAP) return
  let i = 0
  for (const k of roleBySession.keys()) {
    if (i >= ROLE_SESSION_EVICT) break
    roleBySession.delete(k)
    i += 1
  }
}

export function parseRedteamRole(text) {
  const matched = String(text || '').match(ROLE_TAG)
  return matched ? matched[1].toLowerCase() : ''
}

export function parseReadOnlyFlag(text) {
  return READ_ONLY_TAG.test(String(text || ''))
}

export function textOfMessage(message) {
  if (!message) return ''
  if (typeof message === 'string') return message
  const content = message.content ?? message.text
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((block) => (typeof block?.text === 'string' ? block.text : '')).join('\n')
}

function remember(agent, role) {
  const ids = [agent?.session?.id, agent?.id].filter((id) => id !== undefined && id !== null)
  if (ids.length) evictRoleBySessionIfOverflow()
  for (const id of ids) roleBySession.set(String(id), role)
}

function isRedteamChild(session, agent) {
  const wrapped = { session, agent: agent ? { ...agent, session } : { session } }
  return isChildAgentContext(wrapped) && isRedteamSession(wrapped)
}

const leafBoundaryApplied = new WeakSet()
const readOnlyApplied = new WeakSet()
const LEAF_DELEGATION_TOOLS = ['subagent', 'subagent_fork']

/**
 * 验收用只读子代理的允许清单。
 *
 * 只在子会话首条消息显式写 `redteamReadOnly: true` 时生效；真实 recon 子会话
 * 不写这个标记，仍保留 redteam_asset_add 等写工具，避免把正常信息收集废掉。
 * 清单里的名字都来自红队预设当前可见工具；`definitions()` 先做一次交集，
 * 避免预设裁剪后某个名字不存在导致整条 allow 规则注册失败。
 */
const READ_ONLY_ALLOW = [
  'redteam_session_info',
  'redteam_asset_query',
  'redteam_asset_get',
  'redteam_asset_stats',
  'redteam_asset_graph',
  'redteam_asset_timeline',
  'redteam_access_list',
  'redteam_credential_list',
  'redteam_vuln_query',
  'redteam_score_list',
  'redteam_score_report',
  'redteam_report_targets',
  'redteam_attack_chain',
  'redteam_attack_path',
  'redteam_chain',
  'redteam_domain_index',
  'redteam_poc_list',
  'redteam_poc_get',
  'redteam_poc_search',
  'redteam_shot_list',
  'redteam_tunnel_list',
  'redteam_web_list',
  'redteam_webshell_list',
  'redteam_sessions',
  'redteam_session_check',
  'redteam_roles',
  'redteam_preflight',
  'read',
  'glob',
  'grep',
  'search_context',
  'conversation_search',
  'skill',
  'web_search',
  'web_fetch',
]

/**
 * 验收只读子代理：把可见工具收窄到 READ_ONLY_ALLOW。
 * 必须在子会话执行第一条模型请求前调用（agent/inbox/claimed 就是最早能拿到
 * 首条消息里标记的时点）。
 */
export function enforceAcceptanceReadOnly(agent) {
  if (!agent || typeof agent !== 'object' || readOnlyApplied.has(agent)) return
  const tools = agent.ctx?.tools
  if (!tools || typeof tools.restrict !== 'function') return
  readOnlyApplied.add(agent)
  const visible = new Set()
  try {
    const defs = typeof tools.definitions === 'function' ? tools.definitions() : []
    for (const def of Array.isArray(defs) ? defs : []) {
      if (def && typeof def.name === 'string' && def.name !== '') visible.add(def.name)
    }
  } catch { /* 读不到可见清单就不收窄，避免误伤 */ }
  if (visible.size === 0) return
  const allow = READ_ONLY_ALLOW.filter((name) => visible.has(name))
  if (allow.length === 0) return
  try {
    tools.restrict({ allow })
  } catch { /* 预设差异导致名字不全时保持原工具面，至少不阻断子会话 */ }
}

/**
 * 红队子会话的叶子边界：委派工具从子会话可见工具里摘掉。
 *
 * 0.2.2-rc.3 的 `dsh-tool-subagent` 已拒绝 `toolFilter` 配置（注册即判 broken），
 * 但 `agent.ctx.tools.restrict()` 仍是宿主公开能力。这里在子会话领到第一条消息时
 * 对它自己的 scoped ctx 下 deny 层；`subagent`/`subagent_fork` 都是已注册全局工具，
 * 逐个 try 是因为普通会话可能只注册了其中一个。
 *
 * 注意：只 deny 委派工具，不动 redteam_*、文件、检索和 MCP；角色稿仍可正常落库。
 */
export function enforceChildToolBoundary(agent) {
  if (!agent || typeof agent !== 'object' || leafBoundaryApplied.has(agent)) return
  const tools = agent.ctx?.tools
  if (!tools || typeof tools.restrict !== 'function') return
  leafBoundaryApplied.add(agent)
  for (const name of LEAF_DELEGATION_TOOLS) {
    try {
      tools.restrict({ deny: [name] })
    } catch { /* 未注册 / 已被父层限制：不是错误，跳过 */ }
  }
}

export function noteClaimedMessage(payload) {
  const agent = payload?.agent
  const session = agent?.session
  if (!isRedteamChild(session, agent)) return
  const messageText = textOfMessage(payload?.message)
  if (parseReadOnlyFlag(messageText)) enforceAcceptanceReadOnly(agent)
  else enforceChildToolBoundary(agent)
  const role = parseRedteamRole(messageText)
  if (!role) return
  remember(agent, role)
}

function roleFromSessionEvents(session) {
  const events = []
  try {
    if (typeof session?.snapshotEvents === 'function') {
      const got = session.snapshotEvents()
      if (Array.isArray(got)) events.push(...got)
    }
  } catch { /* 读不到历史就只用已记下的角色 */ }
  if (Array.isArray(session?.events)) events.push(...session.events)
  let found = ''
  for (const event of events) {
    if (!event || event.type !== 'user/message') continue
    const data = event.data
    const role = parseRedteamRole(textOfMessage(data?.message || data))
    if (role) found = role
  }
  return found
}

function safeEngagementId(id) {
  const text = String(id || '').trim()
  if (!text || text.length > 200) return ''
  if (text.includes('..') || text.includes('/') || text.includes('\\') || text.includes('\0')) return ''
  return text
}

function currentEngagementId(session) {
  // 先按会话绑定解析：子会话沿 parentSession 找到根会话的绑定。
  // 这样多个靶标并行时，角色稿不会跟着全局 current 串到另一个靶标。
  const bound = safeEngagementId(lookupSessionBinding(session))
  if (bound) return bound
  try {
    const root = redteamRoot()
    const id = safeEngagementId(readFileSync(join(root, 'current'), 'utf8'))
    if (!id) return ''
    if (!existsSync(join(root, 'engagements', id, 'agents'))) return ''
    return id
  } catch {
    return ''
  }
}

function readRoleFile(engagementId, role) {
  const id = safeEngagementId(engagementId)
  if (!id || !parseRedteamRole('redteamRole: ' + role)) return ''
  try {
    const path = join(redteamRoot(), 'engagements', id, 'agents', role + '.md')
    if (!existsSync(path)) return ''
    return readFileSync(path, 'utf8').trim()
  } catch {
    return ''
  }
}

export function resolveSubagentRoleText(context) {
  try {
    const agent = context?.agent
    const session = agent?.session || context?.session
    if (!isRedteamChild(session, agent)) return ''
    const sessionId = session?.id ?? agent?.id
    let role = sessionId !== undefined && sessionId !== null
      ? roleBySession.get(String(sessionId)) || ''
      : ''
    if (!role) {
      role = roleFromSessionEvents(session)
      if (role) remember(agent || { session }, role)
    }
    if (!role) return ''
    return readRoleFile(currentEngagementId(session), role)
  } catch {
    return ''
  }
}

export function installSubagentRoleCapture(ctx) {
  if (!ctx || typeof ctx.on !== 'function') return
  if (ctx.__dshPurgeRoleCapture) return
  ctx.__dshPurgeRoleCapture = true
  const hook = (payload) => {
    try { noteClaimedMessage(payload) } catch { /* 记角色失败不阻断领消息 */ }
  }
  // ctx.effect:plugin dispose 时解绑 agent/inbox/claimed,否则重载后角色记录函数 N 份叠加触发。
  // installed flag:cordis 允许同一 handler 多次注册会多次触发;我们只需挂一次。
  const effect = ctx.effect
  if (typeof effect === 'function') {
    effect.call(ctx, () => {
      let installed = false
      let disposer = null
      const install = () => {
        if (installed) return
        try {
          disposer = ctx.on('agent/inbox/claimed', hook, { global: true, prepend: true })
          installed = true
        } catch { /* ignore */ }
      }
      install()
      queueMicrotask(install)
      const timer = setTimeout(install, 800)
      return () => {
        clearTimeout(timer)
        try { if (typeof disposer === 'function') disposer() } catch { /* ignore */ }
        delete ctx.__dshPurgeRoleCapture
      }
    })
    return
  }
  // ctx.effect 不可用(非 cordis 环境)时退回原逻辑。
  let installed = false
  const install = () => {
    if (installed) return
    try { ctx.on('agent/inbox/claimed', hook, { global: true, prepend: true }); installed = true } catch { /* ignore */ }
  }
  install()
  queueMicrotask(install)
  setTimeout(install, 800)
}
