// [dsh-purge] `.mjs` 兼容入口：唯一 patch registry 仍是 `./index.js`。
// 旧版这里另拼了 opt-in/stability 两组，造成与运行时 ALL_PATCHES 分叉；
// 两组 id 本来就包含在四组规范补丁里，重复拼接还会让 verify/status 计数漂移。
export {
  PATCHES,
  CODE_PATCHES,
  ENGINE_PATCHES,
  NEW_TOOL_PATCHES,
  ALL_PATCHES,
  PATCH_DISPLAY_GROUPS,
} from './index.js';
