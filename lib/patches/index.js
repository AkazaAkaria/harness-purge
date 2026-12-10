// 补丁总装。数组拼接顺序即补丁应用顺序，与拆分前的 ALL_PATCHES 完全一致，
// 任何调整顺序的改动都会改变宿主行为，改动前请先看 docs/patch-order.md。
import { PATCHES } from "./prompt.js";
import { CODE_PATCHES } from "./code.js";
import { ENGINE_PATCHES } from "./engine.js";
import { NEW_TOOL_PATCHES } from "./new-tools.js";

export { PATCHES, CODE_PATCHES, ENGINE_PATCHES, NEW_TOOL_PATCHES };

export const ALL_PATCHES = [...PATCHES, ...CODE_PATCHES, ...ENGINE_PATCHES, ...NEW_TOOL_PATCHES];

/**
 * 清洗页 / 计数的展示分组。Apply 仍按 ALL_PATCHES 全打，这里只把升级链合成一行。
 * 与补丁注册表放在同一文件，避免 `index.mjs` 兼容入口再维护一份而漂移。
 * #85 / #86 仍在运行时 ALL_PATCHES 中，#90 是 OPENAI_NATIVE_SYSTEM_ROLE；
 * RESTORE_NATIVE_STEERING 属于未接线的兼容模块，不能当成"已取代"的依据。
 */
export const PATCH_DISPLAY_GROUPS = {
  disclaimer: [1, 2, 3],
  approval_sentence: [5, 11, 12],
  approval_policy: [8, 9, 10],
  desktop_update: [45, 46],
  desktop_close: [83, 84],
  followup: [85, 86],
  hang: [87, 88],
  hooks_deny: [30, 31],
  hooks_steer: [64, 65],
};
