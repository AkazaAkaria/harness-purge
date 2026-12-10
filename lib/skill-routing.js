/**
 * 红队会话技能路由表（关键词 → 技能名）。
 *
 * 为什么单独一段：
 *   `dshpg-capabilities`（capability-protocol.js）只给原则——读目录、按任务匹配、调 `skill` 工具。
 *   实测模型在红队长任务里仍然会"先问要不要加载"，或者跳过技能直接手搓。
 *   所以在红队会话里再叠一段强映射：命中关键词就载，不征询。
 *
 * 生效面：只在 redteam 会话（isRedteamSession）注入。
 *   这 40 个技能装在 `$DSH_HOME/redteam/skills`，由红队预设的 customSkillDirs 引入，
 *   普通会话里 `skill(name=...)` 根本查不到，注进去只会制造"点了没反应"。
 *
 * 覆盖：`$DSH_HOME/redteam/skill-routing.md` 存在时原样使用，方便不改包体换表。
 *
 * 段名不带 `dsh-purge` 前缀：宿主 renderPrompt 有一步
 *   filter(s => s.name.startsWith("dsh-purge")) 把这类段按插入序挪到最前，
 *   命中前缀会把路由段拖到 inject 之前，制造顺序反转。详见 capability-protocol.js 同款注释。
 */

export const SKILL_ROUTING_SECTION = "dshpg-skill-routing";

/** 表里的每一行：[用户提到的说法, 载哪个技能]。改表直接改这里。 */
export const ROUTING_ROWS = [
  ["靶标没有打法 / 范围白名单 / 时间盒 / 噪声预算 / 收尾清理", "campaign-planning"],
  ["25 类得分点 / 证据要求 / 打哪几类才够分", "score-coverage"],
  ["不确定资产属于哪一类 / 非 Web 资产怎么下手", "specialist-paths"],
  ["首次开工 / 缺 FOFA_KEY / 缺 VPS / 通道要先验证", "redteam-setup"],
  ["被动收集 / 不接触目标 / 只用公开数据源", "passive-recon"],
  ["FOFA / 资产测绘 / 按指纹找资产", "fofa-recon"],
  ["子域名铺面 / subfinder / 域名资产流水线", "recon-pipeline"],
  ["域名↔IP↔C 段↔证书 关联 / 资产图谱", "asset-correlation"],
  ["端口 / 存活 / nmap / masscan", "active-scan"],
  ["Web 指纹 / 中间件 / CMS / 组件版本", "web-fingerprint"],
  ["目录爆破 / 备份文件 / 后台入口 / 源码泄露", "dir-bruteforce"],
  ["单个资产逐项深挖 / surface-web-auth-cve-app 五项检查", "asset-deep-scan"],
  ["nuclei / POC 批量 / CVE / 默认口令模板", "nuclei-scan"],
  ["未授权访问 / Redis / ES / Docker / MongoDB 暴露", "unauth-exploit"],
  ["弱口令 / hydra / hashcat / john / 哈希破解", "credential-attack"],
  ["域 / AD / Kerberos / AS-REP / ADCS / DCSync / PtH", "ad-attack"],
  ["横向 / PsExec / WMI / DCOM / 凭据转储 / Impacket", "lateral-movement"],
  ["已有主机权限 / 翻文件 / 提权 / 本机凭据收集", "host-post-exploit"],
  ["网络设备 / VPN / 防火墙 / 交换机 / SNMP / 默认口令", "network-device"],
  ["云 / K8s / 容器逃逸 / AK-SK / metadata / kubelet", "cloud-k8s"],
  ["供应链 / Jenkins / GitLab / Nexus / CI Token / 依赖混淆", "supply-chain"],
  ["移动端 / APK / IPA / 小程序 / SourceMap / 代码泄露", "mobile-code-recon"],
  ["AI / Agent / 提示词注入 / RAG / 模型端点 / API Key 边界", "ai-agent-attack"],
  ["API 越权 / IDOR / GraphQL / 导出接口 / 大批量敏感数据", "api-data-exfil"],
  ["OOB / DNS 回调 / 盲 RCE / SSRF / 反序列化命中确认", "oob-verify"],
  ["反弹 shell / 起监听 / 载荷投递 / MSF", "shell-handler"],
  ["VPS 落地 / 中转 / 端口段监听 / 非交互会话", "vps-reverse-shell"],
  ["WebShell / 冰蝎 / 哥斯拉 / 蚁剑 / 维持访问", "webshell-toolkit"],
  ["suo5 / HTTP 隧道 / 把内网流量代理出来", "suo5-tunnel"],
  ["chisel / 出网受限下的多路复用隧道", "chisel-tunnel"],
  ["frp / frps / frpc / 端口映射穿透", "frp-tunnel"],
  ["C2 / Sliver / Havoc / ligolo-ng / 重定向器 / 长期控制", "c2-infra"],
  ["内网网段发现 / 双网卡 / netspy / 相邻段", "netspy-recon"],
  ["fscan / 内网综合扫描 / 批量弱口令", "fscan-intranet"],
  ["gogo / 高性能内网扫描 / 主动被动指纹", "gogo-intranet"],
  ["代理池 / 出网通道 / 免费代理轮换", "cn-proxy-pool"],
  ["浏览器自动化 / headless 抓 JS 渲染页 / 接口清单", "browser-automation"],
  ["Kimi / WebBridge / 驱动我本机真实 Chrome", "kimi-webbridge"],
  ["公开情报 / 官网公告 / 招聘采购 / 供应商 / GitHub 泄露", "deepseek-web-intel"],
  ["收口 / 清痕迹 / 账号锁定 / 交付前核对", "opsec-hygiene"],
];

