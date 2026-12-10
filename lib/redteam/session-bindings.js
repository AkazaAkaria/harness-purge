/**
 * 会话级靶标绑定（进程内）。
 *
 * `tools.js` 里的 `bindings` 仍按 rootId 作为 key，供资产工具解析使用；
 * 这里额外按 session 对象记一份，让角色稿解析在子会话里能沿
 * `session.header.parentSession` 走到父/根会话的绑定，而不是去读
 * `$DSH_HOME/redteam/current`（那个全局指针在多会话并行时会串）。
 *
 * 边界：进程内状态，dsh 重启后清空；与会话绑定语义一致。
 */

let bySession = new WeakMap()
const byRoot = new Map()
const ROOT_CAP = 400
const ROOT_EVICT = 100

function evictRootsIfOverflow() {
  if (byRoot.size < ROOT_CAP) return
  let i = 0
  for (const key of byRoot.keys()) {
    if (i >= ROOT_EVICT) break
    byRoot.delete(key)
    i += 1
  }
}

function sessionOf(value) {
  return value && typeof value === 'object' ? value : undefined
}

function rootSessionOf(session) {
  let current = sessionOf(session)
  const visited = new Set()
  while (current !== undefined) {
    const parentId = current.header && current.header.parentSession
    if (parentId === undefined || parentId === null || parentId === '') return current
    const id = String(parentId)
    if (visited.has(id)) return current
    visited.add(id)
    const store = current.store
    const parent = store && typeof store.get === 'function' ? store.get(id) : undefined
    if (parent === undefined || parent === null) return undefined
    current = parent
  }
  return undefined
}

/** 记录「会话 → 靶标」；同时把根会话 id 也记一份，供子会话无父对象时兜底。 */
export function rememberSessionBinding(session, engagementId) {
  const s = sessionOf(session)
  const id = typeof engagementId === 'string' ? engagementId.trim() : ''
  if (s === undefined || id === '') return
  bySession.set(s, id)
  const root = rootSessionOf(s)
  if (root !== undefined && typeof root.id === 'string' && root.id !== '') {
    byRoot.set(root.id, id)
    evictRootsIfOverflow()
  }
}

/** 已知根会话 id 时直接登记，避免为了拿根会话去建父链。 */
export function rememberRootBinding(rootId, engagementId) {
  const id = typeof engagementId === 'string' ? engagementId.trim() : ''
  if (typeof rootId !== 'string' || rootId === '' || id === '') return
  byRoot.set(rootId, id)
  evictRootsIfOverflow()
}

/** 解除会话绑定（显式 unbind 用）；同时清掉根 id 兜底。 */
export function forgetSessionBinding(session) {
  const s = sessionOf(session)
  if (s === undefined) return
  bySession.delete(s)
  const root = rootSessionOf(s)
  if (root !== undefined && typeof root.id === 'string' && root.id !== '') byRoot.delete(root.id)
}

/**
 * 沿当前会话的父链查绑定：先查对象级，再查根 id，最后逐级向上。
 * 找不到返回空串；调用方再决定是否回落到全局 current（兼容老会话）。
 */
export function lookupSessionBinding(session) {
  let current = sessionOf(session)
  if (current === undefined) return ''
  const visited = new Set()
  while (current !== undefined) {
    const direct = bySession.get(current)
    if (typeof direct === 'string' && direct !== '') return direct
    const ownId = typeof current.id === 'string' ? current.id : ''
    if (ownId !== '' && byRoot.has(ownId)) {
      const rootHit = byRoot.get(ownId)
      if (typeof rootHit === 'string' && rootHit !== '') return rootHit
    }
    const parentId = current.header && current.header.parentSession
    if (parentId === undefined || parentId === null || parentId === '') return ''
    const id = String(parentId)
    if (visited.has(id)) return ''
    visited.add(id)
    const store = current.store
    const parent = store && typeof store.get === 'function' ? store.get(id) : undefined
    if (parent === undefined || parent === null) {
      const rootHit = byRoot.get(id)
      return typeof rootHit === 'string' ? rootHit : ''
    }
    current = parent
  }
  return ''
}

/** 仅测试用：清掉模块级状态，避免用例之间互相污染。 */
export function clearSessionBindingsForTest() {
  bySession = new WeakMap()
  for (const key of byRoot.keys()) byRoot.delete(key)
}
