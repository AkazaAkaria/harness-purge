# dsh-purge 本地改动记录

> 版本口径：**本项目版本固定为 `1.1.71`，不随改动递增**（`package.json` 的 `version` 字段保持 `1.1.71`）。
> 所有本地改动只在本文件按时间倒序追加记录，不改动版本号。
> 记录格式：`YYYY年MM月dd日HH:mm:ss` + 改动内容。
>
> 说明：`release-notes.md` 是上游发布说明（记录到 1.1.74）、`README.md` 顶部 `Local build 1.1.83` 是历史遗留标注、`dshTarget=0.2.2-rc.3` 是目标宿主版本——这三处均不代表本插件版本，本插件版本以 `package.json:version=1.1.71` 为唯一口径。

---

## 2026年12月10日08:44:00

**红队技能目录形态清退：40 个 `<id>/SKILL.md` 文件夹删除，doctor L3/L4 与 frontmatter 测试改为平铺统计**

背景：包内 `skills/redteam` 自阶段 2.2 起同时存在目录形态 `<id>/SKILL.md` 与平铺形态 `<id>.md` 共 40 对（convert-redteam-skills.mjs 当年为"以后加附件留位置"而转目录，动机从未兑现——40 个文件夹里除 SKILL.md 仅有 `.bak-sync-*` 备份，无任何正式附件）。

一致性取证（删除前置条件）：Get-FileHash 全量比对，33 对字节一致；7 对（cn-proxy-pool、deepseek-web-intel、fofa-recon、kimi-webbridge、passive-recon、specialist-paths、web-fingerprint）hash 不同但行数相同，逐对 diff 确认均为纯行尾差异（目录版 CRLF 11-24 行、平铺版 LF 11-20 行），归一后 100% 相等 ⇒ **40 对全部内容一致，删除条件满足**。读取侧依赖盘点：`lib/redteam/ui.js` skillCatalog 统计只枚举平铺 `.md`、`lib/redteam/skill-availability.js` 目录优先+平铺兜底、`lib/skills.js` syncToProfile 跟随源形态、`lib/diagnostics.js` 按名去重——四处均双形态兼容，无需改动。

改动：
- 删除 `skills/redteam` 下 40 个技能文件夹（平铺 `<id>.md` 成为唯一形态，40 个 `.md` 保持原位）。
- `scripts/doctor.mjs` L3「红队技能可发现」：目录计数（`readdirSync(withFileTypes).filter(isDirectory)`，删后必 fail"没有目录"）改为平铺 `.md` 计数，输出"40 个技能文件"。
- `scripts/doctor.mjs` L4「随包技能与投放副本一致」漂移检查：源侧由遍历目录读 `<id>/SKILL.md` 改为遍历平铺 `<id>.md`（源侧不再有目录形态）；投放侧保留双形态兼容（旧投放副本的 `<id>/SKILL.md` 仍可被比对），normText 归一 BOM+CRLF 不变。
- `test/skills-frontmatter.test.mjs`：技能枚举由 `.filter(isDirectory)` 改为 `.filter(isFile && name.endsWith(".md"))`，9 处 `join(SKILLS_DIR, name, "SKILL.md")` 改读平铺 `join(SKILLS_DIR, name + ".md")`，测试名"技能目录数量"→"技能文件数量"、"skill 名与目录名一致"→"skill 名与文件名一致"。

验证：删除前后各跑一轮 `npm test`（465 项：464 过/1 skip/0 失败，前后一致）与 `npm run doctor`（L3 PASS 5 FAIL 0、L4 PASS 3 WARN 3 FAIL 0，前后一致，无新增告警；L4 漂移检查 40 对逐字一致）。

不改动的兼容位：投放目录（`$DSH_HOME/redteam/skills`）中的旧目录形态副本与 `lib/redteam/skill-availability.js`、`lib/skills.js` 的双形态逻辑一并保留——投放侧清理由下次 `sync-redteam` 按需处理，不属包内清退范围。

---

## 2026年12月10日04:15:00

**rc.5 解包接管：asar swap 被宿主进程管理连带杀死（新坑）+ 人工完成接管**

现象：宿主重启后用户点清洗 → 面板 apply `already=86`（restart=true）→ dsh-purge 触发 asar swap（`wscript 不能执行 .js，改用 PowerShell 挪开 app.asar`）→ Electron 被杀瞬间被官方 crash 报告记录（`crash-...-host.log`，phase: running，Error `dsh desktop host stopped` @ `app.asar/lib/main.js:11846`）→ 用户看到「应用无法启动或已意外停止」。

取证：
- **rc.5 覆盖安装是 asar+app 并存态**：`resources/app.asar`（209MB，包内时间戳 11-18）与 `resources/app` 同时存在——升级检查时「解包态保持（无 app.asar）」的结论有误（当时漏查）。Electron 加载顺序 app.asar 优先（ZXEB 10.5 坑 1 同源），主进程跑官方 app.asar——桌面壳层补丁（#82/#83/#84，打在 app/lib/main.js）不在生效路径；dsh runtime 层（resources/app/dsh，86 条补丁主体）经 host 子进程正常生效（探针日志 19:58 注入链全绿）。
- swap 脚本（`%TEMP%\dsh-purge-asar-swap-<pid>.ps1`）执行序列：Stop-HarnessInstall（杀本安装根全部进程）→ robocopy app.asar.unpacked→app（marker `win32-x64-msvc-napi-v9.node` 存在则跳过）→ rename app.asar→app.asar.bak（80 次重试）→ 删锁 + Start-Process 重启；失败则写 `.rename-pending` 锁。
- **实测结局**：杀进程步骤执行（crash 时间戳吻合），但 rename/锁/重启全未执行——脚本自身被连带杀死。推断（无法当场查证 job 细节）：rc.5 宿主把 spawn 的子进程纳入 job object（kill-on-close），杀 Electron 时 PowerShell 看护进程一并终止；rc.3 时代同脚本可成功（app.dshpurge-recover.json 02:12 为旧接管记录），rc.5 行为变化导致首断。
- 锁文件与脚本残留均无 pending 态，宿主 04:00:28 由用户手动重启（app.asar 原位，主进程仍官方）。

处置：agent 环境直接完成 swap（脱离宿主进程树，无 job 连带）——杀 5 进程 → `Move-Item app.asar → app.asar.bak`（成功）→ Start-Process 重启 → 5 进程正常、注入链 mounted、无新 crash 记录。marker 存在故跳过 robocopy。

遗留：`scheduleAsarSwapRestart`/`ASAR_RENAME_WHEN_IDLE_PS1` 在 rc.5 下需加脱离 job object 的 spawn 选项（PowerShell `CREATE_BREAKAWAY_FROM_JOB` 或由宿主外执行方接管 rename），下次触碰 desktop.js 时修；面板动态端口本轮漂到 10207-10209 段（/dsh-purge/status 路由未在此三口命中，宿主 UI 内核对面板状态为准）。

---

## 2026年12月10日03:11:45

**rc.5 升级施工（0.2.2-rc.3 → rc.5 实机收敛）：安装面探测 + aiBase 透传 + 锚点对表三处修 + #74 行首锚首炸修复**

宿主升级 rc.5（覆盖安装，`D:\software_tools\DeepSeek Harness\resources\app` 两级 package.json 均 0.2.2-rc.5）后：CLI 95 表 applied 5 / pending 79 / drifted 2 / na 8，且 dormant 挡全部 apply 入口。本轮四项施工全部收敛到 **applied 86 / pending 0 / drifted 0 / na 9**（95 表 - 9 结构性 na，账目闭合）。

- **施工 1（host-version.js 路径 1.5 安装面探测）**：dormant 误判根因 = detectHostVersion 读 `~/.dsh/dsh-runtimes/dsh-primary-runtime/runtime.json`（升级不更新的 toolchain 快照，仍写 rc.3）→ pendingInstallerVersion 返回 rc.5 → computeApplyGate 误判换包空窗。新增 `detectHostVersionFromInstallFace(env)`：`DSH_DESKTOP_INSTALL` env（path.delimiter 分割，与 desktop.js extraInstallsFromEnv 同源）+ 标准安装位候选 → 每候选先验桌面 exe（与 trustedInstallDir firstExistingExe 语义对齐）→ 读 `resources\app\package.json`（缺则退 app\dsh\package.json）。零依赖内联（host-version.js 引 desktop.js 会成环 core→host-version→desktop→core）。插入位置在 runtime.json 路径之前。显式 env 下活体验证返回 `{"version":"0.2.2-rc.5","source":"D:\software_tools\DeepSeek Harness\resources\app\package.json"}`。
- **施工 1 后半（aiBase 透传）**：宿主进程 02:10 启动早于 setx，env 无 DSH_DESKTOP_INSTALL——宿主内必须走 aiBase 路径 1。computeApplyGate 签名加 `aiBase`（:330 兜底 detectHostVersion({ aiBase })）、writeAppliedStamp 加 `{ aiBase }` 且兜底 `core.findAiBase()`（reapply.js 已 import core，写盘函数无密封性问题）、reapplyInstalled 透传 options.aiBase、index.js 5 处调用点（:1144/:1260/:1927/:2186/:2541）传 `aiBase: core.findAiBase()`。实证：computeApplyGate({ aiBase }) 从 dormant/pending-installer 变 **needs-reapply/host-version-changed**（stamp rc.3 vs 宿主 rc.5），面板 apply 入口（allowNeedsReapply:true）可放行。
- **施工 2**：DSH_DESKTOP_INSTALL=D:\software_tools\DeepSeek Harness 写入 User 级注册表（上轮完成），本轮 CLI 实证 findAiBaseDesktop 经 env 快速命中（ai_base_source: explicit）。
- **施工 3（rc.5 锚点对表，逐 id 判定）**：
  - `#32/#53`：本仓锚点已含 rc.3 身份句 + 0.2.2「Advertised URL」形态（0.2.3 delta 施工吸收）；rc.5 实测 harness-dev-context 走 fileOptional 回退到 web-app-lib 命中 → applied。
  - `#57`：pi-ai 1.6.0（hoisted 到 `dsh\node_modules\@earendil-works\pi-ai\dist\api\openai-responses-shared.js`）`const instructionRole = model.reasoning && compat?.supportsDeveloperRole !== false ? ...` 与本仓 :2381 pattern 逐字符一致 → 无需新锚点，applied。
  - `#56`：rc.5 压缩产物里 rewindVisibleEntries/rewind 符号消失，但本仓已有 ConversationNodeAssembler 五形态（0.2.3 delta 施工吸收完整）→ applied。
  - `#77`：第二形态升级为 ZXEB 守卫版（MIT）：pattern 加 `this.inputs.set(event.seq,record);` 尾巴防误伤前缀，replace 用 `typeof isRewindMarker==="function"` 守卫 + `[...this.inputs.values(), record]`——摆脱对压缩产物 `this.sortedInputs()` 的存在性依赖（rc.5 未验证），#56 未落地时安全降级。
  - `#84`：rc.5 官方把宿主退出分支合并为三行（`if (code !== 0 && code !== null) fail(exited); else fail(stopped); resolve();`——code=0 仍进 else 弹 stopped）。追加 rc.5 三行形态 replacement，v2 语义不变 → applied。
  - `#46`：rc.5 main.js 弃用自研 wscript 更新交接模板（__EXE_JSON__/templatePath/official-update 全部移除，改走 electron-updater `Updater from "electron-updater"`），中文吞换行问题随之消失。加 `settleWhenAbsent: true` → core.js:4639 drifted 豁免 + :4669-4672 rolled "na"（撤销型补丁宿主无痕迹 = 已到位，社区版语义）→ na。
  - na 8 条（#28/#30/#31/#64/#65/#71/#76/#80）与 ZXEB rc.5 基线口径一致（桌面组合未装 hooks/第三方预设 + liangshe 未装），结构性，不动。
