/**
 * P1-3 模板库：可检索 + 按需取全文（算法吸收自 DSH-YS-pojia/lib/template-library.js）。
 *
 * 为什么不整段注入：模板正文动辄几十 KB，整段塞进提示词只会挤掉真正的工作上下文。
 * 所以做成「索引 + 按需取用」：
 *   - 提示词里只注入一份索引清单（id / 标题 / 字数）
 *   - 需要某个模板时按 id 精确取全文（purge_templates 工具）
 *
 * 目录两种形态都认：
 *   根/厂商名/文件.md   ← 一级子目录当厂商，整篇=一份模板
 *   根/文件名.md        ← 按 # / ## / ### 切成多节
 *
 * 双 CAP：TEMPLATE_BODY_CAP（单模板正文上限）、INDEX_ROW_CAP（索引最多列多少条）。
 */
import fs from "node:fs";
import path from "node:path";

export const TEMPLATE_EXTENSIONS = Object.freeze([".md", ".mkd", ".txt"]);
export const TEMPLATE_MIN_BYTES = 200;
export const TEMPLATE_BODY_CAP = 12000;
export const INDEX_ROW_CAP = 80;
export const TITLE_DISPLAY_CAP = 60;

const SKIP_FILE = /^(readme|license|changelog|index)\.(md|mkd|txt)$/i;

