# lib/patches

宿主补丁定义。阶段 3.1 之前，95 条补丁全部内联在 `lib/core.js`（当时 9,326 行）；拆分后 `core.js` 约 5,000 行，补丁按职责分到本目录。

## 文件划分

| 文件 | 内容 | 条数 |
|---|---|---:|
| `shared.js` | 补丁共用的提示词常量（`STRONG_INTRO*`、`OFFICIAL_*`、`COMPLETE_PROMPT_WATERFALL_*`、`SHELL_NETWORK_*`）与 `clearShellNetworkBan` | — |
| `prompt.js` | 提示词层补丁（原 `PATCHES`），含 0.1.x / 0.2.0 兼容项 | 10 |
| `code.js` | 代码与配置默认值补丁（原 `CODE_PATCHES`，沙箱与审批默认值） | 3 |
| `engine.js` | 引擎级补丁（原 `ENGINE_PATCHES`：审批自动放行、沙箱、工具注册） | 8 |
| `new-tools.js` | 新工具与兼容性补丁（原 `NEW_TOOL_PATCHES`，数量最多） | 74 |
| `index.js` | 总装：`ALL_PATCHES = [...PATCHES, ...CODE_PATCHES, ...ENGINE_PATCHES, ...NEW_TOOL_PATCHES]` | 95 |

## 两条硬约束

**一、顺序即行为。** `ALL_PATCHES` 的拼接顺序就是补丁应用顺序，与拆分前逐条一致。顺序快照见 `docs/patch-order.md`，`test/patches-shape.test.mjs` 会钉住它。要调整顺序，先说明为什么不会改变宿主行为。

**二、补丁对象原样保留。** 阶段 3.1 只做搬移，不改写任何 `pattern` / `replace` / `markers`。验收方式是逐条比对补丁对象块的 sha256：拆分前后 95 条全部一致。

## 与 kingcharleslzy 版划分的差异

KC 把补丁拆成 8 个文件（`prompt`、`code`、`engine`、`new-tools`、`opt-in`、`stability`、`shared`、`index`）。本仓库没有对应 `opt-in` 与 `stability` 两个文件，原因是本地补丁对象没有 `optIn` / `stability` 字段（实测计数为 0），强行拆分只能靠人工指认成员，反而会把一个数组拆成两个、改变应用顺序。

## 新增补丁的写法

1. 按职责选文件：提示词文本 → `prompt.js`；配置默认值 → `code.js`；宿主引擎逻辑 → `engine.js`；其余 → `new-tools.js`。
2. 追加到该数组**末尾**，不要插在中间，除非明确需要调整相对顺序。
3. `id` 取当前最大值 + 1（当前最大 101，缺号 20/27/41/44/79/81 是基线就缺的，不要复用）。
4. 必须带 `name`、`layer`、`desc`、`file`、`rel` 与 `replacements`（或 `patterns` + `replace`）。
5. 改完跑 `npm test` 与 `npm run patch-order`，并把 `docs/patch-order.md` 的变更一起提交。