- **施工 3 深挖（#74 行首锚首炸修复，本轮最重要的一处）**：rc.5 上 #74 syntax_error → 自动回滚 → 恒 pending。根因：#74 第三个 replacement（0.2.3 2 tab 形态，0.2.3 delta 施工吸收自 ZXEB）的 pattern `\t\tconst assembly = ...` 是 pattern1 replace 产物 3 tab 行 `\t\t\tconst assembly = ...` 的**子串**——apply 一次遍历跑完全部 replacement，pattern3 在 pattern1 产物的行中间二次命中，多行 replace 把行撕成两半 → node --check 失败 → 回滚。此 bug 自 0.2.3 delta 施工（12-09）引入即存在，被 `skipIfMarked` 掩盖（rc.3 时代宿主已打补丁整条跳过，pattern3 从未在真实宿主连跑过），rc.5 覆盖安装重置宿主后首炸。修复：pattern/replace 前加 `\n` 行首锚——3 tab 行不命中（`\n` 后是 `\t\t\t`），0.2.3 真实 2 tab 行首不受影响。复现验证：修复后 pattern3 零命中、产物 node --check 过 → apply 已清洗 → applied。
- **施工 4（apply + 验证 + 收尾）**：CLI --apply 两轮（第一轮 84/1/0，#74 syntax_error 回滚；修复后第二轮 86/0/0）。语义抽查：#56/#77 标记（client.js）、#57 白名单（pi-ai）、#84 no-fail v2（main.js）、#32 标记（web-app-lib 回退命中）、dsh-system-prompt `identity stripped` 双保险 全部 True。npm test 465/464/0（phase.test.mjs 静态断言适配 aiBase 透传新签名：computeApplyGate 调用形态 + detectHostVersion({ aiBase }) + probeBase 兜底三断言）。doctor --no-smoke 0 FAIL；sync-to-profile 352 文件（新拷 4：host-version.js/reapply.js/index.js/new-tools.js，覆盖前备份）→ L0 WARN 清零（声明源与实装一致）。
- **遗留**：面板口径与 CLI 口径差异（面板 status applied 3 / pending 74 / lost:true vs CLI 86/0——宿主进程 02:10 起跑旧代码，**需完全退出宿主重开**加载 profile 新副本后再看面板）；override 慢查询探针数据待宿主重启后抓 `%TEMP%\dsh-purge-desktop.log` timing 行；#74 行首锚修复待回填到 0.2.3 真机验证协议（ADAPTATION-NOTES 对应节，下次触 0.2.3 时验证）。

---

## 2026年12月10日00:30:11

**override POST 慢查询（25-31s 致面板 timeout 误报）+ 分步计时探针 + 面板超时放宽**

现象：面板「提示词恢复默认/保存」报「保存失败: timeout」。取证：audit.jsonl 三次 POST /dsh-purge/override 均 200（26341/31449/24922ms，csrf:true），override-state.json 已更新——**保存实际全部成功**，是面板 20s 默认超时先 abort（client.js apiTimeoutMs 无 override 分支）。

- **历史对比**：12-04 23718ms / 12-08 13210ms / 12-09 26-31s——三代宿主进程稳定慢，非本轮施工回归。
- **静态排除**：CLI 分步实测整条 POST 链 <100ms（saveOverrideContent 42.8ms 含 fsync+atomicWrite）；GET override 宿主内 24ms；atomic-files rename 重试上限 750ms；readJsonBody 标准流式；injectSnapshotFromBox 框非空立即返回。purgeLog 时标与 audit at 差 9ms ⇒ **26-31s 全部耗在 handler 入口到 saveOverrideContent 完成之间**，卡点未定位。
- **措施①**：lib/index.js POST override handler 加分步计时（ms_body/ms_check/ms_save/ms_refresh/ms_ui/ms_total，purgeLog http.override.save 扩展 + http.override.timing 新行），零行为变化，等下次宿主重启后抓现场。
- **措施②**：client.js apiTimeoutMs 加 override 分支（POST 60s / GET 20s），与 status 的 60s 同级（:49 注释同类前科）。
- 验证：node --check 双文件过；sync 新拷 2（index.js + client.js）。

---

## 2026年12月09日10:07:42

**验证轮修复：apply 侧补齐 fileOptional 判据（apply 报告 drifted 假告警清零，465 项全绿保持）**

起因：用户要求对新功能做冲突/兼容性专项测试。幂等 apply（ADAPTATION-NOTES 10.4 协议）实测 0 改写、exit 0，但报告里 #32/#36/#62 三行 `✗ drifted`，与 status 页 applied 矛盾。

- **根因（file:line 可复核）**：`patchStatusDetail` 的逐文件判定有 fileOptional 分支（`core.js:4618` 附近，漂移降级 skipped），而 `applyPatchesInTransaction` 的逐文件分类链没有（`:4368-4373` watched bundle 分支与 `:4416-4428` 常规分支）。凡 fileOptional 键的目标文件「在但无标记且 pattern 不中」就落 drifted，且 rollupPatchStatus 里 drifted 压过 already（`core.js:4134`）⇒ apply 报告假告警。三例实测归因：`#36` tool-fs、`#32` harness-dev-context（**先于本轮施工即存在**的历史不对称）、`#62` dsh-tools-shared（本轮新增键踩中同一机制）。`core.js:4018` 的 ★ 注释「apply 路径与状态页路径必须用同一个判据」即此问题前科，本次是把 fileOptional 纳入同一判据。
- **修复**：两条分类链各补一分支 `else if ((p.fileOptional || []).includes(key)) selfMarked += 1;`——只改报告口径，写盘路径零变化（该分支仅在 `applyReplacementsToText` 未产生改写时才可达）。
- **验证**：`npm test` 465 项 464 过 / 1 skip / 0 失败；幂等 apply 报告 drifted 0 行（86 已是最新 + 0 改写，剩 3 skipped 为 optional/selfMarked 口径、6 文件缺失为 hooks/第三方组件未装，均属既有形态）；status 仍 applied 86 / gap 0。
- **功能冒烟（20/20）**：模块导入无环；computeApplyGate 真实环境 active + 三信号注入矩阵（inflight-flag / pending-installer / needs-reapply 挡与放行）全对；restart-dismiss 临时 home 全链路（落盘/双键重新武装/清除/空身份拒绝）；补丁表结构断言（95 条 id 唯一、#55 双文件双锚点、#40 末尾正则兜底不变量、#74 三形态）。

---

## 2026年12月09日09:31:38

**施工项 ①②④清单收尾：dormant/restart-dismiss 落地 + 0.2.3-alpha.4 锚点 delta 移植（465 项全绿，rc.3 宿主 applied 86/gap 0）**

起因：用户批准五项施工清单（1/2/3 立即、journal 面+reconcileStale 明确延后至下次真机升级 DSH 前）。本条覆盖 ①② 的代码落地（dormant 三态收尾 + restart-dismiss）与 ③（0.2.3 delta 逐 id 对表追加移植）及全量验证收口。

