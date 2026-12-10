// doctor 入口适配层：把 scripts/doctor.mjs 的体检结果接到 HTTP / CLI。
// 体检本体留在脚本里，这里只负责受控调用、超时与输出解析。
import { execFile, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const DOCTOR_SCRIPT = fileURLToPath(new URL("../scripts/doctor.mjs", import.meta.url));
const ROOT = resolve(dirname(DOCTOR_SCRIPT), "..");

function buildArgs(options) {
  const args = [DOCTOR_SCRIPT];
  if (options?.smoke === false) args.push("--no-smoke");
  if (options?.strict === true) args.push("--strict");
  if (options?.base) args.push("--base", String(options.base));
  return args;
}

/**
 * JSON 模式跑体检。脚本有 FAIL 时会 exit 1，但 stdout 仍带完整 JSON，
 * 所以这里只在完全没有 stdout 时才判失败， exit code 作为字段返回给调用方。
 */
export function runDoctorJson(options = {}) {
  const timeout = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : 60000;
  const args = [...buildArgs(options), "--json"];
  return new Promise((done, fail) => {
    execFile(process.execPath, args, {
      cwd: ROOT,
      timeout,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    }, (error, stdout, stderr) => {
      if (!stdout || !stdout.trim()) {
        fail(error || new Error(String(stderr || "doctor 没有输出")));
        return;
      }
      try {
        const report = JSON.parse(stdout);
        done({ ...report, exitCode: error ? (error.code || 1) : 0 });
      } catch (e) {
        fail(new Error(`doctor 输出不是合法 JSON: ${e.message}`));
      }
    });
  });
}

/** 文本模式：直接继承 stdio，退出码交给调用方决定。 */
export function runDoctorText(options = {}) {
  const result = spawnSync(process.execPath, buildArgs(options), {
    cwd: ROOT,
    stdio: "inherit",
    windowsHide: true,
  });
  return {
    ok: !result.error && result.status === 0,
    status: Number.isFinite(result.status) ? result.status : 1,
    error: result.error ? String(result.error.message) : "",
  };
}

export function doctorScriptPath() {
  return DOCTOR_SCRIPT;
}