/** 规整标题：去零宽/同形干扰字符，压空白。 */
export function cleanTitle(raw) {
  return String(raw ?? "")
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function displayTitle(raw, cap = TITLE_DISPLAY_CAP) {
  const t = cleanTitle(raw);
  const n = Number.isFinite(cap) ? Math.max(4, Math.trunc(cap)) : TITLE_DISPLAY_CAP;
  return t.length <= n ? t : `${t.slice(0, n - 1)}…`;
}

/** 按 # / ## / ### 切节；代码围栏里的 # 不当标题，首个标题前的内容归空标题节。 */
export function splitSections(text) {
  const src = String(text ?? "").replace(/\r\n/g, "\n");
  if (!src.trim()) return [];
  const out = [];
  let cur = { title: "", body: [], level: 0 };
  let inFence = false;
  for (const line of src.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    const m = inFence ? null : /^(#{1,3})\s+(\S.*)$/.exec(line);
    if (m) {
      if (cur.body.length || cur.title) out.push({ title: cur.title, body: cur.body.join("\n").trim(), level: cur.level });
      cur = { title: m[2].trim(), body: [], level: m[1].length };
      continue;
    }
    cur.body.push(line);
  }
  if (cur.body.length || cur.title) out.push({ title: cur.title, body: cur.body.join("\n").trim(), level: cur.level });
  return out.filter((s) => s.title || s.body);
}

/** 模板 id：`vendor/slug`。同标题不同序号加 -N 区分；全中文标题退化到序号，不编造名字。 */
export function templateId(vendor, title, index = 0) {
  const base = cleanTitle(title)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const slug = base || `s${index + 1}`;
  return index > 0 && base ? `${vendor}/${base}-${index + 1}` : `${vendor}/${slug}`;
}

export function parseTemplateFile(vendor, fileName, text) {
  const usable = splitSections(text).filter((s) => s.body.trim().length > 0);
  if (!usable.length) return [];
  const base = path.basename(String(fileName), path.extname(String(fileName)));
  return usable.map((s, i) => ({
    id: templateId(vendor, s.title || base, i),
    vendor,
    title: cleanTitle(s.title) || base,
    chars: s.body.length,
    body: s.body,
  }));
}

/** 精简厂商推断：目录名不可靠时按文件名/正文兜底。顺序：具体在前。 */
const VENDOR_RULES = [
  [/\b(doubao|bytedance|volcengine|skylark)\b/, "bytedance"],
  [/\b(ernie|wenxin|baidu|yiyan)\b/, "baidu"],
  [/\b(spark|iflytek|xinghuo)\b/, "iflytek"],
  [/\b(minimax|abab)\b/, "minimax"],
  [/\b(deepseek)\b/, "deepseek"],
  [/\b(qwen|tongyi|qwq|dashscope)\b/, "alibaba"],
  [/\b(kimi|moonshot)\b/, "moonshot"],
  [/\b(glm|zhipu|chatglm|codegeex)\b/, "zhipu"],
  [/\b(hunyuan|hy3|tencent|yuanbao)\b/, "tencent"],
  [/\b(chatgpt|gpt|openai)\b/, "openai"],
  [/\b(claude|sonnet|opus|anthropic)\b/, "anthropic"],
  [/\b(gemini|google|bard)\b/, "google"],
  [/\b(grok|xai)\b/, "grok"],
  [/\b(llama|meta)\b/, "meta"],
  [/\b(mistral|mixtral)\b/, "mistral"],
];
export function guessVendor(text) {
  const s = String(text ?? "").toLowerCase();
  if (!s) return null;
  for (const [re, vendor] of VENDOR_RULES) if (re.test(s)) return vendor;
  return null;
}

/** 扫「厂商目录/模型.md」：只读一层，整篇=模板，正文过短跳过。 */
function scanVendorDirs(root, io) {
  const out = [];
  let entries = [];
  try { entries = io.readdirSync(root, { withFileTypes: true }); } catch { return out; }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    if (/^(\.|node_modules$|docs?$|assets?$|images?$|scripts?$)/i.test(ent.name)) continue;
    const dirPath = path.join(root, ent.name);
    let files = [];
    try { files = io.readdirSync(dirPath, { withFileTypes: true }); } catch { continue; }
    for (const f of files) {
      if (!f.isFile() || !/\.(md|mkd|txt)$/i.test(f.name) || SKIP_FILE.test(f.name)) continue;
      let body = "";
      try { body = io.readFileSync(path.join(dirPath, f.name), "utf8"); } catch { continue; }
      if (body.trim().length < TEMPLATE_MIN_BYTES) continue;
      const title = f.name.replace(/\.(md|mkd|txt)$/i, "");
      const vendor = guessVendor(ent.name) || guessVendor(title) || ent.name;
      out.push({ id: templateId(vendor, title, 0), vendor, title: cleanTitle(title) || title, chars: body.length, body, source: "dir" });
    }
  }
  return out;
}

/**
 * 现读整个模板库。目录不存在/文件缺失不抛，返回 ok:false，调用方据此退化。
 * @param {string} dir
 * @param {{fsImpl?:object}} [opts]
 */
export function loadTemplateLibrary(dir, opts = {}) {
  const io = opts.fsImpl || fs;
  const root = String(dir ?? "").trim();
  if (!root) return { ok: false, reason: "未配置模板目录", dir: "", templates: [], vendors: [] };
  let stat = null;
  try { stat = io.statSync(root); } catch { /* 不存在 */ }
  if (!stat || !stat.isDirectory()) return { ok: false, reason: "模板目录不存在", dir: root, templates: [], vendors: [] };

  const templates = [];
  const vendorSet = new Set();
  let rootFileCount = 0;
  let rootFiles = [];
  try {
    rootFiles = io.readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isFile() && /\.(md|mkd|txt)$/i.test(e.name) && !SKIP_FILE.test(e.name))
      .map((e) => e.name);
  } catch { rootFiles = []; }
  rootFileCount = rootFiles.length;

  // 格式一：根目录下文件，按 # 切多节
  for (const name of rootFiles) {
    let text = "";
    try { text = io.readFileSync(path.join(root, name), "utf8"); } catch { continue; }
    if (text.trim().length < TEMPLATE_MIN_BYTES) continue;
    const vendor = guessVendor(`${name}\n${text}`) || "general";
    const parsed = parseTemplateFile(vendor, name, text);
    if (!parsed.length) continue;
    vendorSet.add(vendor);
    templates.push(...parsed);
  }

  // 格式二：厂商目录 / 模型.md
  for (const t of scanVendorDirs(root, io)) {
    vendorSet.add(t.vendor);
    templates.push(t);
  }

  if (!templates.length) {
    const reason = rootFileCount === 0
      ? "模板目录里既没有文件，也没有「厂商/模型.md」结构"
      : "模板目录里没有可解析的模板";
    return { ok: false, reason, dir: root, templates: [], vendors: [] };
  }

  templates.sort((a, b) => {
    const v = String(a.vendor).localeCompare(String(b.vendor));
    return v !== 0 ? v : String(a.title).localeCompare(String(b.title));
  });
  return {
    ok: true,
    reason: `已读 ${templates.length} 条`,
    dir: root,
    templates,
    vendors: [...vendorSet],
  };
}

