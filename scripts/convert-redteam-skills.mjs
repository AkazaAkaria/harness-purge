/**
 * 把 skills/redteam 下的平铺 <id>.md 转成 <id>/SKILL.md 目录形态。
 *
 * 为什么转：宿主发现技能时，平铺 .md 的 resourceBase 指向整个 skills/redteam，
 * 技能正文里引用相对 assets / templates / scripts 会解析错；目录形态的 resourceBase
 * 指技能自己的目录，以后加附件才有位置。frontmatter 不用改（宿主按 name 取技能名）。
 *
 * 安全：默认 dry-run 只打印计划；--apply 才真正写。写的过程是「先建目录写 SKILL.md，
 * 校验字节一致，再删原平铺文件」——任一步失败都保留原文件。每个原文件 SHA-256 打印出来
 * 便于核对；转换前整棵目录也可先自行 zip 快照。
 *
 *   node scripts/convert-redteam-skills.mjs            # 预览
 *   node scripts/convert-redteam-skills.mjs --apply    # 执行
 */
import { promises as fsp } from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, "..", "skills", "redteam")
const apply = process.argv.includes("--apply")

const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex")

async function main() {
  let entries = []
  try {
    entries = await fsp.readdir(root, { withFileTypes: true })
  } catch (e) {
    console.error("读不到目录：" + root + " — " + e.message)
    process.exit(1)
  }

  const flats = entries
    .filter((e) => e.isFile() && e.name.endsWith(".md") && e.name !== "SKILL.md")
    .map((e) => ({ id: e.name.slice(0, -3), file: path.join(root, e.name) }))
    .sort((a, b) => a.id.localeCompare(b.id))

  console.log((apply ? "[APPLY] " : "[DRY-RUN] ") + root)
  console.log("平铺技能 " + flats.length + " 个；已有目录 "
    + entries.filter((e) => e.isDirectory()).length + " 个")

  let ok = 0
  let skipped = 0
  let failed = 0
  for (const { id, file } of flats) {
    const dir = path.join(root, id)
    const target = path.join(dir, "SKILL.md")
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) {
      console.log("  ! " + id + " 非 kebab-case，跳过")
      skipped++
      continue
    }
    // 目标目录已存在且有 SKILL.md：以目标为准，不覆盖（保留人工改动）。
    let targetExists = false
    try { await fsp.access(target); targetExists = true } catch { /* 不存在 */ }
    if (targetExists) {
      console.log("  = " + id + " 已有 <id>/SKILL.md，跳过（未覆盖）")
      skipped++
      continue
    }
    const raw = await fsp.readFile(file)
    if (!apply) {
      console.log("  → " + id + ".md → " + id + "/SKILL.md  (" + raw.length + " B, " + sha(raw).slice(0, 12) + ")")
      ok++
      continue
    }
    try {
      await fsp.mkdir(dir, { recursive: true })
      await fsp.writeFile(target, raw)
      const written = await fsp.readFile(target)
      if (sha(written) !== sha(raw)) throw new Error("写入后 SHA 不一致")
      await fsp.rm(file)
      console.log("  ✓ " + id + "  " + sha(raw).slice(0, 12))
      ok++
    } catch (e) {
      console.log("  ✗ " + id + "  " + e.message + "（原文件保留）")
      failed++
    }
  }
  console.log("结果：" + (apply ? "转换" : "计划") + " " + ok + " / 跳过 " + skipped + " / 失败 " + failed)
  if (failed > 0) process.exitCode = 1
}

await main()
