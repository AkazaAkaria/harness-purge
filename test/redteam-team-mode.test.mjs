// 红队团队任务板开关：幂等、根会话判定、预设切换时序。
//
// ★ 这些用例守的是「红队根会话能拿到宿主官方的 team_task_* 工具」这条底线。
//   判据全部按 rc5 真实源码（dsh-agent-team/lib/index.js）校准：
//   `defaultEnabled:false` + `isEnabled` 只读 rootOf 的投影 + 官方自己也是
//   「已经表态过就不再动」。
import test from "node:test";
import assert from "node:assert/strict";
import {
  ensureRedteamTeamMode,
  forgetTeamModeCheck,
  hasTeamModeEvent,
  hostUsesTeamGate,
  installTeamMode,
  isRootSession,
  presetKnown,
} from "../lib/redteam/team-mode.js";

/** 造一个最小 Session：能读事件、能 append。 */
function fakeSession(header = {}, preset = "") {
  const events = [];
  const session = {
    header: { ...header },
    events,
    append(type, data) {
      events.push({ type, data });
      return true;
    },
  };
  if (preset) {
    session.events.push({ type: "agent-preset/selected", data: { agentPreset: preset } });
  }
  return session;
}

const REDTEAM = () => true;
const NOT_REDTEAM = () => false;

/* ---------------------------------------------------------------- 根会话判定 */

test("isRootSession：origin 是子会话来源 ⇒ 不是根", () => {
  for (const origin of ["subagent", "teammate", "delegate"]) {
    assert.equal(isRootSession(fakeSession({ origin })), false, `${origin} 必须判成子会话`);
  }
  assert.equal(isRootSession(fakeSession({ origin: "SubAgent" })), false, "大小写不敏感");
});

test("isRootSession：delegationDepth > 0 ⇒ 不是根", () => {
  assert.equal(isRootSession(fakeSession({ origin: "user", delegationDepth: 1 })), false);
  assert.equal(isRootSession(fakeSession({ origin: "user", delegationDepth: 0 })), true);
});

test("isRootSession：**parentSession 不作为判据**（续接/分支出来的会话运行时自己就是根）", () => {
  /* 这是个真坑：早前拿 `!header.parentSession` 当判据，把所有从历史续接出来的
     红队会话全判成子代理，team/mode 一条都写不进去。 */
  const continued = fakeSession({ origin: "user", delegationDepth: 0, parentSession: "sess-parent" });
  assert.equal(isRootSession(continued), true, "有 parentSession 不等于不是根");
});

test("isRootSession：没有 header 时按根处理（读不到就当根，交给后续判据挡）", () => {
  assert.equal(isRootSession({}), true);
  assert.equal(isRootSession(null), true);
});

/* ---------------------------------------------------------------- 事件探测 */

test("hasTeamModeEvent：已经表过态就认（哪怕 enabled:false）", () => {
  const session = fakeSession();
  assert.equal(hasTeamModeEvent(session), false);
  session.events.push({ type: "team/mode", data: { enabled: false } });
  assert.equal(hasTeamModeEvent(session), true);
});

test("presetKnown：预设还没落到会话头上 ⇒ 判为未定（不能当成非红队）", () => {
  assert.equal(presetKnown(fakeSession()), false);
  assert.equal(presetKnown(fakeSession({ agentPreset: "standard" })), true);
  assert.equal(presetKnown(fakeSession({}, "redteam")), true);
});

/* ---------------------------------------------------------------- 幂等补写 */

test("红队根会话：补写一条 team/mode { enabled: true }", () => {
  const session = fakeSession({ origin: "user" });
  const outcome = ensureRedteamTeamMode(session, REDTEAM);
  assert.equal(outcome, "enabled");
  const written = session.events.filter((e) => e.type === "team/mode");
  assert.equal(written.length, 1);
  assert.deepEqual(written[0].data, { enabled: true });
});

test("幂等：已经写过就不再写第二遍", () => {
  const session = fakeSession({ origin: "user" });
  ensureRedteamTeamMode(session, REDTEAM);
  const again = ensureRedteamTeamMode(session, REDTEAM);
  assert.equal(again, "skip-already");
  assert.equal(session.events.filter((e) => e.type === "team/mode").length, 1, "只能有一条");
});

test("★ 用户手动关掉之后不再替他打开（enabled:false 也算表过态）", () => {
  const session = fakeSession({ origin: "user" });
  session.events.push({ type: "team/mode", data: { enabled: false } });
  const outcome = ensureRedteamTeamMode(session, REDTEAM);
  assert.equal(outcome, "skip-already");
  assert.equal(session.events.filter((e) => e.type === "team/mode").length, 1, "不得覆盖用户的关闭动作");
});

test("非红队会话：一条都不写", () => {
  const session = fakeSession({ origin: "user" }, "standard");
  const outcome = ensureRedteamTeamMode(session, NOT_REDTEAM);
  assert.equal(outcome, "skip-not-redteam");
  assert.equal(session.events.filter((e) => e.type === "team/mode").length, 0);
});

test("预设未定：不写、且不钉死（下一轮还要再判一次）", () => {
  const session = fakeSession({ origin: "user" });
  const outcome = ensureRedteamTeamMode(session, NOT_REDTEAM);
  assert.equal(outcome, "skip-unknown-preset");
  assert.equal(session.events.filter((e) => e.type === "team/mode").length, 0);
  /* 预设随后落到会话头上 → 同一会话对象还要能被再次判定 */
  session.header.agentPreset = "redteam";
  const second = ensureRedteamTeamMode(session, REDTEAM);
  assert.equal(second, "enabled", "预设落定后必须能补写，不能被早前的判定永久钉死");
});

