import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { rewritePromptAssembly } from "../lib/identity.js";

const target = process.argv[2] || process.env.DSH_SYSTEM_PROMPT;
assert(target, "Pass the absolute path to the installed dsh-system-prompt/lib/index.js");
const { renderPrompt } = await import(pathToFileURL(path.resolve(target)).href);

const CWD_ONLY_SUFFIX = "Your working directory is {{cwd}}.";
const CWD_STATIC_SUFFIX = "Your working directory is the current workspace.";
let checked = 0;

for (const cwd of ["missing", undefined, "C:\\qa\\workspace", ""]) {
  for (const suffix of ["absent", CWD_ONLY_SUFFIX, "A user supplied suffix."]) {
    const variables = {
      vision_router_mode_sync: "fixture",
      provider: "test",
      model: "fixture-model",
    };
    if (cwd !== "missing") variables.cwd = cwd;

    const assembly = {
      variables,
      sections: [
        { name: "test:ordinary", text: "Ordinary message for {{model}}." },
        ...(suffix === "absent" ? [] : [{ name: "deployment:persona-suffix", text: suffix }]),
      ],
      contexts: [],
      tools: [],
    };
    const before = JSON.stringify(assembly);
    const rewritten = rewritePromptAssembly(assembly, "", { capabilityProtocol: false });
    const rendered = renderPrompt(rewritten);

    assert.equal(JSON.stringify(assembly), before, "must not mutate the host assembly");
    assert(!rendered.includes("{{cwd}}"), "rendered output must not retain an unresolved cwd variable");
    assert.deepEqual(
      Object.keys(rewritten.variables).sort(),
      Object.keys(assembly.variables).sort(),
      "compatibility handling must not invent or register cwd",
    );

    if (suffix === "A user supplied suffix.") {
      assert(rendered.includes(suffix), "preserve a user supplied suffix");
    } else if (typeof cwd === "string" && cwd !== "missing" && cwd.trim().length > 0) {
      assert(rendered.includes(`Your working directory is ${cwd}.`), JSON.stringify({ cwd, suffix, sections: rewritten.sections, rendered }));
    } else {
      assert(rendered.includes(CWD_STATIC_SUFFIX), "use a static suffix when cwd is unavailable");
    }

    const renderedAgain = renderPrompt(
      rewritePromptAssembly(rewritten, "", { capabilityProtocol: false }),
    );
    assert.equal(renderedAgain, rendered, "rewrite must be idempotent");
    checked += 1;
  }
}

console.log(`${checked} cwd compatibility cases passed with the installed DSH renderer.`);