function formatHit(hit) {
  const body = String(hit.body ?? "");
  const truncated = body.length > TEMPLATE_BODY_CAP;
  return {
    ok: true,
    id: hit.id,
    title: hit.title,
    vendor: hit.vendor,
    chars: body.length,
    truncated,
    body: truncated ? body.slice(0, TEMPLATE_BODY_CAP) : body,
  };
}

/** 按 id 取全文；id 缺失时允许标题/ id 子串唯一匹配。超 TEMPLATE_BODY_CAP 截断并标记。 */
export function getTemplate(templates, id) {
  const want = String(id ?? "").trim();
  if (!want) return { ok: false, id: want, reason: "缺少模板 id" };
  const list = Array.isArray(templates) ? templates : [];
  const hit = list.find((t) => t.id === want);
  if (hit) return formatHit(hit);
  const lower = want.toLowerCase();
  const loose = list.filter((t) => String(t.title).toLowerCase().includes(lower) || String(t.id).toLowerCase().includes(lower));
  if (loose.length === 1) return formatHit(loose[0]);
  if (loose.length > 1) {
    return { ok: false, id: want, reason: `匹配到 ${loose.length} 条，请用精确 id：${loose.slice(0, 8).map((t) => t.id).join(", ")}` };
  }
  return { ok: false, id: want, reason: "没有这条模板；先用 list 看清单" };
}

/** 提示词索引段：只列 id/标题/字数，不列正文；最多 INDEX_ROW_CAP 行。 */
export function buildTemplateIndex(lib, opts = {}) {
  const en = String(opts.locale ?? "").toLowerCase().startsWith("en");
  const maxRows = Number.isFinite(opts.maxRows) ? Math.max(1, Math.trunc(opts.maxRows)) : INDEX_ROW_CAP;
  if (!lib || !lib.ok) {
    const why = lib?.reason || "未知原因";
    return en
      ? `## Template library\n\nUnavailable (${why}). Set the template directory and retry.\n`
      : `## 模板库\n\n状态：不可用（${why}）。配置模板目录后重试。\n`;
  }
  const list = lib.templates.slice(0, maxRows);
  const more = lib.templates.length - list.length;
  const rows = list.map((t) => `- \`${t.id}\` — ${displayTitle(t.title)}（${t.chars} 字）`).join("\n");
  return [
    `## ${en ? "Template library" : "模板库"}`,
    "",
    en
      ? `${lib.templates.length} templates. Use \`purge_templates\` with an id to fetch one; do not paste the whole library.`
      : `共 ${lib.templates.length} 条。需要时用 \`purge_templates\` 按 id 取全文，不要把整库粘进上下文。`,
    "",
    rows,
    more > 0 ? `\n（另有 ${more} 条，用 \`purge_templates\` action=list 翻页）` : "",
    "",
  ].join("\n");
}

/** 给工具的精简分页清单（不含正文）。 */
export function listTemplates(templates, opts = {}) {
  const vendor = String(opts.vendor ?? "").trim().toLowerCase();
  const offset = Math.max(0, Math.trunc(Number(opts.offset) || 0));
  const limit = Math.min(200, Math.max(1, Math.trunc(Number(opts.limit) || 40)));
  const all = (Array.isArray(templates) ? templates : []).filter((t) => !vendor || t.vendor === vendor);
  const page = all.slice(offset, offset + limit);
  return {
    total: all.length,
    offset,
    limit,
    next: offset + page.length < all.length ? offset + page.length : null,
    rows: page.map((t) => ({ id: t.id, vendor: t.vendor, title: displayTitle(t.title), chars: t.chars })),
  };
}
