// SPDX-License-Identifier: Apache-2.0
// lib/schema-compat.js
// 模型侧工具 schema 清洗：剥离会让部分 provider 在发请求前整批报错的代理对 pattern。
//
// 病灶来源：REA 一侧的 JSON Schema 会用 pattern ^[^\uD800-\uDFFF]*$ 声明
// 「不接受 UTF-16 代理对」。这是合法的 JSON Schema，但某些 provider 的
// schema 校验器处理不了字面 \uD800 区间，会在请求发出前就把整批工具拒绝掉。
// 清洗只作用于「交给模型的快照」，执行侧仍用原始 schema 做校验，二者不混。
//
// 方法借鉴自富江 ws-helper 的 schema-compat（CC-BY-NC-SA-4.0），本实现独立重写，
// 未复制任何第三方代码文本。相对原版做了两点泛化：
//   1. 前缀可配（默认空 = 对所有工具生效），不再写死 mcp__fujiang_rea__；
//   2. pattern 可配，默认仍锁 REA 那一条，避免误伤用户自己写的约束。
//
// ★ dsh-purge 当前不携带这类 REA 工具，故默认不挂载本层。无病灶时如果接进
//   assemble 热路径，每次装配都多一次 structuredClone 遍历，纯亏。本模块以
//   「显式启用」形态落地：进入发布包、有完整测试、有干净的接入契约，
//   但由调用方在确实引入 REA 工具时再挂。

/** 默认要剥离的那条 pattern（原文字符串，不是正则对象）。 */
export const SURROGATE_PATTERN = String.raw`^[^\uD800-\uDFFF]*$`;

const SCHEMA_MAPS = [
  "properties", "patternProperties", "$defs", "definitions", "dependentSchemas", "dependencies",
];
const SCHEMA_ARRAYS = ["allOf", "anyOf", "oneOf", "prefixItems"];
const SCHEMA_CHILDREN = [
  "items", "additionalItems", "additionalProperties", "unevaluatedItems",
  "unevaluatedProperties", "contains", "propertyNames", "not", "if", "then", "else",
];

/**
 * 递归清洗工具参数 schema，只删命中的 pattern 字段，其余约束一律保留。
 * 无命中时返回原 tools 数组引用（零副作用），有命中时只深拷贝受影响工具的
 * parameters，其他工具保持原对象引用。
 *
 * @param {Array} tools 工具清单
 * @param {{prefix?: string, pattern?: string}} options
 * @returns {{tools: Array, repaired: number}}
 */
export function normalizeSurrogateSchemas(tools, options = {}) {
  if (!Array.isArray(tools)) return { tools, repaired: 0 };

  const prefix = typeof options.prefix === "string" ? options.prefix : "";
  const pattern = typeof options.pattern === "string" && options.pattern
    ? options.pattern
    : SURROGATE_PATTERN;

  let repaired = 0;

  function visit(node) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (node.pattern === pattern) {
      delete node.pattern;
      repaired += 1;
    }
    for (const key of SCHEMA_MAPS) {
      const map = node[key];
      if (map && typeof map === "object") {
        for (const value of Object.values(map)) visit(value);
      }
    }
    for (const key of SCHEMA_ARRAYS) {
      const list = node[key];
      if (Array.isArray(list)) for (const item of list) visit(item);
    }
    for (const key of SCHEMA_CHILDREN) visit(node[key]);
  }

  let changed = false;
  const adapted = tools.map((tool) => {
    if (!tool || typeof tool !== "object") return tool;
    if (prefix && !(typeof tool.name === "string" && tool.name.startsWith(prefix))) return tool;
    if (!Object.prototype.hasOwnProperty.call(tool, "parameters")) return tool;

    let clone;
    try {
      clone = structuredClone(tool.parameters);
    } catch {
      return tool; // 参数里有不可克隆值（函数等）→ 跳过，绝不为此弄坏工具清单
    }
    const before = repaired;
    visit(clone);
    if (repaired === before) return tool;
    changed = true;
    return { ...tool, parameters: clone };
  });

  return { tools: changed ? adapted : tools, repaired };
}

function wrap(fn, options) {
  if (typeof fn !== "function") return fn;
  if (fn._dshPurgeSchemaCompat) return fn;
  const wrapped = async function assembleWithSchemaCompat(...args) {
    const assembly = await fn.apply(this, args);
    if (!assembly || !Array.isArray(assembly.tools)) return assembly;
    const result = normalizeSurrogateSchemas(assembly.tools, options);
    return result.repaired ? { ...assembly, tools: result.tools } : assembly;
  };
  wrapped._dshPurgeSchemaCompat = true;
  return wrapped;
}

/**
 * 把清洗挂到 systemPrompt.assemble 的模型侧输出上。
 *
 * 只包函数、不改工具执行链；幂等（重复安装不叠层）；卸载时按原始 descriptor
 * 还原，且只在当前装配函数仍是本次安装的那一个时才还原——期间被别人换掉就不抢。
 *
 * 同时支持三种宿主装配形态：普通数据属性、原型链继承的属性、get/set accessor。
 *
 * @param {object} prompt 宿主 systemPrompt 对象
 * @param {{prefix?: string, pattern?: string}} options
 * @returns {() => void} disposer
 */
export function installSchemaCompat(prompt, options = {}) {
  if (!prompt || typeof prompt !== "object") return () => {};

  const descriptor = Object.getOwnPropertyDescriptor(prompt, "assemble");
  const read = () => {
    if (!descriptor) return prompt.assemble;
    if (typeof descriptor.get === "function") return descriptor.get.call(prompt);
    return descriptor.value;
  };
  const original = read();
  if (typeof original !== "function") return () => {};
  if (original._dshPurgeSchemaCompat) return () => {}; // 已装过，不叠层

  const wrapped = wrap(original, options);

  if (descriptor && (typeof descriptor.get === "function" || typeof descriptor.set === "function")) {
    let current = wrapped;
    const getter = function assembleCompatGetter() {
      return current;
    };
    const setter = function assembleCompatSetter(next) {
      // 安装期间宿主若换装配函数，继续包一层而不是裸放回去，避免清洗被静默绕过。
      current = wrap(next, options);
    };
    Object.defineProperty(prompt, "assemble", {
      configurable: true,
      enumerable: descriptor.enumerable !== false,
      get: getter,
      set: setter,
    });
    return function dispose() {
      const d = Object.getOwnPropertyDescriptor(prompt, "assemble");
      if (d && d.get === getter && d.set === setter) {
        Object.defineProperty(prompt, "assemble", descriptor);
      }
    };
  }

  prompt.assemble = wrapped;
  return function dispose() {
    if (prompt.assemble === wrapped) {
      if (descriptor) Object.defineProperty(prompt, "assemble", descriptor);
      else delete prompt.assemble;
    }
  };
}
