// 红队 store 的健壮性：库打不开 / 关不掉时，插件不得整体崩掉。
//
// 背景：store.apply 直接 new RedteamStore(root)，目录只读、SQLite 文件损坏、
// 磁盘满等情况下构造函数会抛错。抛错冒泡到插件 apply ⇒ 整个 dsh-purge 加载失败，
// 连提示词注入与补丁能力一起失效。加固后：store 打不开就跳过红队面板，
// 插件其余能力照常；关库失败也不阻断停用流程。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { apply } from "../lib/redteam/store.js";

function makeCtx() {
  const effects = [];
  const provided = new Map();
  const logs = [];
  return {
    ctx: {
      logger: {
        error: (...args) => { logs.push(["error", ...args]); },
        warn: (...args) => { logs.push(["warn", ...args]); },
      },
      effect: (fn) => { effects.push(fn); },
      provide: (key, value) => { provided.set(key, value); },
    },
    effects,
    provided,
    logs,
  };
}

test("store 打开失败：apply 不抛错，红队服务缺席但插件继续", () => {
  const fake = makeCtx();
  // 指向一个**文件**而非目录 ⇒ 建库时必然失败。
  const notADir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "purge-store-")), "afile");
  fs.writeFileSync(notADir, "x");

  assert.doesNotThrow(() => apply(fake.ctx, { root: notADir }));
  assert.equal(fake.provided.has("redteam"), false, "库打不开时不应发布 redteam 服务");
  assert.ok(
    fake.logs.some((l) => l[0] === "error"),
    "库打不开必须留一条 error 日志，不能静默吞掉",
  );
});

test("store 正常路径：服务被发布，effect 收口能关库", () => {
  const fake = makeCtx();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "purge-store-ok-"));
  apply(fake.ctx, { root });
  assert.equal(fake.provided.has("redteam"), true, "正常路径必须发布 redteam 服务");
  assert.equal(fake.effects.length, 1, "必须注册一个 effect 用于关库");
  assert.doesNotThrow(() => fake.effects[0](), "effect 收口不得抛错");
});

test("store 关闭失败：不阻断停用流程", () => {
  const fake = makeCtx();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "purge-store-close-"));
  apply(fake.ctx, { root });
  const store = fake.provided.get("redteam");
  // 制造关库异常：把 close 换成抛错的实现。
  store.close = () => { throw new Error("close failed"); };
  assert.doesNotThrow(() => fake.effects[0](), "关库失败不得冒泡（否则停用流程卡住）");
});
