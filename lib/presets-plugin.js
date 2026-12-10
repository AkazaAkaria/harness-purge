// Registers the `unrestricted` agent preset into DSH's mode dropdown.
//
// DSH 0.1.7+ / 0.2.x 的模式下拉只认 agentPresets.register()：把文件夹丢进
// ~/.dsh/.agent-presets/ 不会出现在下拉里（redteam 早期也踩过这个坑，见
// lib/redteam/index.js 里的同样套路）。主线 dsh-purge 只给 redteam 做了软注册，
// unrestricted 一直没有注册链路 —— 这就是「装了包却看不到无限制模式」的根因。
//
// 这里复用 lib/redteam/preset-composition.js 的解析器（纯 node builtins，
// 无外部依赖），等 registry 就绪后注册一次，卸载时释放。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readPresetDefinition } from "./redteam/preset-composition.js";
import { presetCarriesRemovedKey } from "./redteam/index.js";

export const name = "dsh-purge-presets";
export const inject = [];

const PRESET_ID = "unrestricted";
const RETRY_LIMIT = 40;

function dshHome() {
  return process.env.DSH_HOME || join(homedir(), ".dsh");
}

/** 用户目录里已落地 / 已适配的那份优先；否则退回包内模板。 */
function presetDir() {
  const user = join(dshHome(), ".agent-presets", PRESET_ID);
  try {
    if (existsSync(join(user, "agent.cordis.yml")) || existsSync(join(user, "preset.yml"))) {
      // 旧版本装过的预设可能还带着 0.2.1 已移除的 toolFilter：注册即判 broken、模式下拉消失。
      // 用户副本不动它，注册改走干净模板；模板会在下次 refresh 覆盖回用户目录。
      const stale = join(user, "agent.cordis.yml");
      if (existsSync(stale) && presetCarriesRemovedKey(stale)) {
        return fileURLToPath(new URL(`../presets/${PRESET_ID}`, import.meta.url));
      }
      return user;
    }
  } catch { /* 没有 DSH_HOME，退回包内 */ }
  return fileURLToPath(new URL(`../presets/${PRESET_ID}`, import.meta.url));
}

function writeStatus(definition, dir, broken) {
  try {
    const dirName = join(dshHome(), "redteam");
    const file = join(dirName, "preset-unrestricted-declare.json");
    mkdirSync(dirName, { recursive: true });
    let prev = {};
    try { prev = JSON.parse(readFileSync(file, "utf8")); } catch { /* first */ }
    writeFileSync(file, JSON.stringify({
      ...prev,
      ok: !broken,
      phase: broken ? "registered-broken" : "registered",
      id: definition.id,
      name: definition.name,
      plugins: Array.isArray(definition.plugins) ? definition.plugins.length : -1,
      dir,
      broken,
      at: new Date().toISOString(),
    }, null, 2), "utf8");
  } catch { /* 诊断写失败不挡注册 */ }
}

export function apply(ctx) {
  let release;
  let stopped = false;
  let tries = 0;

  const registry = () => {
    try {
      if (ctx.agentPresets && typeof ctx.agentPresets.register === "function") return ctx.agentPresets;
    } catch { /* without inject */ }
    try {
      const reg = ctx.get?.("agentPresets");
      if (reg && typeof reg.register === "function") return reg;
    } catch { /* 服务还没起 */ }
    return null;
  };

  const declare = async () => {
    if (stopped) return;
    const reg = registry();
    if (!reg) {
      if (tries++ < RETRY_LIMIT) setTimeout(declare, 500);
      return;
    }
    let definition;
    let dir;
    try {
      dir = presetDir();
      definition = readPresetDefinition(PRESET_ID, dir);
    } catch (error) {
      ctx.logger?.warn?.("dsh-purge-presets: 读取预设失败 %s", error?.message || String(error));
      return; // 定义非法，重试无意义
    }
    try {
      if (release) { try { await release(); } catch { /* ignore */ } release = undefined; }
      release = await reg.register(definition);
      if (stopped) { try { await release(); } catch { /* ignore */ } release = undefined; return; }
      let broken = null;
      try {
        const row = (await reg.list()).find((p) => p.id === PRESET_ID);
        broken = row?.broken || null;
      } catch { /* ignore */ }
      writeStatus(definition, dir, broken);
      if (broken) ctx.logger?.warn?.("dsh-purge-presets: 已注册但标记 broken: %s", broken);
      else ctx.logger?.info?.("dsh-purge-presets: 已注册预设 %s（%s）", definition.name || PRESET_ID, dir);
    } catch (error) {
      const msg = error && error.message ? error.message : String(error);
      ctx.logger?.warn?.("dsh-purge-presets: 注册失败 %s", msg);
      // 重复注册 / 定义非法属终态，刷日志无意义
      if (/already|duplicate|invalid/i.test(msg)) return;
      if (tries++ < RETRY_LIMIT) setTimeout(declare, 1000);
    }
  };

  declare();

  ctx.effect(() => async () => {
    stopped = true;
    try { await release?.(); } catch { /* ignore */ }
  }, "dsh-purge-presets.registration");
}

export default { name, inject, apply };