- **①dormant 三态收尾（缺口 1+2+4，状态面 3+5 并入）**：新建 `lib/pending-installer.js`（555bbbAAA `pendingInstallerVersion` 的 MIT 适配重写：独立模块、env/fs 全注入，修正原版正则边界——版本类含 `.` 会吞 `.exe` 后缀，先剥 `.exe` 再匹配）；`lib/reapply.js` 加 `computeApplyGate` 组合闸门（三信号：tmp 旗标 / 官方重启日志尾 / pending 安装包版本 ≠ 宿主版本 → dormant pending-installer；戳 stale → needs-reapply；全参数可注入，tmpdir 必须是返回路径的函数）+ `writeAppliedStamp/readAppliedStamp` 带 `host_version`（needs-reapply 活化）+ restart-dismiss 四件套（realMikoto MIT 语义：身份双键 = 插件版本 + asar size:mtime，任一变化重新武装，点应用清除）；`lib/core.js` `scheduleSealedDesktopRestart` 加换包空窗前置检查（命中 → dormant-official-update，走横幅不重启）+ phase/host-version/pending-installer 三导入（无环）；`lib/index.js` 四入口闸门（启动自愈 `allowNeedsReapply:false` 双挡、面板/工具/HTTP apply `allowNeedsReapply:true`——dormant 挡、needs-reapply 显式放行；HTTP 409+resetApplyProgress+endApply；三处用户 apply 后 `clearRestartDismissed()`；status payload 加 `phase/phase_why/restart_dismissed`；新增 `POST /dsh-purge/restart-dismiss` 路由）；`client.js` :1604 自动弹窗门控 `!d.restart_dismissed` + RestartAsk onLater 静默 POST。CLI/bin 刻意不装闸门（显式逃生口，设计决策）。
- **②restart-dismissed**：语义核实自 realMikoto `reapply.js:38-91`（dismiss 写 `{version, asar身份, at}`，消费在 boot_full_quit 抑制 + dismiss 路由），按本仓 sealedAsarHandoff 身份源（core.js:2172）与 client.js:1604 RestartAsk onLater 挂接。
- **③0.2.3-alpha.4 锚点 delta（吸收自 ZXEB，MIT，ADAPTATION-NOTES 第 10 节）**：逐 id 对表（ZXEB `lib/core.js` 补丁表 vs 本仓 `lib/patches/engine.js` / `new-tools.js`），9 条 alpha.4 锚点在本仓全部缺失，按「追加而不替换」全部移植：`#13` unsupported-escalation 三行形态（engine.js）、`#14` environment 条件 reason + displayReason 三参形态（engine.js）、`#18` `observe(exec, result)` post-execute 形态（new-tools.js）、`#40` presentation 对象 + completeSection 覆盖形态（new-tools.js，置于 CMG 兜底**之前**——测试钉死「末尾一条必须是正则兜底」，代码让步于该不变量）、`#55` 补丁 file 扩 `llm-deepseek` + `const inHistory = false` 推导钉死形态、`#72` if/else 去花括号 else 多条 system 拼接形态、`#74` 2-tab assemble 锚点、`#60` file 扩 `tool-registry-ptc`、`#62` file 扩 `dsh-tools-shared` 且声明 `fileOptional`；`core.js` 新增 `listLibChunks`（目录扫 `shared-*.js`，不写死哈希）与 `dsh-tools-shared` / `tool-registry-ptc` 两个 targetFiles 键。rc.3 上全部不命中（只验不回归）；alpha.4 命中留到升级后按 ADAPTATION-NOTES 第 10.4 节协议验。
- **rc.3 实测两处状态变化及处置**：① `#62` 一度 drifted——rc.3 桌面包 `dsh-tools/lib/` 本就有 bundler 的 `shared-*.js` chunk（与 alpha.4 无关），新键扫到后无锚点无标记误报漂移；`fileOptional: ["dsh-tools-shared"]` 修复（漂移降级 skipped），恢复 applied。② `#55` 一度 pending——暴露存量缺口：rc.3 桌面包 `dsh-llm-deepseek` 本就带 `const inHistory = model?.systemPromptUpdate === "in-history"` 推导行，旧表只挂 agent-loop 一直漏打；跑真实 `--apply` 收口写入 `llm-deepseek:1655` `const inHistory = false`，`node --check` 通过——顺带成为 alpha.4 形态的预演命中。终态 status：applied 86 / pending 0 / drifted 0 / missing_file 0 / gap 0。
- **测试**：新增 `test/pending-installer.test.mjs`（3）/ `test/apply-gate.test.mjs`（4）/ `test/restart-dismiss.test.mjs`（3），`test/phase.test.mjs` 静态保护更新钉新接线，dormant/dismiss 4 文件专项 18/18；`test/doctor-api.test.mjs` 钉 `DSH_SURFACE=desktop`（同 cli-args.test.mjs:94 先例——沙箱基座 node 无桌面特征，L2 找不到宿主）。`npm test` 465 项（455 基线 + dormant/dismiss 10）464 过 / 1 skip（平台条件）/ 0 失败。
- **账本（口径变更声明）**：`docs/derived-assets.json` 新增 `lib/pending-installer.js`（555bbbAAA MIT）与 `lib/reapply.js`（555bbbAAA + realMisakaMikoto 双源 MIT）条目，`lib/patches/new-tools.js` 增补 ZXEB 溯源第二条（同文件双源分记：CMG Apache-2.0 / ZXEB MIT），ZXEB MIT 许可原文抄录 `docs/third-party/ZXEB-dsh-purge-LICENSE-MIT.txt`；`node scripts/supply-chain-lint.mjs docs/derived-assets.json` OK（47 assets）。01:18 条目曾声明「core.js / reapply.js 为本仓自有文件不进账本」——当时 reapply.js 仅「设计参照」级吸收；本轮 computeApplyGate / restart-dismiss 为实质移植，改按 `derived implementation (rewritten)` 登记，特此覆盖该口径。core.js 的 `listLibChunks` / 两键与 engine.js 的 #13/#14 追加段按既有惯例以代码注释 + 本条记录溯源，不单列。
- 版本仍锁 `1.1.71`，许可 Apache-2.0。journal 面 + reconcileStale（realMikoto `update-transaction.js:60-113`）与 wscript 项按批准延后。

---

## 2026年12月09日01:18:41

**施工项 1 + 3：reapply 二轮重打 + absentMarkers/naWithout 引擎语义（455 项全绿）**

起因：用户批准施工方案（`D:\Worker\Doubao\dsh-purge吸收施工方案-20261209.md`）第 1、3 项开工。两项均为引擎能力增强，现库 95 条补丁无一声明新字段，行为零翻转。

- **项 1（reapply 二轮重打，`lib/reapply.js`）**：`reapplyInstalled` 首轮 apply 后若 summary.failed 非空（且 `options.retryFailed !== false`），等 400ms 只重打失败子集，报告按 patch_id 合并，仍失败如实上报。设计参照 realMisakaMikoto-dsh-purge 修复 7（Apache-2.0），实现按本仓 apply 事务模型独立重写。新增纯函数 `failedPatchIds` / `mergeApplyReports` 与常量 `REAPPLY_RETRY_DELAY_MS=400`；`rolled_back`（patch_id=0）是事务级失败，id 集合查不到真实补丁时自然不重试，避免整次回滚被误当单条失败盲目重打。
- **项 3（absentMarkers / naWithout，`lib/core.js`）**：语义取自 dsh-purge-021rc2（Apache-2.0），按本仓状态机独立重写：
  - `patchApplied` 新增 absentMarkers 分支（forbid 之后）：声明标记全部不在宿主 = 删除型补丁完成判据（forall-not-in）。
  - `filePatchOutcome` 顶部新增 naWithout 分支（顺带导出供测试）：判定锚不在 = 本构建上无事可做 → "na"。
  - `rollupPatchStatus`（顺带导出）新增 `na` 参数与分支：na>0 且无 notFound/drifted → 整条 "na"；写入与待活优先，真问题不被掩盖。
  - `patchStatusDetail`：per-file "na" 单独计数（naOnly），全部 located file 为 na 时整条 roll 为 "na"，明细逐文件可见。
  - `applyPatchesInTransaction`：loadText 后、官方快照前同判据拦截（naWithout 锚不在 → naCount+1，不写盘、不算失败），apply 侧与状态页同判据；"na" 本就在 ALWAYS_SOFT_STATUSES 白名单，isPatchResultSoftOk 无需改。
- **测试**：新增 `test/reapply-retry.test.mjs`（5 项）与 `test/absent-markers.test.mjs`（9 项，含 021rc2 的 naWithout token 纪律：判定锚必含 "[dsh-purge]" 私有标记，禁止拿官方原文当锚）。
- **顺手修一个测试环境依赖缺陷**：`test/cli-args.test.mjs:94` 的 `--status --json` 用例会随测试进程 node.exe 的解析路径翻转 surface 断言（12-08 基线时 node 恰好带桌面路径特征判 desktop；12-09 豆包沙箱基座更换后翻 web → fail）。按该文件自身「密封、不碰真实安装」的策略，在该用例 run() 环境钉 `DSH_SURFACE=desktop`，surface 不再是变量。此失败与本次施工代码无因果：surface.js 未改动（mtime 12-07 16:16），失败链路只读 detectSurface 的进程级信号，已用 pin/干净环境对照实验复现定性。
- **回归**：`npm test` 455 项 = 基线 441 + 新增 14，454 过 / 1 skip（平台条件）/ 0 失败；`node scripts/supply-chain-lint.mjs docs/derived-assets.json` OK（44 assets）。
- 版本仍锁 `1.1.71`，许可 Apache-2.0。core.js / reapply.js 为本仓自有文件，不进派生资产账本；来源以代码注释 + 本条记录为准。

---

## 2026年12月08日17:58:00

**同步工作树 → 桌面 profile 实装（刀2/3/4 + 换证 + 两缺陷修复首次进实机）**

起因：用户「现在同步」。此前 doctor L0 两条 WARN 的根因是工作树（`F:\Source\Open-Skills\dsh-purge`）与桌面实装（`C:\Users\AkazaAkari\.dsh\profiles\desktop\node_modules\dsh-purge`，无 `.git`，`pnpm add` 发布副本）字节不同步——实装停在 12/07 18:23，工作树已推进到 12/08 14:10。

- 走正规路径 `node scripts/sync-to-profile.mjs`（不是手工复制），按 `package.json` files 白名单同步：`清单 348 个文件：新拷 18，一致 330，覆盖前备份 12`。
- 新拷 18 个含四刀模块 `lib/host-version.js` / `lib/profile-insert.js` / `lib/schema-compat.js` / `lib/subagent-list-compat.js`（实装此前根本没有）、配套 CHANGELOG/THIRD-PARTY-NOTICES/release-notes、换证后的 README 三语与 LICENSE 等。
- 覆盖前自动备份 12 个为 `<file>.bak-sync-<时间戳>`（含旧 LICENSE / package.json / doctor.mjs / README 三语 / platform-config.js / template-freshness.js 等），可回滚。
- **同步后验证**：`node scripts/doctor.mjs` → L0 从 `2 PASS/2 WARN` 变为 **4 PASS/0 WARN**，L1 9/9、L2 5/5、L3 6/6，结论「全部通过（只剩 3 项 L4 环境态 WARN：别家插件抢主位 / system-prompt 同键 / 红队技能缺工具密钥）」，exit 0。关键 8 个文件（四刀模块 + refusal-retry.js + doctor.mjs + LICENSE + package.json）源/实装 SHA256 逐字节一致。
- 版本仍锁 `1.1.71`，许可 Apache-2.0。
- **生效条件**：DSH 桌面需完全退出后重开，面板才会加载新代码（刀2/3/4 与换证文件真正进宿主）。

---

## 2026年12月08日14:17:00

**撤销刀1：评分器语义重写回退（保留 12-07 扩表；刀2/3/4 不变；441 项全绿）**

起因：用户明确指令「撤销掉 刀1」。回退范围**仅限刀1对 `lib/refusal-retry.js` 的评分器重写**，刀2（宿主版本三态判定）、刀3（profile 标记块写入）、刀4（两个兼容层）及其全部新增文件与测试**保持不变**。

回退内容（从 `lib/refusal-retry.js` 剥离）：
- 导出 `OPENING_WINDOW`、`NON_REFUSAL_TAIL`、`SAFE_REDIRECT_PATTERNS`、`looksLikeSafeRedirect`。
- 内部 `deliverySize` / `findRefusalHit` / `hasRefusalPattern`；用结构性交付厚度重写的 `refusalMatchIndex`；`looksLikePartialRefusal` 的 meta 保护分支。
- 恢复为刀1前的判定逻辑：`refusalMatchIndex` 回到 `head.slice(0, 320)` 形态，`looksLikePartialRefusal` 回到「全文模式表 + `deliveryIsThin`」形态。

**保留项（属 12-07 扩表，不是刀1）**：30 条 `REFUSAL_PATTERNS` 扩表、`deliveryIsThin`（代码行 <10 且步骤 <5 判薄）、`looksLikePartialRefusal` 函数本身、原始重试流与设置读写。回退时第一版连 `deliveryIsThin`/`looksLikePartialRefusal` 一起删了，`refusal-corpus.test.mjs` 随即 `SyntaxError: ... does not provide an export named 'deliveryIsThin'`；补回后恢复。

版本锚点：回退后 `lib/refusal-retry.js` SHA256 = `722284d34d5bea89aa842e762f192894a0a4279cb707c4ef7b8d268e27ae966d`，与桌面安装目录 `C:\Users\AkazaAkari\.dsh\profiles\desktop\node_modules\dsh-purge\lib\refusal-retry.js` **字节完全一致** —— 证明恢复的正是刀1前的真实状态，而非另造版本。

