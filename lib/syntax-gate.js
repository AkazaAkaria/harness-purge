/**
 * [dsh-purge] 补丁产物的语法闸门。
 *
 * 95 条补丁都是「pattern + replace」的字符串改写。任何一条把宿主 JS 改成语法错误，
 * 用户看到的是「dsh 起不来」，而不是「第 N 条补丁失败」——而 revert 本身就跑在宿主进程里，
 * 宿主起不来就没有撤销入口。所以写盘之前必须有一次真实解析。
 *
 * 为什么不用更省事的几种做法：
 *   new Function(src)     ESM 的 import/export 在函数体里是语法错误，任何正常宿主文件都会报错
 *   new vm.Script(src)    同上，且是 CJS 语义，不支持顶层 await
 *   vm.SourceTextModule   需要 --experimental-vm-modules，插件进程继承不到这个 flag
 *   node --check <file>   用正确的 loader 真实解析，退出码就是结论 ← 采用
 *
 * 宿主文件的模块类型没法从扩展名看出来（.js 可能是 ESM 也可能是 CJS），所以先按内容嗅探，
 * 嗅探结果不通过时换另一种后缀再试一次。两种都不通过才算语法错误：这样不会因为嗅探错判
 * 误伤合法文件，也不会漏掉真错误（坏掉的 ESM 在 .cjs 下一样过不了，反之亦然）。
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const CHECKABLE_EXT = new Set([".js", ".mjs", ".cjs"]);
// 超过这个体量就不解析了：解析成本随体积线性增长，而补丁不会改写这种量级的文件。
const MAX_GATE_BYTES = 24 * 1024 * 1024;
const GATE_TIMEOUT_MS = 20000;
const MAX_STDERR_BYTES = 64 * 1024;
const PASSED_CACHE_LIMIT = 512;

// 同一份内容通过一次就不再起进程：apply 里一个文件常被多条补丁连续改写。
const passedDigests = new Set();
let tmpSeq = 0;

export function isCheckableSource(fp) {
  return CHECKABLE_EXT.has(path.extname(String(fp || "")).toLowerCase());
}

/** 按内容判断该用哪种 loader 解析；拿不准时按 ESM（宿主是 ESM）。 */
function sniffModuleKind(src) {
  if (/(^|\n)\s*(?:import|export)\s/.test(src)) return "esm";
  if (/\bimport\s*\.\s*meta\b/.test(src)) return "esm";
  if (/(^|\n)\s*module\.exports\b/.test(src)) return "cjs";
  if (/(^|\n)\s*exports\.[A-Za-z_$]/.test(src)) return "cjs";
  if (/(^|\n)\s*(?:const|let|var)\s+[^\n=]+=\s*require\s*\(/.test(src)) return "cjs";
  return "esm";
}

/** 从 stderr 里只留一行的错误摘要，去掉临时文件路径（否则会把 /tmp 路径带进状态页）。 */
function tidyError(raw) {
  const lines = String(raw || "")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const line = lines.find((s) => /^SyntaxError\b/.test(s)) || lines[lines.length - 1] || "unknown";
  return line
    .replace(/^SyntaxError:\s*/, "")
    .replace(/^.*?[\\/][^\s\\/]+\.(?:mjs|cjs)\b:?/, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
}

async function checkAs(src, kind) {
  const ext = kind === "esm" ? ".mjs" : ".cjs";
  tmpSeq += 1;
  const tmp = path.join(os.tmpdir(), `dsh-purge-syntax-${process.pid}-${tmpSeq}${ext}`);
  await fs.writeFile(tmp, src, "utf8");
  try {
    await execFileAsync(process.execPath, ["--check", tmp], {
      encoding: "utf8",
      timeout: GATE_TIMEOUT_MS,
      maxBuffer: MAX_STDERR_BYTES,
      windowsHide: true,
    });
    return { ok: true };
  } catch (e) {
    if (e?.killed || e?.signal) return { ok: false, detail: "check_timeout" };
    return { ok: false, detail: tidyError(e?.stderr || e?.message) };
  } finally {
    await fs.unlink(tmp).catch(() => {});
  }
}

/**
 * 校验一段「准备写进 fp 的全文」是不是合法 JS。
 * @returns {Promise<{ok: boolean, detail?: string, skipped?: string}>}
 *   ok=false 表示这份内容不能落盘；调用方应放弃写入并记 syntax_error。
 */
export async function checkSyntax(fp, text) {
  if (!isCheckableSource(fp)) return { ok: true, skipped: "not_js" };
  const src = String(text ?? "");
  if (Buffer.byteLength(src, "utf8") > MAX_GATE_BYTES) return { ok: true, skipped: "too_large" };

  const digest = createHash("sha256").update(src).digest("hex");
  if (passedDigests.has(digest)) return { ok: true, cached: true };

  const primary = sniffModuleKind(src);
  let first;
  try {
    first = await checkAs(src, primary);
  } catch (e) {
    // 闸门自身起不来：临时目录不可写、进程数到上限、磁盘满。
    // 这不等于「补丁写坏了」，不能让它冒泡去打掉整次 apply（用户会以为改宿主文件失败是磁盘问题）。
    // 按「这一条没能验证」处理：本补丁不写盘，其它补丁继续。
    return { ok: false, detail: `gate_unavailable:${(e && e.message) || e}` };
  }
  let second = null;
  if (!first.ok) {
    try {
      second = await checkAs(src, primary === "esm" ? "cjs" : "esm");
    } catch (e) {
      return { ok: false, detail: `gate_unavailable:${(e && e.message) || e}` };
    }
  }
  if (!first.ok && !second?.ok) {
    return { ok: false, detail: first.detail || second?.detail || "parse_failed" };
  }

  if (passedDigests.size >= PASSED_CACHE_LIMIT) passedDigests.clear();
  passedDigests.add(digest);
  return { ok: true };
}
