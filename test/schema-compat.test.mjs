// SPDX-License-Identifier: Apache-2.0
// test/schema-compat.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import {
  SURROGATE_PATTERN,
  normalizeSurrogateSchemas,
  installSchemaCompat,
} from "../lib/schema-compat.js";

const schemaWith = (pattern) => ({
  type: "object",
  properties: { text: { type: "string", pattern } },
});

test("SURROGATE_PATTERN 锁定为 REA 那条代理对声明", () => {
  assert.equal(SURROGATE_PATTERN, String.raw`^[^\uD800-\uDFFF]*$`);
});

test("normalizeSurrogateSchemas 精确删除目标 pattern，原始 schema 不变", () => {
  const original = schemaWith(SURROGATE_PATTERN);
  const tools = [{ name: "mcp__rea__x", parameters: structuredClone(original) }];
  const before = JSON.stringify(tools[0].parameters);
  const result = normalizeSurrogateSchemas(tools, { prefix: "mcp__rea__" });
  assert.equal(result.repaired, 1);
  assert.equal(result.tools[0].parameters.properties.text.pattern, undefined);
  assert.equal(JSON.stringify(tools[0].parameters), before, "原始工具对象不被改动");
  assert.notEqual(result.tools[0], tools[0], "受影响工具被浅拷贝替换");
});

test("无命中返回原数组引用（零副作用）", () => {
  const tools = [{ name: "plain", parameters: { type: "object", properties: { a: { type: "string", pattern: "^[a-z]+$" } } } }];
  const result = normalizeSurrogateSchemas(tools);
  assert.equal(result.repaired, 0);
  assert.equal(result.tools, tools);
});

test("prefix 过滤：不匹配前缀的工具原样保留", () => {
  const tools = [
    { name: "other__x", parameters: schemaWith(SURROGATE_PATTERN) },
    { name: "mcp__rea__x", parameters: schemaWith(SURROGATE_PATTERN) },
  ];
  const result = normalizeSurrogateSchemas(tools, { prefix: "mcp__rea__" });
  assert.equal(result.repaired, 1);
  assert.equal(result.tools[0], tools[0], "不匹配前缀的工具保持原引用");
  assert.equal(result.tools[0].parameters.properties.text.pattern, SURROGATE_PATTERN);
  assert.equal(result.tools[1].parameters.properties.text.pattern, undefined);
});

test("递归覆盖 $defs / allOf / items / propertyNames 等嵌套路径", () => {
  const p = SURROGATE_PATTERN;
  const parameters = {
    $defs: { d: { pattern: p } },
    allOf: [{ pattern: p }],
    items: { pattern: p },
    propertyNames: { pattern: p },
    properties: { a: { anyOf: [{ pattern: p }, { pattern: p }] } },
  };
  const tools = [{ name: "x", parameters }];
  const result = normalizeSurrogateSchemas(tools);
  assert.equal(result.repaired, 6);
  assert.equal(result.tools[0].parameters.$defs.d.pattern, undefined);
  assert.equal(result.tools[0].parameters.allOf[0].pattern, undefined);
  assert.equal(result.tools[0].parameters.items.pattern, undefined);
  assert.equal(result.tools[0].parameters.propertyNames.pattern, undefined);
  assert.equal(result.tools[0].parameters.properties.a.anyOf[0].pattern, undefined);
  assert.equal(result.tools[0].parameters.properties.a.anyOf[1].pattern, undefined);
});

test("不可克隆的参数值跳过，不弄坏工具清单", () => {
  const tools = [{ name: "x", parameters: { properties: { fn: () => {} }, pattern: SURROGATE_PATTERN } }];
  const result = normalizeSurrogateSchemas(tools);
  // structuredClone 遇函数抛错 → 整工具跳过；repaired 保持 0
  assert.equal(result.repaired, 0);
  assert.equal(result.tools, tools);
});

test("installSchemaCompat 包数据属性 assemble，幂等且 dispose 还原", async () => {
  const prompt = {
    assemble: async () => ({
      tools: [{ name: "mcp__rea__x", parameters: schemaWith(SURROGATE_PATTERN) }],
    }),
  };
  const original = prompt.assemble;
  const dispose = installSchemaCompat(prompt, { prefix: "mcp__rea__" });
  assert.notEqual(prompt.assemble, original);
  const wrapped = prompt.assemble;

  // 幂等：再装一次不叠层
  const dispose2 = installSchemaCompat(prompt, { prefix: "mcp__rea__" });
  assert.equal(prompt.assemble, wrapped);

  const assembly = await prompt.assemble();
  assert.equal(assembly.tools[0].parameters.properties.text.pattern, undefined);

  dispose2();
  dispose();
  assert.equal(prompt.assemble, original);
});

test("installSchemaCompat 支持 accessor 形态，dispose 精确还原 descriptor", async () => {
  let fn = async () => ({ tools: [{ name: "x", parameters: schemaWith(SURROGATE_PATTERN) }] });
  const prompt = {};
  const descriptor = {
    configurable: true,
    enumerable: false,
    get() { return fn; },
    set(next) { fn = next; },
  };
  Object.defineProperty(prompt, "assemble", descriptor);

  const dispose = installSchemaCompat(prompt);
  assert.notEqual(prompt.assemble, fn, "读到的是包装函数");
  const assembly = await prompt.assemble();
  assert.equal(assembly.tools[0].parameters.properties.text.pattern, undefined);

  dispose();
  const after = Object.getOwnPropertyDescriptor(prompt, "assemble");
  assert.equal(after.get, descriptor.get, "getter 被还原");
  assert.equal(after.set, descriptor.set, "setter 被还原");
  assert.equal(prompt.assemble, fn);
});

test("installSchemaCompat 支持原型链继承的 assemble，dispose 删除自有属性", async () => {
  const proto = { assemble: async () => ({ tools: [] }) };
  const prompt = Object.create(proto);
  const dispose = installSchemaCompat(prompt);
  assert.ok(Object.prototype.hasOwnProperty.call(prompt, "assemble"));
  const assembly = await prompt.assemble();
  assert.deepEqual(assembly.tools, []);
  dispose();
  assert.equal(Object.prototype.hasOwnProperty.call(prompt, "assemble"), false);
  assert.equal(prompt.assemble, proto.assemble);
});

test("无 assemble / 非函数 assemble 时是 no-op", () => {
  const a = installSchemaCompat({});
  const b = installSchemaCompat({ assemble: 42 });
  assert.equal(typeof a, "function");
  assert.equal(typeof b, "function");
  a(); b();
});