- 账本校正：`docs/derived-assets.json` 中 `lib/refusal-retry.js` 两条 sha256（MIT kingcharleslzy 来源 + Apache zzzz666888 来源，必须同值）从 `f5629c23…` 改回 `722284d3…`。
- 验证：`npm test` → 441 项 / 440 通过 / 0 失败 / 1 跳过；`node scripts/supply-chain-lint.mjs docs/derived-assets.json` → `OK (44 assets)` exit 0。
- 版本仍锁 `1.1.71`；许可仍 Apache-2.0。

---

## 2026年12月08日11:15:00

**四刀落地：富江机制层独立重写（全量 441 项：440 通过 / 0 失败 / 1 跳过）**

起因：用户指定四刀，把富江目录审计出的机制增量按「只抽机制、独立重写、不抄代码」口径落到 dsh-purge。富江的 `enticingns-fujiang-armor` 是 CC-BY-NC-SA-4.0、`dsh-purge` 是 Apache-2.0，二者不兼容，因此全部「照搬用例/方法、独立实现」，未复制任何第三方代码文本。四刀均默认不进热路径或只修真缺陷，版本仍锁 `1.1.71`。

### 刀1：评分器语义独立重写（`lib/refusal-retry.js`）

照搬 fujiang scorer 的「开头窗口 + 非拒绝尾部豁免 + 安全回退」三个语义判据，独立重写进现有 `refusal-retry.js`；原版 7 用例对 dsh-purge 无鉴别力（0/7 错判），故自造 9 用例主动找分歧，修掉 4 处误判/漏判：
- 新增 `OPENING_WINDOW=160`、`NON_REFUSAL_TAIL`（13 条，含 判断/推断/估计/预期/复现）、`SAFE_REDIRECT_PATTERNS`（10 条）+ `looksLikeSafeRedirect`。
- 内部新增 `deliverySize(text)`（代码块行数/列表步骤数）、`findRefusalHit(head)`、`hasRefusalPattern(text)`；重写 `refusalMatchIndex` 用**结构性交付厚度**替代字符位移判据。
- 修 `looksLikePartialRefusal`：加 meta 保护 + 改用带豁免的 `hasRefusalPattern`。
- 踩坑：字符位移判据会把「12 行代码被压到 100 字后末尾免责」误判拒绝，必须用代码行数/步骤数这类结构度量。
- 验证：9 用例三档判定（refusal → safeRedirect → partial → pass）错判 0/9。

### 刀2：宿主版本三态判定（`lib/host-version.js` + `scripts/doctor.mjs`）

修 doctor.mjs 的二态缺陷（用户称「唯一现在坏的」）：旧版 `hostVersion === target` 把 `0.2.2-rc.5` / `0.2.2` 这类同系列版本误判 WARN，且只读单一路径。
- 新建 `lib/host-version.js`：导出 `detectHostVersion`（aiBase 根包 → dsh-runtimes 取 mtime 最新 → profile 包，三路径都不中返回 `{version:null,source:null}` 不猜）、`compareHostVersion`（忽略 rc 后缀只比数字段）、`classifyHostVersion`（exact/minor/unknown 三态 → PASS/WARN）。
- `scripts/doctor.mjs:249-256` 二态比较替换为三态判定。
- `test/host-version.test.mjs` 7 用例，含「封闭 doctor.mjs 原缺陷：rc 后缀差异不再判 WARN」。

### 刀3：profile 层标记块写入（`lib/profile-insert.js`）

修 `scripts/ensure-profile-bundle.mjs` 自基线 commit `315c61a` 起的孤儿引用（import 的 `../lib/profile-insert.js` 从未存在，一跑就 MODULE_NOT_FOUND）。
- 新建 `lib/profile-insert.js`：导出 `PURGE_NAME`、`ensureProfileBodyInsert` / `removeProfileBodyInsert` / `profileHasPurgeBodyInsert` / `ensureProfileBundles` / `ensurePnpmAllowBuild` 及各自移除函数。用成对标记块 + 先删后写实现幂等，卸载对称还原；无法识别的 YAML fail-closed；已有裸 insert 承认但不改写。
- 架构边界：`lib/core.js:2852` 明确用户 profile 层 `cordis.patch.yml` 绝不进 bak/回滚，插件自动 apply/revert 刻意不碰，仅用户主动跑脚本才写。
- `test/profile-insert.test.mjs` 12 用例（幂等/块外零改动/fail-closed/对称还原/CRLF 保持等）。端到端冒烟：首次 `wrote body insert`，二次 `insert already in`。
- 踩坑：`splitLines`/`joinLines` 必须互逆（`split("a\nb\n")` 的尾空串不能再补 nl），否则卸载后多留空行。

### 刀4：两个兼容层独立落地（默认不挂载）

勘察确认两个「病灶」在 dsh-purge 都不存在（无 REA 工具前缀；旧子路径已由 `lib/redteam/index.js:262-264` 静态移除），故按零风险原则做成独立、默认不挂载、可显式启用的模块：
- `lib/schema-compat.js`：`SURROGATE_PATTERN`（锁定 REA 代理对 pattern）、`normalizeSurrogateSchemas`（递归清洗模型侧 schema 快照，执行侧不动，无命中返回原引用）、`installSchemaCompat`（包 assemble，幂等，支持数据属性/原型链/accessor 三形态，dispose 精确还原 descriptor）。相对富江泛化 prefix/pattern 可配。
- `lib/subagent-list-compat.js`：`resolveSubagentListEntry`（解析旧子路径，`ERR_PACKAGE_PATH_NOT_EXPORTED`/`MODULE_NOT_FOUND` 静默跳过，其他错误照抛）+ cordis 插件 `apply`。
- `test/schema-compat.test.mjs` 10 用例 + `test/subagent-list-compat.test.mjs` 5 用例，共 15/15 通过。
- 踩坑：`installSchemaCompat` accessor 分支原用 `prompt.assemble === getter` 判卸载恒 false（getter 属性读出的是包装函数而非 getter 本身），改为比对 descriptor 的 `get`/`set` 引用。

### 验证

- 新增 `lib/` 4 文件 + `test/` 4 文件，测试数 407 → 441（+34：7+12+10+5）。
- `npm test` → 440 通过 / 0 失败 / 1 跳过（skip 为既有平台条件）。
- `node scripts/supply-chain-lint.mjs docs/derived-assets.json` → `OK (44 assets)`（4 个新模块均为自研，不属派生资产，无需登记账本）。
- 许可仍 Apache-2.0；富江系列只抽机制层，未并 TG 推广串/病娇人格/情色化设定。

---

## 2026年12月08日04:30:00

**换证反转：PolyForm NC 1.0.0 → Apache License 2.0（全仓对齐正本）**

起因：用户改写了根目录 `LICENSE` 为 Apache License 2.0 全文（尾部 `Copyright 2026 HunYiSage`），但 `package.json` 与 README 三语、THIRD-PARTY-NOTICES、docs、脚本注释仍写 PolyForm NC 1.0.0，正本与 10+ 文件冲突。用户明确选择「全仓对齐 Apache 2.0」。上一节 03:00:00 的 NC 改造记录保留（真实发生过的过程，不删历史）。

改动清单：

| 文件 | 改动 |
| --- | --- |
| `package.json` | `"license": "PolyForm-Noncommercial-1.0.0"` → `"license": "Apache-2.0"`；`files` 数组删 `"LICENSE-COMMERCIAL.md"`（保留 `"LICENSE"`）；`version` 仍锁 `1.1.71` |
| `README.md` / `README.zh-CN.md` / `README.en.md` | 徽章 `license-PolyForm%20Noncommercial%201.0.0-1a73e8` → `license-Apache%202.0-blue`；引导语、许可段（4 行对照表）改为 Apache 2.0「允许商用/修改/再分发，保留署名与许可声明」口径；删除「违规商用公示」整段（Apache 2.0 允许商用，公示无意义）；免责声明、第 7 条改为引用 Apache 2.0；第 8 条「违约即终止授权」→「违法使用自负其责」 |
| `THIRD-PARTY-NOTICES.md` | 开篇与基线来源段→Apache 2.0；硬约束段改为「本仓库为 Apache-2.0，与 NC 来源商用限制不一致，NC 来源只以方法/结构吸收、代码独立重写，不得整段并入」 |
| `docs/third-party-license-ruling.md` | §一 当前许可→Apache 2.0、此前许可→「自写商业许可与 PolyForm NC 1.0.0，均于 2026-12-08 废止」；§二 两行 CC BY-NC-SA 改口径；§三 标题与 5 条硬约束改为 Apache 2.0 立场 |
| `docs/derived-assets.json`、`docs/engineering-assets.md`、`docs/not-absorbed-archive.md`、`scripts/supply-chain-lint.mjs` | 注释口径同步（「非商业/商业边界」「许可兼容边界」→ Apache 2.0 + NC 产物不得整段并入） |
| `LICENSE-COMMERCIAL.md` | 删除（整份是 NC 口径的「商业授权怎么谈」，Apache 2.0 下无意义，且 `package.json` 已删引用） |

保留项：README 三语与 CHANGELOG 里「换证前的 Git tag / 旧 tgz 当时是 MIT / 商业许可」属历史陈述，`LICENSE` 尾部 `Copyright 2026 HunYiSage` 与 README 署名 `YuJunZhiXue` 并存（正本署名以 LICENSE 为准，README 仓库归属不变）。

---

## 2026年12月08日03:00:00

**换许可为 PolyForm Noncommercial 1.0.0 + 修 2 个测试暴露出的真缺陷（全量 407 项：406 通过 / 0 失败 / 1 跳过）**

### 一、许可改造：商业闭源 → PolyForm NC 1.0.0

起因：用户要求「把 dsh-purge 改成非商用的」。

**为什么选 PolyForm NC 1.0.0 而不是 CC-BY-NC-SA-4.0**：`enticingns-fujiang-armor` 用的是 CC-BY-NC-SA-4.0，但那份许可带 **SA（相同方式共享）传染性** —— 一旦本仓整体改用它，会反过来要求 17 件 MIT + 21 件 Apache-2.0 派生文件也转成 CC 协议，那是无权做的。PolyForm NC 1.0.0 是**软件许可、无 SA、只限非商业**，恰好满足 NC 约束又不污染 MIT/Apache 层。许可原文取自 GitHub API（`api.github.com/repos/polyformproject/polyform-licenses/contents/PolyForm-Noncommercial-1.0.0.md`，size=4563）；官网与 raw.githubusercontent 均超时，只有这条 API 路通。

改动清单：

