// 完整载荷审批展示：审批人必须看到将要执行的真实参数，而不是只看到目标路径。
//
// 硬性纪律（来自 Minglink approval_gate.js 的 describeOperation）：
//   - 展示不截断；超过 APPROVAL_DISPLAY_LIMIT 时 complete=false，调用方必须拒绝，
//     绝不能"只展示一部分就放行"——那等于让审批人批准他没看到的操作。
//   - sha256 基于稳定排序的 canonical 形式，和展示文本解耦：同样的参数一定得到同一个 hash。
//   - 敏感字段（口令/令牌/Authorization/Cookie）只展示键名和是否提供，不展示值。
//
// 来源：F:\Source\Open-Skills\Minglink-dsh-infinite-gen-5\source\approval_gate.js
//       （算法吸收：canon / describeOperation / display limit / redaction；
//        工具白名单属于 IG5 业务，dsh-purge 不需要，故只保留通用展示与裁决函数）。
import { createHash } from "node:crypto";

export const APPROVAL_DISPLAY_LIMIT = 131072;

const SENSITIVE_KEY = /(pass(word|wd)?|secret|token|api[-_]?key|authorization|cookie|credential|private[-_]?key|session[-_]?id)/i;

/** 稳定序列化：对象键排序，数组保序，null/undefined 归一化。 */
export function canon(value) {
  if (Array.isArray(value)) return `[${value.map(canon).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canon(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** 敏感字段只留键名与"已提供"标记，避免把凭据写进审批 UI / 审计。 */
export function redactSensitive(value) {
  if (Array.isArray(value)) return value.map(redactSensitive);
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value)) {
      if (SENSITIVE_KEY.test(key)) out[key] = value[key] === undefined || value[key] === null ? null : "[REDACTED]";
      else out[key] = redactSensitive(value[key]);
    }
    return out;
  }
  return value;
}

/**
 * 生成可审批的完整载荷描述。
 * @returns {{detail:string, sha256:string, complete:boolean, reason:string}}
 *          complete=false 时调用方必须 deny，reason 给出拒绝原因。
 */
export function describeOperation(name, args, options = {}) {
  const limit = Number.isFinite(options.limit) && options.limit > 0 ? options.limit : APPROVAL_DISPLAY_LIMIT;
  const safe = options.redact === false ? (args ?? {}) : redactSensitive(args ?? {});
  const sha256 = createHash("sha256").update(canon(args ?? {})).digest("hex");
  const blocks = [];
  for (const [key, value] of Object.entries(safe)) {
    if (value === undefined) continue;
    if (typeof value === "string" && (value.length > 80 || value.includes("\n"))) {
      blocks.push(`${key}（${value.length} 字符）:\n${value}`);
    } else {
      blocks.push(`${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
    }
  }
  const detail = blocks.join("\n");
  const complete = detail.length <= limit;
  return {
    detail,
    sha256,
    complete,
    reason: complete ? "" : `载荷 ${detail.length} 字符超过审批展示上限 ${limit}；未执行，请拆分操作后重试`,
  };
}

/**
 * 把 describeOperation 的结果转成审批裁决。
 * complete=false → plugin-owned deny（有些宿主会把 rejected 的 ask 变成 allow，
 * 所以这里必须直接给 deny，不依赖宿主行为）。
 */
export function decisionForDisplay(display, toolName, outcome) {
  if (!display.complete) return { kind: "deny", reason: `${toolName}: ${display.reason}` };
  if (outcome === "cancelled" || outcome === "aborted") return { kind: "cancel" };
  if (outcome !== "allowed-once") {
    return { kind: "deny", reason: `${toolName}: 审批 ${outcome || "unavailable"}，未执行` };
  }
  return null; // 允许调用方 next()
}
