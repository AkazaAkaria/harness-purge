#!/usr/bin/env node
// 上游变动观察器：扫描已派生的活跃上游，输出「哪些 watch 文件在 baseline 之后动过」。
// 只读：不修改任何上游 clone、不修改本仓源码。唯一写入是 docs/upstream-watch/report-*.md。
// 用法：
//   node scripts/watch-upstream.mjs scan [--no-fetch]      # 默认先 fetch 再比对，生成报告
//   node scripts/watch-upstream.mjs baseline <sourceId> [sha]
//   node scripts/watch-upstream.mjs decision <sourceId>    # 生成吸收决策记录模板
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const WATCH_DIR = join(ROOT, 'docs', 'upstream-watch');
const REG = join(WATCH_DIR, 'sources.json');
const cfg = JSON.parse(readFileSync(REG, 'utf8'));

function git(args, cwd) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024
  }).trim();
}
function gitTry(args, cwd) {
  try { return git(args, cwd); } catch (e) { return null; }
}
function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex').toLowerCase();
}

function stamp() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}
function humanNow() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}年${p(d.getMonth() + 1)}月${p(d.getDate())}日${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

const [, , cmd = 'scan', arg1, arg2] = process.argv;
const noFetch = process.argv.includes('--no-fetch');

if (cmd === 'baseline') {
  const s = cfg.sources.find(x => x.id === arg1);
  if (!s) { console.error(`unknown source: ${arg1}`); process.exit(2); }
  let sha = arg2;
  if (!sha) {
    if (!s.localClone) { console.error('source has no localClone; supply sha explicitly'); process.exit(2); }
    sha = git(['rev-parse', '--short', 'HEAD'], s.localClone);
  }
  s.baselineSha = sha;
  cfg.updated = new Date().toISOString();
  writeFileSync(REG, JSON.stringify(cfg, null, 2) + '\n');
  console.log(`[baseline] ${s.id} -> ${sha}`);
  process.exit(0);
}

if (cmd === 'decision') {
  const s = cfg.sources.find(x => x.id === arg1);
  if (!s) { console.error(`unknown source: ${arg1}`); process.exit(2); }
  const out = join(WATCH_DIR, `decision-${s.id}-${stamp()}.md`);
  const head = s.localClone ? git(['rev-parse', '--short', 'HEAD'], s.localClone) : '(no clone)';
  const lines = [
    `# 上游吸收决策记录：${s.name}`,
    '',
    `- 创建时间：${humanNow()}`,
    `- 层级：${s.tier}`,
    `- 基线：${s.baselineSha || '(未设)'} → 当前：${head}`,
    `- 本地 clone：${s.localClone || '(无)'}`,
    `- remote：${s.remote || '(无)'}`,
    '',
    '## 1. 本轮变动清单（watchFiles）',
    ''
  ];
  if (s.localClone && s.baselineSha) {
    const log = gitTry(['log', `${s.baselineSha}..HEAD`, '--date=short', '--pretty=format:%h|%ad|%s', '--', ...s.watchFiles], s.localClone);
    lines.push(log && log.length ? '| commit | 日期 | 摘要 |' : '（watchFiles 无新提交）', log && log.length ? '|---|---|---|' : '');
    if (log && log.length) for (const l of log.split('\n')) lines.push('| ' + l.replaceAll('|', ' / ') + ' |');
  } else {
    lines.push('（无本地 clone 或未设基线，需手工取证）');
  }
  lines.push('', '## 2. 本仓派生文件指纹', '', '| 文件 | SHA256 | 状态 |', '|---|---|---|');
  for (const f of s.derivedFiles) {
    const p = join(ROOT, f);
    lines.push(`| ${f} | ${existsSync(p) ? sha256(p) : '-'} | ${existsSync(p) ? '存在' : '缺失'} |`);
  }
  lines.push('', '## 3. 决策（逐条填写）', '', '| 变动 | 决策(吸收/观察/放弃) | 理由 | 实施 commit | 测试 |', '|---|---|---|---|---|');
  lines.push('| | | | | |');
  lines.push('', '## 4. 收口', '', '- [ ] 决策已填完', '- [ ] 实施后 npm test 通过', '- [ ] docs/derived-assets.json 已登记来源/许可/署名', '- [ ] CHANGELOG-LOCAL.md 已追加时间戳记录', `- [ ] 确认后执行：node scripts/watch-upstream.mjs baseline ${s.id}`);
  writeFileSync(out, lines.join('\n') + '\n');
  console.log(`[decision] wrote ${out}`);
  process.exit(0);
}

if (cmd === 'verify') {
  const daPath = join(ROOT, 'docs', 'derived-assets.json');
  const da = JSON.parse(readFileSync(daPath, 'utf8'));
  const lines = ['# 派生资产账实校验', '', `- 生成时间：${humanNow()}`, '', '| 本仓文件 | 登记 SHA256 | 实际 SHA256 | 判定 | 来源 |', '|---|---|---|---|---|'];
  let ok = 0, drift = 0, missing = 0;
  for (const a of da.assets) {
    const p = join(ROOT, a.path);
    const src = String(a.source || '').replace(/^F:\/Source\/Open-Skills\//, '').replaceAll('|', '/');
    if (!existsSync(p)) { lines.push(`| ${a.path} | ${String(a.sha256 || '').slice(0, 12)} | - | 缺失 | ${src} |`); missing++; continue; }
    const h = sha256(p);
    const verdict = h === String(a.sha256 || '').toLowerCase() ? 'OK' : 'DRIFT';
    if (verdict === 'OK') ok++; else drift++;
    lines.push(`| ${a.path} | ${String(a.sha256 || '').slice(0, 12)} | ${h.slice(0, 12)} | ${verdict} | ${src} |`);
  }
  lines.push('', `- 合计：OK=${ok}  DRIFT=${drift}  缺失=${missing}`, '');
  lines.push('> DRIFT = 本仓文件在 derived-assets.json 登记之后又被改过（本仓改动，非上游变动）。这会让「上游改了还是本仓改了」无法区分，必须在 CHANGELOG-LOCAL.md 记录并更新登记 hash。', '');
  const out = join(WATCH_DIR, `verify-${stamp()}.md`);
  writeFileSync(out, lines.join('\n') + '\n');
  console.log(`[verify] OK=${ok} DRIFT=${drift} 缺失=${missing} report=${out}`);
  process.exit(0);
}

if (cmd !== 'scan') { console.error('usage: scan [--no-fetch] | verify | baseline <id> [sha] | decision <id>'); process.exit(2); }

if (!existsSync(WATCH_DIR)) mkdirSync(WATCH_DIR, { recursive: true });
const rows = [];
const issues = [];
for (const s of cfg.sources) {
  if (!s.localClone) {
    rows.push({ ...s, status: 'NO_CLONE', head: '-', behind: '-', commits: [] });
    continue;
  }
  if (!existsSync(s.localClone)) {
    issues.push(`${s.id}: localClone 不存在 ${s.localClone}`);
    rows.push({ ...s, status: 'MISSING', head: '-', behind: '-', commits: [] });
    continue;
  }
  let fetchNote = '';
  if (!noFetch) {
    const f = gitTry(['fetch', '--quiet', '--no-tags', 'origin', s.branch], s.localClone);
    if (f === null) fetchNote = 'fetch 失败(离线?)';
  }
  let head, behind = '-', behindN = null;
  try {
    head = git(['rev-parse', '--short', 'HEAD'], s.localClone);
  } catch { issues.push(`${s.id}: 无法读取 HEAD`); rows.push({ ...s, status: 'BAD_GIT', head: '-', behind: '-', commits: [] }); continue; }
  const up = gitTry(['rev-parse', '--short', '@{u}'], s.localClone);
  if (up) {
    const n = gitTry(['rev-list', '--count', `HEAD..@{u}`], s.localClone);
    if (n) { behindN = Number(n) || 0; behind = behindN > 0 ? `落后远端 ${behindN}` : '与远端同步'; }
  }
  let commits = [];
  if (s.baselineSha) {
    const log = gitTry(['log', `${s.baselineSha}..HEAD`, '--date=short', '--pretty=format:%h|%ad|%s', '--', ...s.watchFiles], s.localClone);
    if (log && log.length) commits = log.split('\n').map(l => {
      const [h, d, ...rest] = l.split('|');
      return { h, d, s: rest.join(' / ') };
    });
  }
  const status = commits.length ? 'CHANGED' : (fetchNote ? 'FETCH_WARN' : 'CLEAN');
  rows.push({ ...s, status, head, behind, behindN, commits, fetchNote });
}

const md = [];
md.push('# 上游变动观察报告', '', `- 生成时间：${humanNow()}`, `- 模式：${noFetch ? '仅本地 clone（未 fetch）' : '先 fetch 再比对'}`, '');
md.push('## 结论摘要', '', '| 层级 | 源 | 状态 | 基线→HEAD | 远端 | watchFiles 新提交 |', '|---|---|---|---|---|---|');
for (const r of rows) {
  md.push(`| ${r.tier} | ${r.name} | ${r.status}${r.fetchNote ? '(' + r.fetchNote + ')' : ''} | ${r.baselineSha || '-'} → ${r.head} | ${r.behind} | ${r.commits.length} |`);
}
md.push('', '## P0 已派生代码：需要逐条判定', '');
for (const r of rows.filter(x => x.tier === 'P0')) {
  md.push(`### ${r.name}`, '');
  md.push(`- 本仓派生：${r.derivedFiles.join('、') || '(无)'}`);
  md.push(`- 上游关注：${r.watchFiles.join('、') || '(无)'}`);
  if (r.commits.length) {
    md.push('', '| commit | 日期 | 摘要 |', '|---|---|---|');
    for (const c of r.commits) md.push(`| ${c.h} | ${c.d} | ${c.s} |`);
  } else md.push('', '- watchFiles 自基线以来无新提交');
  md.push('');
}
md.push('## P1 活跃创新源：看新功能/bug 修复', '');
for (const r of rows.filter(x => x.tier === 'P1')) {
  md.push(`### ${r.name}`, '');
  md.push(`- HEAD ${r.head}，${r.behind}`);
  if (r.commits.length) {
    md.push('', '| commit | 日期 | 摘要 |', '|---|---|---|');
    for (const c of r.commits) md.push(`| ${c.h} | ${c.d} | ${c.s} |`);
  } else md.push('', '- watchFiles 自基线以来无新提交');
  md.push('');
}
md.push('## P2 基线镜像/周边', '', '| 源 | 状态 | HEAD | 远端 |', '|---|---|---|---|');
for (const r of rows.filter(x => x.tier === 'P2')) md.push(`| ${r.name} | ${r.status} | ${r.head} | ${r.behind} |`);
if (issues.length) { md.push('', '## 取证问题', ''); for (const i of issues) md.push(`- ${i}`); }
md.push('', '## 下一步', '', '1. P0 有新提交的：对每条跑 `node scripts/watch-upstream.mjs decision <id>` 生成决策记录，逐条填吸收/观察/放弃。', '2. 确认吸收的：按 docs/derived-assets.json 的登记格式补来源/许可/署名，独立重写实现，补测试。', '3. 全部收口后：`node scripts/watch-upstream.mjs baseline <id>` 推进基线，CHANGELOG-LOCAL.md 追加时间戳记录。', '4. 版本锁 1.1.71 不动，改动只进 CHANGELOG-LOCAL.md。', '');

const report = join(WATCH_DIR, `report-${stamp()}.md`);
writeFileSync(report, md.join('\n'));
console.log(`[watch] ${rows.length} sources, changed=${rows.filter(r => r.status === 'CHANGED').length}, report=${report}`);
for (const r of rows.filter(x => x.status === 'CHANGED')) console.log(`  CHANGED ${r.tier} ${r.id}: ${r.commits.length} commit(s) in watchFiles`);
for (const i of issues) console.log(`  ISSUE ${i}`);