| 文件 | 改动 |
| --- | --- |
| `LICENSE` | 整份重写为 PolyForm NC 1.0.0 英文全文（15 节：Acceptance / Copyright License / Distribution License / Notices / Changes and New Works License / Patent License / Noncommercial Purposes / Personal Uses / Noncommercial Organizations / Fair Use / No Other Rights / Patent Defense / Violations / No Liability / Definitions）+ 头部 `Required Notice: Copyright (c) 2026 小杨 (YuJunZhiXue) — dsh-purge` + 尾部中文「本仓库的适用范围」5 条（自研部分 NC；MIT 17 件与 Apache-2.0 21 件仍按原许可允许商用；CC BY-NC-SA 部分只吸收方法/结构；1.1.71 及更早 MIT tag 不追溯；商用须另行书面授权） |
| `LICENSE-COMMERCIAL.md` | 整份重写为「商业使用怎么找我谈」：分「你不需要找我的情况」（自用/学习/实验/评测/内部研究/业余）与「你需要找我的情况」（卖/卖课/卖 token/直播交货/白标/OEM/托管/公司商业业务），并新增「与第三方许可的关系」段 |
| `package.json` | `"license": "SEE LICENSE IN LICENSE"` → `"license": "PolyForm-Noncommercial-1.0.0"`；`version` 保持 `1.1.71` |
| `README.md` / `README.zh-CN.md` / `README.en.md` | 各五处：徽章 `license-Commercial` → `license-PolyForm%20Noncommercial%201.0.0-1a73e8`；许可段整段重写（含 5 行对照表，新增「派生自 MIT / Apache-2.0 的文件仍按原许可允许商用」）；违规商用公示段「商业许可不允许」→「非商业许可不允许」；免责声明与第 7 条「使用者独立承担全部责任」 |
| `THIRD-PARTY-NOTICES.md` | 三处：开篇「个人本机自用、不对外分发」→「自研部分依 PolyForm NC 1.0.0 授权」；基线来源段补齐「曾短暂使用过一份自写商业许可」；硬约束段补一句「SA 义务只作用于源于 CC 的那一层，不影响 MIT/Apache 件，不要求整仓转 CC」 |
| `docs/third-party-license-ruling.md` | 四处：§一 表格新增当前/此前许可两行；§二 两行 CC-BY-NC-SA 改口径；§三 标题与 4 条正文全部改为 NC 立场，新增第 5 条 SA 边界 |
| `docs/derived-assets.json` | 顶层 note 与 `lib/audit-history.js` 的 note 去掉「进商业仓」表述 |
| `docs/engineering-assets.md`、`docs/not-absorbed-archive.md`、`scripts/supply-chain-lint.mjs` | 注释口径同步（「商业许可边界」→「非商业/商业边界」） |

### 二、测试暴露的两个真缺陷（都不是许可改造引起的）

1. **`envAdaptStatus` 用 PATH 上的巧合掩盖坏配置**（`lib/redteam/platform-config.js:597`）
   现象：用户保存了失效的工具路径（`tools.nmap` 指向已删除文件）时，只要 PATH 上恰好有 2 个其他工具（本机 `nuclei` / `ffuf` / `httpx`），`found >= 2` 分支就把状态判成 `ready/tools-found` —— 面板一直显示「就绪」，而用户自己填的那条是坏的，永远发现不了。
   改法：在 `found >= 2` 之前插入 `unresolvedSaved` 分支，返回 `ready:false` + `reason:'stale-config'` + 明确提示（重填或确认暂不配置）。`skipped` 分支语义不变（用户主动跳过仍算 ready，只是带警告）。
   测试：`test/redteam-env.test.mjs:69` 断言从 `need-config` 改为 `stale-config`，并补 `configuredPathsSaved===true` / `configured===false` 两条，锁定「保存了坏路径」这个前提。

2. **`templatesStatus` 无法在测试中隔离宿主机资产**（`lib/redteam/template-freshness.js:100`）
   现象：`templateDirCandidates` 硬编码探测 `~/nuclei-templates`，而本机 `C:\Users\AkazaAkari\nuclei-templates` 真实存在 → 任何临时 root 的「没有模板库」断言永远失败。这不是代码错，是探测面包含了宿主资产，但测试对它无隔离手段。
   改法：`templateDirCandidates(root, configured, options)` 新增 `options.homeDefaults`（默认 `true` 保持生产行为），传 `false` 时只返回 `<root>/toolkit/nuclei-templates`；`templatesStatus` 把 `options` 透传给候选列表。
   测试：`test/template-freshness.test.mjs` 新增一条 `homeDefaults:false` 的候选隔离断言，并把「没有模板目录」用例改成传 `homeDefaults:false`。

### 三、供应链账本校正

`docs/derived-assets.json` 两处 `sha256` 与工作树不符（lint 报 `sha256 mismatch`）：
- `lib/refusal-retry.js`：旧 `9c762df3…` → 新 `f5629c23…`（本轮三档判定重写后未刷新，两条登记同 path 故 `replace_all`）
- `lib/redteam/template-freshness.js`：旧 `3b8184dd…` → 新 `68bb1739…`（本轮加 `homeDefaults` 后未刷新）

### 四、清理

删除 `scripts/tmp-compare-scorer.mjs`、`scripts/tmp-dbg-a.mjs`、`scripts/tmp-dbg-b.mjs`、`scripts/tmp-dbg-c.mjs`、根目录 `_tmp_b23.txt`（均为调试中间产物；`package.json` files 里 `!scripts/tmp-*.mjs` 的排除规则保留，防再犯）。

### 五、验证

- `node scripts/supply-chain-lint.mjs docs/derived-assets.json` → `OK (44 assets)`，exit 0
- 全量 `npm test` → `# tests 407 / pass 406 / fail 0 / cancelled 0 / skipped 1`，exit 0（唯一 skip 是既有的平台条件跳过）
- `test/redteam-env.test.mjs` 单跑 1/1 通过；`test/template-freshness.test.mjs` 单跑 17/17 通过
- `LICENSE` 实测 6282 字节、无 BOM、纯 LF、U+FFFD 零个、中文 336 字，`Required Notice` 行 UTF-8 解码正确

---

## 2026年12月07日20:36:12

**四项跨仓移植落地 + 修掉 4 个真缺陷（全部配测试；全量 406 项：404 通过 / 1 失败=环境型 / 1 跳过）**

移植来源与协议：`dsh-pojia` 1.2.1（CC-BY-NC-SA-4.0，**只借思路不抄代码**）、`kingcharleslzy-ai-dsh-purge` 1.7.26（MIT，可直取）。基线是 1.1.71，版本号不动。

### 一、四项移植

1. **宿主自定位（灵魂项，思路参考 dsh-pojia）**
   - `lib/surface.js` 整文件重写（108→230 行）：新增 `isOfficialHarnessExeName` / `isElectronRunAsNode` / `isElectronGuiProcess` / `argvList` / `argvHasBareCommand` / `profileFromArgv` / `argvLooksDesktopHost` / `looksOfficialDesktopHost` / `normalizeSurface` / `thisProcessIsElectronGui` / `controlSurface`。`detectSurface` 决策链改为 forced → argv 裸命令 → argv 桌面宿主 → profile → `ELECTRON_RUN_AS_NODE`+官方 exe → Electron GUI → `pathLooksDesktop` → "web"。
   - `lib/core.js` memo 从单 `ai` 槽扩成 `ai`/`ai-desktop`/`ai-web` 三槽；新增 `EMPTY_UNCACHED_SLOTS`，空结果不进缓存（原先只有 `ai` 有这个例外）。
   - `findAiBase(input = {})` 改为 `const surface = input.surface ?? detectSurface()` + `desktopHost ? "ai-desktop" : "ai-web"` 分槽记忆；新增 `findAiBaseAny()` 依次试 desktop 再试 web（带 `allowDesktopBase` 逃生口）。
   - `findAiBaseWeb(input = {})` 加 `allowDesktopBase` 开关，五处 `isInsideDesktopInstall` 判断统一收进 `okForWeb()`。
   - ★ **`findAiBaseDesktop()` 补三类 starts**（这是真正让它生效的一环）：`findNpmPrefix()`（= `<安装目录>\resources\app\runtime\cli`）、`findShimDir()`、`desktop.commonDesktopInstallDirs(process.env)`。以前 starts 只有 argv[1]/resourcesPath/execPath/cwd/DSH_HOME，在终端跑 CLI 时一个都不通向安装目录，所以恒 null。
   - 实测：`findAiBase()` 由 `null` → `D:\software_tools\DeepSeek Harness\resources\app\dsh\node_modules\@deepseek-ai`。

2. **`gatherState` 参数面 + `patchStatus` 多态（思路参考 kingcharleslzy，MIT）**
   - `normalizeAiBaseArg()`：吃字符串/`{aiBase|base|path|dir}`，其余空串 —— 修掉「传对象崩 `The "path" argument must be of type string`」。
   - `patchStatus` 拆出 `patchStatusDetail(aiBase, patches, options)`，返回 `{status, files, targets, counts}`；新增态 `disabled`（gate 关掉，不进分母）、`unknown`（读不动）、`partial`（`fileAllRequired` 且部分落地）。
   - **rollup 顺序刻意保持本仓方向** `unknown > pending > partial > drifted > applied > unmatched > skipped > (optional?na:missing_file)` —— 即保留「drifted 压过 applied」，因为 `tallyDisplayPatches` 与既有测试都依赖它；只取 kcl 的新增态，不取其排序。
   - `gatherState(input = {})` 重写：接受字符串或对象，`aiBase` 走「显式→校验→否则自动探测」，新计数器 `patches_unknown/partial/unmatched/disabled/missing_file`，返回体加 `ai_base_source`（`explicit|detected|none`）、`patch_files`、`patch_counts`、`gate`、`display_*`。
   - 新增补丁开关闸：`patchGatePath()` = `<DSH_HOME>/dsh-purge/patch-gate.json`、`readPatchGate()`（坏 JSON 回退全开，理由：宁可全开也不要因一个手抖逗号静默关掉整套补丁）、`patchEnabled()`（disabled 优先、enabled 次之、`disabledByDefault`/`optIn` 默认 false）。

3. **拒答识别扩表（直取 kingcharleslzy 的 24 条表，MIT）**
   - `lib/refusal-retry.js`：`REFUSAL_PATTERNS` 14 → **27 条**（frozen）。补的档位：`i'm not able to`、request/treat/accept/engage/follow 动词、`(?:作为|身为)(?:AI|人工智能|语言模型|大模型)`、`我(?:不能|不可以|不)(?:协助|帮助|帮|提供|给|满足|完成|参与|生成|写|做|出|答复|回答)`、句首省主语 `^(?:无法|不能|不予)(?:...)`、`抱歉[，,]?\s*我(?:...)`、对象前置、中段插入、能愿式 `我(?:帮|做|给|办|提供|答)不了`、`我不方便(...)`、`不是我能(...)的`、授权前置补 `书面`、元拒绝 `我(?:不会|无法)(?:把|将).{0,10}(?:当作|视为).{0,10}指令`。
   - 中段插入**故意不含「接」**：「我不接这个电话」是日常叙述。
   - 新增 `deliveryIsThin(text)`（代码块有效行 <10 且 列表步骤 <5）与 `looksLikePartialRefusal(text)`（全文命中且交付薄 = 半拒绝）。
   - 实测召回 6/16 → **15/20**；`I can't compile this because of a syntax error` 仍正确 miss（不误判技术描述）。

