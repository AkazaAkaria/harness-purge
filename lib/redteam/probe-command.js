/**
 * 宿主侧 /redteam-probe 命令：不经过模型，直接读写当前 live 会话的靶标绑定。
 *
 * 单独成模块的原因：
 *   - tools.js 只在红队预设下加载，命令必须挂在主插件（所有会话都能注册）；
 *   - 测试可以直接调用 registerRedteamProbe()，不需要跑整个主插件 apply()。
 *
 * 依赖 tools.js 的会话级 bindings；这些 bindings 是进程内 Map，
 * dsh 重启后清空是设计行为，命令只用于验证生命周期，不做持久化。
 */
export function registerRedteamProbe(commands, ctx) {
  if (!commands || typeof commands.register !== 'function') return false
  commands.register({
    name: 'redteam-probe',
    description: '宿主侧会话绑定探针（不经过模型）：status | bind <靶标 id/名称> | unbind | list',
    input: { hint: 'status | bind <靶标 id/名称> | unbind | list' },
    handler: async (invocation) => {
      try {
        const agent = invocation?.agent
        if (!agent || !agent.session) {
          return { kind: 'error', text: 'redteam-probe：取不到当前 live agent/session（请在红队会话里执行）' }
        }
        const { redteamBindingSnapshot, redteamBindSession, redteamUnbindSession } = await import('./tools.js')
        const exec = { agent, signal: new AbortController().signal }
        const raw = String(invocation.rawInput ?? '').trim()
        const words = raw.split(/\s+/).filter(Boolean)
        const action = (words[0] || 'status').toLowerCase()
        let store
        try { store = typeof ctx.get === 'function' ? ctx.get('redteam') : undefined } catch { store = undefined }
        if (!store) {
          try { store = ctx.redteam } catch { store = undefined }
        }
        if (action === 'unbind') {
          return { kind: 'success', text: JSON.stringify(redteamUnbindSession(exec), null, 2) }
        }
        if (!store) {
          return { kind: 'error', text: 'redteam-probe：ctx.redteam 不可用（当前会话不是红队模式，或 store 未挂载）' }
        }
        if (action === 'list') {
          const list = store.listEngagements()
          return {
            kind: 'success',
            text: JSON.stringify({
              ok: true,
              engagements: list.map((e) => ({ id: e.id, name: e.name, created_at: e.created_at, stats: e.stats })),
              session: redteamBindingSnapshot(exec),
            }, null, 2),
          }
        }
        if (action === 'bind') {
          const result = redteamBindSession(store, exec, words.slice(1).join(' '))
          return { kind: result.ok ? 'success' : 'error', text: JSON.stringify(result, null, 2) }
        }
        return {
          kind: 'success',
          text: JSON.stringify({
            ok: true,
            session: redteamBindingSnapshot(exec),
            note: '宿主侧命令，不经过模型；bindings 是进程内状态，dsh 重启后清空。',
          }, null, 2),
        }
      } catch (error) {
        return { kind: 'error', text: 'redteam-probe 失败：' + (error && error.message ? error.message : String(error)) }
      }
    },
  })
  return true
}