test("子会话：不写（isEnabled 只读根会话的投影，写了也没用）", () => {
  const session = fakeSession({ origin: "subagent" });
  const outcome = ensureRedteamTeamMode(session, REDTEAM);
  assert.equal(outcome, "skip-not-root");
  assert.equal(session.events.filter((e) => e.type === "team/mode").length, 0);
});

test("没有 session / 没有 append 方法：如实报出来，不抛", () => {
  assert.equal(ensureRedteamTeamMode(null, REDTEAM), "skip-no-session");
  assert.equal(ensureRedteamTeamMode({}, REDTEAM), "skip-no-session");
});

test("append 抛错：报 error，不炸穿调用方", () => {
  const session = {
    header: { origin: "user" },
    events: [],
    append() { throw new Error("append rejected"); },
  };
  assert.equal(ensureRedteamTeamMode(session, REDTEAM), "error");
});

test("forgetTeamModeCheck：预设切走再切回来时能重新判定", () => {
  const session = fakeSession({ origin: "user" }, "standard");
  assert.equal(ensureRedteamTeamMode(session, NOT_REDTEAM), "skip-not-redteam");
  /* 模拟用户切到红队 */
  session.events.push({ type: "agent-preset/selected", data: { agentPreset: "redteam" } });
  forgetTeamModeCheck(session);
  const second = ensureRedteamTeamMode(session, REDTEAM);
  assert.equal(second, "enabled");
});

/* ---------------------------------------------------------------- 宿主版本 */

test("hostUsesTeamGate：rc.1 experimental（没有 isEnabled）⇒ 不写事件", () => {
  assert.equal(hostUsesTeamGate({ get: () => ({ tryMembership() {} }) }), false);
  assert.equal(hostUsesTeamGate({ get: () => ({ isEnabled() {} }) }), true);
  /* 读不到服务时按新版走 —— 写事件是安全的那一侧。 */
  assert.equal(hostUsesTeamGate({ get: () => undefined }), true);
});

/* ---------------------------------------------------------------- 挂载 */

test("installTeamMode：三个入口都挂上，返回的取消函数可用", () => {
  const handlers = new Map();
  const ctx = {
    get: () => ({ isEnabled() {} }),
    on(event, fn) {
      handlers.set(event, fn);
      return () => handlers.delete(event);
    },
  };
  const dispose = installTeamMode(ctx);
  assert.ok(handlers.has("agent/created"), "要监听 agent/created");
  assert.ok(handlers.has("session/event"), "要监听 session/event（用户中途切预设）");
  assert.ok(handlers.has("agent/pre-step"), "要监听 agent/pre-step（兜底重判）");
  dispose();
  assert.equal(handlers.size, 0, "取消订阅后不该留着监听器");
});

test("installTeamMode：rc.1 宿主一条都不挂", () => {
  const handlers = new Map();
  const ctx = {
    get: () => ({ tryMembership() {} }),
    on(event, fn) { handlers.set(event, fn); return () => {}; },
  };
  installTeamMode(ctx);
  assert.equal(handlers.size, 0, "experimental team 本来就常开，不该挂任何监听");
});

test("installTeamMode：enabled:false ⇒ 直接返回空函数", () => {
  const handlers = new Map();
  const ctx = {
    get: () => ({ isEnabled() {} }),
    on(event, fn) { handlers.set(event, fn); return () => {}; },
  };
  installTeamMode(ctx, { enabled: false });
  assert.equal(handlers.size, 0);
});

test("installTeamMode：agent/created 事件里同步补写（赶在工具解析之前）", () => {
  const handlers = new Map();
  const ctx = {
    get: () => ({ isEnabled() {} }),
    on(event, fn) { handlers.set(event, fn); return () => {}; },
  };
  installTeamMode(ctx);
  const session = fakeSession({ origin: "user", agentPreset: "redteam" });
  handlers.get("agent/created")({ agent: { session } });
  const written = session.events.filter((e) => e.type === "team/mode");
  assert.equal(written.length, 1, "agent/created 里必须同步写完，不能推微任务");
  assert.deepEqual(written[0].data, { enabled: true });
});

test("installTeamMode：非红队会话在 agent/created 里一条都不写", () => {
  const handlers = new Map();
  const ctx = {
    get: () => ({ isEnabled() {} }),
    on(event, fn) { handlers.set(event, fn); return () => {}; },
  };
  installTeamMode(ctx);
  const session = fakeSession({ origin: "user", agentPreset: "standard" });
  handlers.get("agent/created")({ agent: { session } });
  assert.equal(session.events.filter((e) => e.type === "team/mode").length, 0, "别的预设一条都不写");
});

test("installTeamMode：session/event 收到预设切换 ⇒ 放开判定并补写", async () => {
  const handlers = new Map();
  const ctx = {
    get: () => ({ isEnabled() {} }),
    on(event, fn) { handlers.set(event, fn); return () => {}; },
  };
  installTeamMode(ctx);
  const session = fakeSession({ origin: "user", agentPreset: "standard" });
  handlers.get("session/event")(session, { type: "agent-preset/selected", data: { agentPreset: "redteam" } });
  await new Promise((done) => setImmediate(done));
  const written = session.events.filter((e) => e.type === "team/mode");
  assert.equal(written.length, 1, "切到红队后必须补上 team/mode");
});