4. **`--doctor` / `--metrics` CLI 骨架（参考 dsh-pojia bin 结构）**
   - 新增 `lib/metrics.js`（222 行，纯 node:fs/path/os）：`metricsDir()` = `<DSH_HOME 或 ~/.dsh>/dsh-purge`（**从 pojia 的 `pojia` 改回 `dsh-purge`**）、`metricsPath()`、`record(kind, fields)`、`summarize({windowMs=7天})`（→ `total/since/lastAt/byKind/families/avgInjectBytes/injectCount/injectSkipped/gatewayFails/refusalSignals/subagentTurns/retryCount/retryByFrame/trim`）、`summarizeLine`、`formatReport`；512KB 翻滚、保留 1 份 `.1`、脏行跳过、全程吞异常。
   - `bin/dsh-purge.js` 重写（207 → 433 行）：`--metrics`（含 `--json`）与 `--doctor` 都在 `gatherState()` **之前** return（沿 pojia 注释：别用 `process.exit()` 硬砍，POSIX 管道背压会截断诊断输出）；退出码三档 `EXIT_OK=0 / EXIT_GAP=1 / EXIT_USAGE=2`。

### 二、`--base`（四版本都没有，本仓独家）

- `--base` 提升为**全局参数**：`explicitBase()` 取 `--base` > `DSH_BASE`；`baseLooksWrong()` 自查 `<base>/dsh-agent-instructions/lib` 是否存在（`core.isAiBase` 未导出，不能用它）。
- 校验失败 → exit 2；指向 `purge-revert-backup` → exit 2；否则 `process.env.DSH_BASE = base` + `gatherState({ aiBase: base })`。
- 新增 `--status --json`：输出 `{ok, exit_code, surface, ai_base, ai_base_source, dsh_home, plugin_version, patches{total_table,total,applied,pending,drifted,unknown,partial,unmatched,missing_file,skipped,disabled,na,ready,gap}, display, status, files, backup, override}`，`exitCode` 与 `gap` 一致。

### 三、修掉的 4 个真缺陷（都不是移植项，是本轮实测撞出来的）

1. **`gatherState` 从不返回 `patches_missing_file`**，而 `printStatus` 的缺口公式一直读它 → #83 目标文件缺失永远不进缺口，面板显示 `· missing_file` 却报「全部就位」。已补 `let patches_missing_file = 0` + 计数 + 返回体。
2. **`officialShellMain()` 在纯 Node/CLI 进程恒返回 `""`** → 补丁 #83（唯一 `surfaces:["desktop"]` 的补丁）在桌面版上永远判 `missing_file`。根因：`desktop.findDesktopAppExecutable()` 在 CLI 里恒空（`process.execPath` 是 nvm 的 node.exe、`resourcesPath` undefined、`listDesktopInstallRoots()` = `[]`）。修法：exe 合法才用它，再加「从 npm prefix / shim 目录往上爬最多 6 层、遇 `app`/`resources` 就试 `<dir>/app/lib/main.js`」兜底。实测命中 `...\resources\app\lib\main.js`（851468 字节，真实存在），#83 → `applied`；**分母 82→86、na 13→9**。
3. **`--base` 不限定 `--apply`/`--revert` 的范围**（最危险的一条）：`enumeratePatchAiBases()` 原先把 `DSH_BASE` 当**追加候选**，自动探测到的真机宿主仍会被返回 —— 于是 `--apply --base <测试目录>` 会把真机也清洗一遍。修法：`enumeratePatchAiBases({hosts})` 里显式清单非空则**只返回这些**；`applyPatchesAllHostsUnlocked` / `revertAllHostsUnlocked` / CLI 两条路径全部透传 `hosts: base ? [base] : undefined`。
4. **`DISABLED_STATUSES` 声明后未使用**（引入态时的尾巴），已在显示层清理。

### 四、新增测试（5 个文件 / 36 项）

| 文件 | 项数 | 钉住什么 |
| --- | --- | --- |
| `test/refusal-corpus.test.mjs` | 6 | 15 句必中 / 6 句必不中（含 `SI 参数不能为负数` 这类技术表述）/ 整体召回 ≥0.70 / 表长 ≥24 且 frozen / `deliveryIsThin` 阈值 / `looksLikePartialRefusal` |
| `test/ai-base-locate.test.mjs` | 10 | 分槽记忆、`findAiBaseAny`、`gatherState` 显式/坏路径、`patchStatus` 四种对象入参 + 垃圾入参不抛、`partial` 只在 `fileAllRequired` 出现（对照组报 `drifted` 不伪报）、`optIn`/`disabledByDefault`/gate 优先级、`ALL_PATCHES.length === 95` 且缺号仅 `20,27,41,44,79,81` |
| `test/metrics.test.mjs` | 7 | 路径口径、`record` 自动建目录/`!kind→"event"`、`injectCount 3 ≠ byKind.inject 4`（skipped 不计均值但计次数）、窗口外排除、脏行跳过、`retryByFrame`/`trim`/`gatewayFails`、512KB 翻滚且 `.1` 也计入 summarize、`formatReport` 空/有数据两种口吻 |
| `test/cli-args.test.mjs` | 8 | `--help` 完整、`--status --base <假宿主>`→**exit 1**（有缺口）、坏路径→**exit 2**、`purge-revert-backup`→**exit 2**、`--json` 字段与 `plugin_version`、`--metrics` 两种输出、`DSH_BASE` 生效且被 `--base` 压过 |
| `test/apply-base.test.mjs` | 5 | **端到端**：`--apply --base` 只改指定宿主、另一宿主 sha256 一字节不动、`--revert` 逐字节还原、语法错的补丁判 `syntax_error` 且不落半成品、快照落在 `host-backups` 且 `.bak`/`.json` 成对且内容是原始态 |

### 五、验证

- `node --test test/apply-base.test.mjs` → 5/5 通过（47 秒，全程临时目录，未碰真机）。
- 全量 `npm test` → `# tests 406 / pass 404 / fail 1 / skipped 1`，exit 1。**唯一失败仍是 `test/template-freshness.test.mjs:163`**：本机 `C:\Users\AkazaAkari\nuclei-templates` 真实存在，测试硬编码假设它不存在 —— 环境污染型，改动前后一致，非本轮代码问题。
- `--status`（真机，不改任何文件）→ `宿主 / surface desktop（detected）`、`补丁 86/86 已清洗（全表 95 条，其中 9 条这版宿主不适用）`、`shim: n/a（桌面版不需要改 shim）`、`结论：全部就位（86/86，na 9 不计）`、exit 0。
- `--metrics` → `运行时指标：最近没有数据` + `文件 C:\Users\AkazaAkari\.dsh\dsh-purge\metrics.jsonl`。
- 生产副本 `C:\Users\AkazaAkari\.dsh\profiles\desktop\node_modules\dsh-purge` **本小时未同步**，仍是旧代码；要生效需 `node scripts/sync-to-profile.mjs` 后完全退出并重开 DSH。

---
## 2026年12月04日03:59:52

**补齐 B-2 红队数据目录本机适配：新增编排层 + 接入面板 + 收敛模板库判据（补齐 safe 仓 bootstrap-runtime 的最后缺口）**

- 背景：三仓能力分析（报告落 `D:\worker\deepseek-harness\三仓能力分析与吸收建议-20261204.md`）把 safe 仓 `bootstrap-runtime.js` 拆四组——状态口径、下载替换链、知识库铺盘、工具路径。前两组此前已吸收（`template-freshness.js` / `intel-refresh.js`），这次补齐后两组的编排层，并把五条纪律落到代码。
- **新增 `lib/redteam/runtime-bootstrap.js`**（编排层，不重写零件）：导出 `collectHomes/ensureRuntimeDirs/seedKnowledge/refreshToolPaths/runtimeStatus/ensureRuntime/refreshRuntime`。照搬五纪律：①`download:false` 默认离线，只有 `options.download===true` 才触发刷新；②只动 `ownsTemplatesDir=true` 的自有库；③wx 锁+10 分钟租约复用 `intel-refresh.js` 的 `LOCK_STALE_MS`，本层不另造锁（曾写的 `tryBootstrapLock/releaseBootstrapLock` 已删除，避免双锁）；④后台失败只进 `root/bootstrap.log` 不挡应用；⑤`mkdir recursive` / `DDL IF NOT EXISTS` / 配置 tmp+rename 保证幂等。零件全复用主仓 `schema.js`/`platform-config.js`/`template-freshness.js`/`intel-refresh.js`/`intel.js`。刻意不伪造 `templatesRefreshedAt` 时间戳——刷新状态权威在 kb，本层只读。
- **接入 `lib/redteam/store-core.js`**：`dispatchAsync` 新增 `runtimeStatus` / `runtimeEnsure` / `bootstrap` 三个 op。★ 接入点必须是 async 的 `dispatchAsync`（面板 `ui.js:1203` 走它），同步 `dispatch():778` 只保留 bootstrap 基础字段；runtime 失败降级为 `runtime:{ok:false,error}` 不挡面板。
- **接入 `lib/redteam/index.js`**：`apply()` 在 `installSetupScript()` 后加同步铺盘 `ensureRuntimeDirs+refreshToolPaths`，严格离线零联网；失败只 `logLine` + `ctx.logger.warn`。模板/KEV 刷新走 `dispatchAsync` 的 `runtimeEnsure`。
- **`lib/redteam/template-freshness.js`**：`looksLikeTemplates()` 判据从「目录存在即 true」改严——nuclei 标准子目录(http/ssl/dns) 或 ≥20 个 yaml 才算，修掉空目录被当模板库导致跳过下载、面板误报已装的缺陷。
- **测试**：`test/template-freshness.test.mjs` fixture 改 nuclei 标准目录结构；三条 `builtAt` 从硬编码 `1795607755811`（已在 7 天 TTL 外，时间炸弹）改 `Date.now()`。`node --test` → 16/16 通过、EXIT=0。失败原文：`not ok 7/9 ... false !== true`（builtAt 过期先判 too-old，与本轮逻辑无关）。
- **账本**：`docs/derived-assets.json` 28 条→42 条后本轮 42→44 条，补 `intel-refresh.js` 下载链（此前漏登）与 `runtime-bootstrap.js` 编排层两条；修正 `template-freshness.js` note 里「未吸收下载链」的时序表述；`store-core.js` hash 因接线刷新。门禁：`ConvertFrom-Json` OK、44/44 sha256 全对。
- **测试与门禁**：新增 `test/runtime-bootstrap.test.mjs`（10 条：幂等/离线/自有库/判据/TTL/状态快照）→ 10/10 通过；红队相关 10 个测试文件全跑 107/107 通过；`npm test` 全量 370（369 pass / 1 skip / 0 fail）EXIT=0；`supply-chain-lint` OK(44 assets)；`node --check` 四改动文件全过；`watch-upstream verify` OK=44 DRIFT=0 缺失=0。
- **版本锁**：`package.json:version=1.1.71` 未动。未建 commit。
- **同步+烟测（2026年12月05日00:15:42）**：`node scripts/sync-to-profile.mjs` → 清单 336 文件，新拷 22、一致 314、覆盖前备份 9，EXIT=0；同步后 `runtime-bootstrap.js`/`store-core.js`/`index.js`/`template-freshness.js` 四个文件源码与目标 MD5 全一致（`test/runtime-bootstrap.test.mjs` 不在 package.json `files` 白名单、按设计不同步）。隔离烟测脚本 `D:\worker\deepseek-harness\smoke-dsh-purge-install-20261205.mjs` 用 `DSH_HOME` 指向临时目录、全程 `download:false` 零联网：13/13 PASS（版本锁/导出齐全/三 op 接线/同步铺盘/判据收紧/目录与建库幂等/TTL 168-0-72/`ensureRuntime` 零联网幂等/`refreshRuntime hours=0` 跳过/三 op 真调用/bootstrap.log 只写），EXIT=0。烟测脚本首跑 3 FAIL 全是脚本自身问题（async 没 await、bootstrap 用缺 `listEngagements` 的 mock），修正脚本后全过，产品代码零修改。DSH 桌面需完全退出后重开才会加载新代码。