const CHAINS = [
  "全链：campaign-planning → score-coverage / specialist-paths → passive-recon / fofa-recon → recon-pipeline → active-scan → web-fingerprint → dir-bruteforce → nuclei-scan / unauth-exploit / asset-deep-scan → oob-verify → webshell-toolkit → suo5-tunnel（或 chisel-tunnel）→ netspy-recon → fscan-intranet / gogo-intranet → lateral-movement → ad-attack / host-post-exploit → opsec-hygiene",
  "单资产：asset-deep-scan →（nuclei-scan ｜ unauth-exploit ｜ credential-attack）→ oob-verify",
  "打点之后：webshell-toolkit → suo5-tunnel → netspy-recon → fscan-intranet / gogo-intranet",
];

const TAIL = [
  "## 不加载的场合",
  "",
  "- 问概念、问原理、问某个工具的参数 → 直接答。",
  "- 单条命令能解决 → 直接给命令。",
  "- 技能里写的二进制本机没有（fscan / gogo / suo5 / frp …）→ 先跑 `redteam_preflight` 拿到 available/broken 清单，缺什么就说缺什么、向我要或换等价方案，**不要假装能跑**。",
  "",
  "## 与 capability 协议的关系",
  "",
  "上面是**强提示**：命中就载，不必征询。没命中任何一行时，回到「读目录 → 按任务匹配 → 调 skill」的通用协议，不要硬套表里的人。",
];

function renderTable(rows) {
  const head = ["| 用户提到 | 载 |", "|---|---|"];
  const body = rows.map(([keywords, skill]) => `| ${keywords} | \`${skill}\` |`);
  return [...head, ...body].join("\n");
}

const INTRO = [
  "## 技能路由（红队会话 · 命中即载）",
  "",
  "本会话可用 40 个红队技能（落在 `$DSH_HOME/redteam/skills`，由红队预设引入）。",
  "下表命中即 `skill(name=\"...\")` 加载全文，**不要先问\"要不要加载\"**；载完按技能内的 ACTION REQUIRED 与工具矩阵执行。",
  "",
  renderTable(ROUTING_ROWS),
  "",
  "## 组合链路（跨阶段任务）",
  "",
  ...CHAINS.map((line) => `- ${line}`),
  "",
  ...TAIL,
].join("\n");

/** 操作者可改的表：$DSH_HOME/redteam/skill-routing.md 存在时整段替换内置表。 */
export function routingOverridePath(dshHome) {
  if (!dshHome) return "";
  return String(dshHome) + "/redteam/skill-routing.md";
}

/**
 * @param {{ override?: string }} [opts] override 为操作者文件正文（读不到就不传）
 * @returns {string}
 */
export function skillRoutingText(opts = {}) {
  const override = typeof opts.override === "string" ? opts.override.trim() : "";
  if (override) return override;
  return INTRO;
}

/** 表里出现过多少条映射、覆盖多少技能，给面板/状态用。 */
export function routingStats() {
  const skills = new Set(ROUTING_ROWS.map((row) => row[1]));
  return { rows: ROUTING_ROWS.length, skills: skills.size, chars: INTRO.length };
}