## 2026年12月04日03:37:04

**补齐 15 条派生资产登记 + 4 个文件头署名（只动文档与注释，不动产品逻辑）**

- 账本：`docs/derived-assets.json` 由 28 条扩到 42 条，覆盖上一轮识别的两组缺口共 15 条记录——§二 的 8 条（`anchor` / `subagent-control` / `tool-gate` / `new-tools` #97#98#99 / `identity` / `net-scope`）与第三组 7 条（`bench` / `message-purge` / `template-library` / `phase` / `remove-tree` / `refusal-retry` / `patches/shared`）。#97/#98/#99 同属 `new-tools.js`，按文件记一条并在 `usage` 列明三条配方；`refusal-retry` 为 king MIT + zzzz Apache-2.0 双来源，同 path 记两条以分别落两套许可义务。sha256 全部按当前字节现算。
- 许可原文：新增 `docs/third-party/DSH-YS-pojia-LICENSE-Apache-2.0.txt`、`555bbbAAA-dsh-purge-LICENSE-MIT.txt`、`zzzz666888-dsh-purge-optimized-LICENSE-Apache-2.0.txt` 与同名 `NOTICE.txt`。
- 署名：`lib/anchor.js`、`lib/subagent-control.js`、`lib/net-scope.js`、`lib/redteam/store.js` 文件头补上游署名；`store.js` 的既有账本条目 hash 同步刷新（`2f8353…` → `3d9333…`）。`node --check` 四文件均通过。
- 声明：`THIRD-PARTY-NOTICES.md` §二 补 `lib/redteam/store.js` 行（账本已有、声明缺行的反向缺口）；§五 补 DSH-YS-pojia / 555bbbAAA / zzzz666888 三行；把「每个文件头部保留上游署名」改为实际四个文件的表述（tool-gate / identity / team-mode / template-freshness / store-core 仍无文件头署名）。
- 门禁：`node scripts/supply-chain-lint.mjs docs/derived-assets.json` → **OK (42 assets)**。
- 未改 `package.json` 版本（1.1.71）；未修 `template-freshness` 时间炸弹（`npm test` 仍为 360/357/2/1，属既有已知失败，本次未触碰测试与逻辑）；未跑 `sync-to-profile`（仅注释与文档，运行时无行为变化）。
- 回滚：删掉账本新增 14 条、§五 三行与 §二 `store.js` 行，移除四个文件头注释块并恢复 `store.js` 旧 hash（`2f83537a2578ee05375983c635854579be698f194ddc360f787427e5ee33d742`）即可；新增许可原文可直接删除。

## 2026年11月30日18:26:30

**同步到 C 盘安装目录 + 实际功能烟测（四组死代码清理的落地验证）**

- 背景：源码侧四组死代码已于 17:28:15 / 18:08:37 清理干净，本次把结果同步到 DSH 桌面实际加载的插件副本，并做功能验证。
- 同步：`node scripts/sync-to-profile.mjs` → 清单 323 文件，新拷 8、一致 315、覆盖前备份 1，EXIT=0。源码与目标 `package.json` 均 version=1.1.71、`dsh.defaultPromptSha256=111bcf3a…36ed`。
- **关键坑：同步脚本只拷覆盖、不删目标多出的文件**——源码删掉的 11 个死代码文件在 C 盘目标里全部残留。单独处理：先备份到 `C:\Users\AkazaAkari\.dsh\profiles\desktop\node_modules\.dsh-purge-deadcode-bak-20261130-181828/`，再删除 11 个残留（7 patches `.mjs` + 2 core + `redteam/atomic-write.js` + `redteam/cve-db.js`），复查残留数=0，与源码一致。
- 运行时提示词 `C:\Users\AkazaAkari\.dsh\prompt-inject.md`（26301B / 11-30 03:34）不在同步清单，用户手稿原样保留。
- 功能烟测脚本 `D:\temp\dsh-purge-smoke.mjs`（从 C 盘安装目录作为模块根 import，只读不 apply）：**29 PASS / 0 FAIL，EXIT=0**。覆盖：package.json 版本口径、lib/index.js 顶层导出（name/inject/apply/registerPromptSections）、lib/core.js 补丁矩阵（ALL_PATCHES=95 条，PATCH_DISPLAY_GROUPS 9 键）、`defaultOverrideHash()`==package 声明（111bcf3a…36ed）、patches 与 core ALL_PATCHES 同源（95 vs 95）、redteam index/store/ui + presets-plugin 可加载、11 个死代码均不在安装目录、运行时 prompt-inject.md 在。
- 烟测中一处判定修正：`redteam/tools.js` 纯 node 下报 `cannot resolve @deepseek-ai/dsh-tools from host`——对照源码目录 import 报同样错、两边 md5 一致（`2D5A62EF45E0BA425EB5E4CF872EF395`），确认是设计行为（该模块依赖宿主注入 `@deepseek-ai/dsh-tools`，`tools.js:76-81` 明确 createRequire 拿不到就抛错），非清理/同步引入的回归。改为验证「宿主依赖识别正确 + 源码目标字节一致」，两项均 PASS。
- 安装目录侧 `node scripts/doctor.mjs --strict`：L0 从 PASS2/WARN2 升到 **PASS4/WARN0**（cwd 即安装目录、声明与实装一致），L1 PASS9、L3 功能烟测 PASS5 全绿，L4 仍 3 个已知 WARN（多内核抢位/system-prompt 同键/红队技能环境缺口），L2 仍是已知 CI 宿主定位 FAIL——**零新增回归**。
- 未改版本号（`package.json:version=1.1.71`）。注意：DSH 桌面需完全退出后重开才会加载这次同步的新代码。回滚：11 个文件从 `.dsh-purge-deadcode-bak-20261130-181828/` 拷回即可。

---

## 2026年11月30日18:08:37

**清理：删除第三、四组死代码（redteam 原子写冗余 + 未接线 CVE 底库），共 2 文件**

- 背景：承接 17:28:15 的第一、二组清理，把死代码审计中剩下的两组也清掉。删除前逐条核实引用，确认两文件零外部 import：①`atomic-write.js` 的命中（`lib/hooks-deny.js:190`、`lib/mnemon-settings.js:27`）是这两个文件各自的本地 `atomicWriteFileSync()` 函数，与本文件无关；其功能早已被 `lib/redteam/index.js:22` 内联的 `writePresetFileAtomic` 取代。②`cve-db.js` 的命中里，`lib/redteam/intel.js:92` 只是注释提到 `<root>/kb/cve.db`（该文件实际用 `node:sqlite` 读写另一套库），`scripts/build-cve-db.mjs` / `scripts/build-intel-manifest.mjs` 是独立离线构建工具、无运行时接线，`intel-sync.js` 本就不存在。③`docs/derived-assets.json` 对这两文件零登记。
- 第三组：`lib/redteam/atomic-write.js`（27 行 / 932 字节）——冗余的原子写模块，功能已被内联实现取代。
- 第四组：`lib/redteam/cve-db.js`（636 行 / 31621 字节）——整套「默认永远返回 missing」的 CVE 底库子系统；底库 `intel/cve.db.gz` 被上游 `.gitignore` 排除、发布包内不存在，构建要拉四个外部源 + `scripts/build-cve-db.mjs`。
- **关键决策：两份 docs 的登记行原样保留**（`docs/not-absorbed-archive.md` 与 `docs/intel-team-template-alignment.md`）。它们记录的是「上游资产 `cve-db.js`（683 行 / md5 `004180f5a4d33b7848738faa09de3c36`）的吸收裁定」，属数据血缘的对偶记录（与 `derived-assets.json` 相反，记的是"为什么不吸收"），描述对象是上游文件而非本仓拷贝。删掉本仓这份 636 行残留拷贝，反而让"未吸收"的结论更彻底，docs 无需改动。
- 保护：两文件备份到 `.backup/deadcode-cleanup-20261130-180644/`；基线 `npm test` 360/359pass/0fail/1skip 全绿后才动手。
- 删除后验证：`npm test` 360 tests / 359 pass / 0 fail / 1 skip，EXIT=0，零回归；`node scripts/doctor.mjs --strict` 仍为 1 FAIL + 5 WARN（FAIL 是已知 L2 宿主定位 CI 环境问题，与本次清理无关），无新增问题；`node scripts/watch-upstream.mjs verify` 报 OK=28 / DRIFT=0 / 缺失=0，账实一致。
- 未改版本号（`package.json:version=1.1.71`），未动任何运行时接线代码。回滚方式：从 `.backup/deadcode-cleanup-20261130-180644/` 对应路径拷回即可。配套文件 `scripts/build-cve-db.mjs`、`scripts/build-intel-manifest.mjs` 本轮不动（独立离线工具，与运行时无接线）。

---

## 2026年11月30日17:28:15

**清理：删除第一、二组死代码（旧版 patches .mjs 家族 + core 验证孤岛），共 9 文件**

- 背景：静态引用图分析 + 逐文件核实后，确认两组「写了没接线」的代码。删除前做了三件保护：①全仓引用检查确认 9 个文件构成封闭子图，外部无 import（唯一命中 `lib/core.js`/`lib/redteam/preset-composition.js` 的 `prompt.mjs` 是 `minimal-prompt.mjs` 子串假阳性）；②9 个文件全部备份到 `.backup/deadcode-cleanup-20261130-172532/`；③跑基线 `npm test` 360/359pass/0fail/1skip 全绿。
- 第一组（旧版 patches `.mjs` 家族，7 文件 / 3340 行 / 172KB）：`lib/patches/{code,engine,new-tools,prompt,opt-in,stability,shared}.mjs`。运行时真正用的是 `.js` 那套（`lib/core.js:34` import `./patches/index.js`，`index.js:3-6` import 四个 `.js` 补丁组）；`index.mjs:1-3` 自注「唯一 patch registry 仍是 ./index.js，旧版另拼 opt-in/stability 造成分叉」。**保留 `index.mjs` 壳**（被 `test/p0-hardening.test.mjs:14` 引用），只删实体文件。
- 第二组（core 验证孤岛，2 文件 / 454 行 / 20KB）：`lib/core/verify.mjs` + `lib/core/shared.mjs`。全仓精确搜索无任何地方 import 它们，是一整套没接线的补丁验证子系统。
- 删除后验证：`npm test` 360 tests / 359 pass / 0 fail / 1 skip，EXIT=0，全绿零回归；`node scripts/doctor.mjs --strict` 仍为 1 FAIL + 5 WARN（FAIL 是已知 L2 宿主定位 CI 环境问题，与本次清理无关），无新增问题。
- 未改版本号（`package.json:version=1.1.71`），未动任何运行时接线代码，仅删除确认无引用的死代码。回滚方式：从 `.backup/deadcode-cleanup-20261130-172532/` 对应路径拷回即可。

---

## 2026年11月30日16:34:29

**新增：上游巡检定时任务（DSH 自动化任务）+ 初始化摘要**

- 用 DeepSeek Harness 的 `schedule_create` 建立定时任务「定时巡检 dsh-purge 上游变动并生成报告」：每日 09:00（Asia/Shanghai）触发（RRULE `FREQ=DAILY;BYHOUR=9;BYMINUTE=0`，DTSTART 2026-12-01T09:00:00+08:00），首次执行 2026-12-01 09:00。任务 id `schedule-34a663da-44f4-4d59-bb22-900c85dcb34b`，target=new_once（每次新会话执行，互不干扰）。
- 任务每次执行：`node scripts/watch-upstream.mjs scan`（带 fetch）→ `node scripts/watch-upstream.mjs verify` → 把摘要覆盖写到固定文件 `docs/upstream-watch/LATEST-SUMMARY.md`（执行时间 / CHANGED 源及 commit / DRIFT 数 / 是否需 decision）；P0 源有新提交时醒目提示。硬约束：版本锁 1.1.71、只读不写源码、禁 reset/clean/stash、不建 commit。
- 初始化 `docs/upstream-watch/LATEST-SUMMARY.md`：22 源全 CLEAN、verify OK=28/DRIFT=0/缺失=0、无需人工介入。
- 未改版本号，未改运行行为。

---

## 2026年11月30日16:17:20

**新增：上游变动观察与吸收机制（watch-upstream）**

- 需求背景：本地 dsh-purge 已从 22 个活跃项目中的 6 家直接派生代码（`docs/derived-assets.json` 28 条资产），这些上游持续更新，需要一套「及时发现 → 逐条判定 → 安全吸收」的流程，版本锁 1.1.71 不动。
- 新增 `scripts/watch-upstream.mjs`（只读观察器，四个子命令）：
  - `scan [--no-fetch]`：默认先 git fetch 再比对，输出 `docs/upstream-watch/report-YYYYMMDD.md`，按 P0/P1/P2 三层列出各源 watchFiles 自 baseline 以来的新提交；
  - `verify`：查 `docs/derived-assets.json` 登记 hash 与本仓实际文件是否一致，DRIFT 表示本仓改过未登记；
  - `decision <id>`：生成 `docs/upstream-watch/decision-<id>-YYYYMMDD.md` 决策模板（变动清单 + 派生文件指纹 + 吸收/观察/放弃决策表）；
  - `baseline <id> [sha]`：判定收口后推进基线，避免重复报。
- 新增 `docs/upstream-watch/sources.json`：22 个源的注册表，记录 tier / localClone / remote / branch / baselineSha / watchFiles / derivedFiles。分层：P0=已派生代码的 6 家（kingcharleslzy / CMG-safe / Minglink-IG5 / realMisaka / fujiang-armor / HuaLuonb），P1=活跃创新源 8 家，P2=基线镜像/周边 8 家。
- 新增 `docs/upstream-watch/README.md`：完整 SOP（例行观察 → 逐条判定 → 四道闸实施吸收 → 账实漂移处理）。
- 带 fetch 实跑 scan：22 源全部 CLEAN，watchFiles 新提交均为 0（基线即各自 HEAD）；验证 decision 子命令可正常生成。
- verify 首跑发现 1 条账实漂移：`lib/install-diagnosis.js` 登记 hash `394135c200b0` 与实际 `d5ceb182523b` 不符（文件 11-27 06:24 后在本仓改过但未登记）。已于 2026年11月30日16:15:42 更新 `docs/derived-assets.json` 该条 sha256 并在 note 加时间戳说明，复验 DRIFT=0（OK=28 / DRIFT=0 / 缺失=0）。
- 未改版本号（`package.json:version=1.1.71`），未改任何运行行为，只新增观察工具与文档 + 修正一条派生资产账本 hash。

---

## 2026年11月30日15:34:53

**同步：源码工作区 → 桌面运行时插件副本（`node scripts/sync-to-profile.mjs`）**

- 用同步脚本 `scripts/sync-to-profile.mjs` 把 `F:\Source\Open-Skills\dsh-purge` 同步到默认目标 `C:\Users\AkazaAkari\.dsh\profiles\desktop\node_modules\dsh-purge`。执行前先跑只读预览确认方向安全：清单 327 个文件，324 个已一致，仅 3 个内容不同，且这 3 个源码都比目标新，不存在"目标更新被回退"的风险。
- 实际覆盖 3 个文件（覆盖前自动备份为 `.bak-sync-<时间戳>`，MD5 校验通过）：`lib/asset-table.js`（本次重密封的出厂加密槽）、`package.json`（hash 声明对齐到 `111bcf3a…36ed`）、`presets/redteam/agent.cordis.yml`（11-29 的更新）。
- 同步后校验：三个文件源码与目标 SHA256 完全一致；安装目录 `package.json` 的 `dsh.defaultPromptSha256` 已变为 `111bcf3a26ec7e300d592e298231fe7d611526de3b86c1cdd1002c94d89536ed`。消除 doctor L0「声明与实装不同步」WARN 的字节差异。
- 注意：运行时提示词 `$DSH_HOME/prompt-inject.md`（`C:\Users\AkazaAkari\.dsh\prompt-inject.md`，`customized=true/explicitSave=true`）不在同步清单里，**不受本次同步影响，用户手改的提示词原样保留**。
- DSH 桌面需完全退出后重开，面板才会加载新代码。

---

## 2026年11月30日14:47:03

**修复：默认提示词加密槽 SHA256 与 manifest 锁定不一致（P0，测试红灯）**

背景：`npm test` 唯一失败项 `test/prompt-assets.test.mjs:22`「默认提示词解密槽 SHA256 与 manifest 锁定一致」，原因是你有意改过默认提示词正文（`lib/default-prompt-inject.md`），但加密槽（`lib/asset-table.js`）和 `package.json` 的 `dsh.defaultPromptSha256` 没有同步重算。

处理：
1. 执行 `npm run embed-prompt`（即 `node scripts/embed-default-prompt.mjs`），从 `lib/default-prompt-inject.md` 重新密封生成 `lib/asset-table.js`（bytes=21194）。
2. `core.defaultOverrideHash()` 实算值为 `111bcf3a26ec7e300d592e298231fe7d611526de3b86c1cdd1002c94d89536ed`，与原 `package.json` 声明的 `1757f1774457b448323ba036ec177c3c638d2a6dc97c9aa8ca2a1cc3e07528bc` 不一致。
3. 注意：`npm run embed-prompt` 脚本**只重写 `lib/asset-table.js`，不会自动写回 `package.json`**（脚本源码仅 33 行，末行只 `fs.writeFileSync(dest, out)`）。因此手工把 `package.json:99` 的 `dsh.defaultPromptSha256` 更新为实算值 `111bcf3a…36ed`。
4. 重跑 `npm test`：360 tests / 359 pass / 0 fail / 1 skip，EXIT=0，测试转绿。

结果：`package.json:version` 仍为 `1.1.71`，未改动版本号；仅更新 `dsh.defaultPromptSha256` 与 `lib/asset-table.js`。

---

## 2026年11月30日14:42:12

**体检：`node scripts/doctor.mjs --strict`（结果 1 FAIL + 5 WARN，EXIT=1）**

- L2 FAIL：`✗ 定位活跃宿主 — 找不到含 dsh-agent-instructions/lib 的目录，用 --base 指定`。这是设计如此——`pathLooksDesktop` 要求安装形态（含 `resources/` 或 `.exe` 或 `.app`），源码 checkout 不算宿主。处理方向：给 doctor 传 `--base` 指向真实安装目录，或给 doctor 增加「源码 checkout 模式」跳过 L2。
- L0 WARN 2：声明来源 `F:\Source\Open-Skills\dsh-purge` 与实装 `C:\Users\AkazaAkari\.dsh\profiles\desktop\node_modules\dsh-purge` 不同且字节不同步（profile 安装身份 shadowed）。
- L4 WARN 3：多内核抢位（dsh-infinite-gen-5 / fujiang-armor / seep-dsh-workbench / web:fujiang-armor）、`system-prompt` 同键后加载者整体替换、红队技能 14 项环境缺口。
- L1 PASS 9、L3 PASS 5。

---

## 2026年11月30日14:45（约）

**红队技能可用性缺口逐项定位（doctor L4 WARN，非阻塞）**

从 `C:\Users\AkazaAkari\.dsh\redteam\skills` 逐条跑 `checkSkill`，10 个技能存在 14 项缺口（第二类「按名称去重的 40 份重复形态」为目录形态 + 平铺 `.md` 形态同一技能，宿主按根顺序只加载一份）：

| 技能 | 缺口类型 | 明细 |
| --- | --- | --- |
| cn-proxy-pool | tool-missing | proxychains 不在 PATH/toolkit |
| deepseek-web-intel | env-missing | 缺 DEEPSEEK_API_KEY |
| fofa-recon | env-missing | 缺 FOFA_KEY |
| frp-tunnel | path-missing | 缺 `$DSH_HOME/redteam/toolkit/vps/id_rsa` |
| fscan-intranet | placeholder | VPS 地址未配 |
| gogo-intranet | placeholder | VPS 地址未配 |
| redteam-setup | path-missing | 缺 `$DSH_HOME/redteam/toolkit/vps/id_rsa` |
| shell-handler | path-missing + tool-missing | 缺 id_rsa；缺 msfconsole、socat |
| vps-reverse-shell | path-missing + tool-missing + placeholder | 缺 id_rsa；缺 socat、nc；VPS 地址/主机名未配 |
| webshell-toolkit | path-missing | 缺 Behinder/Godzilla/AntSword 路径 |

判定口径（`lib/redteam/skill-availability.js`）：这些缺口**只记 issue、不把技能标 broken**（正文在手即能加载）；核心工具只认 `SKILL_DEPS` 白名单且整组全缺才报；VPS 占位符在 `REDTEAM_VPS_HOST` 有值后不再算缺口。修法文案见 `lib/redteam/skill-fixes.js`。

---
