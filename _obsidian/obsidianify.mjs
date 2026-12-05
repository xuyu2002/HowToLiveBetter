// 把 HowToLiveBetter 整理成 Obsidian 知识库形态。可重复执行（幂等）。
// 1) 给 book/*.md 和 docs/*.md 加 frontmatter
// 2) 把正文里的交叉引用改写成 Obsidian 内链
// 3) 生成 MOC 索引页和未处理引用清单
// 不改动正文事实、数字、引用、证据等级、成本标签注释。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BOOK = path.join(ROOT, 'book');
const DOCS = path.join(ROOT, 'docs');
const OUT = path.join(ROOT, '_obsidian');
const COMMIT = '5611283';
const REPO = 'https://github.com/eternity4719/HowToLiveBetter';
const LICENSE = 'CC BY 4.0（正文）；MIT（代码，见 LICENSE-CODE）';
// 生成物的换行符跟随运行平台：Windows 本地是 CRLF，GitHub Actions 的 Linux runner 是 LF。
// 不能硬编码 CRLF——那样在 Linux 上生成的 frontmatter 首行会是「---\r」，校验脚本按整行匹配会失败。
const EOL = process.platform === 'win32' ? '\r\n' : '\n';

if (!fs.existsSync(OUT)) fs.mkdirSync(OUT);

const bookFiles = fs.readdirSync(BOOK).filter(f => /^\d\d-.*\.md$/.test(f)).sort();
const docFiles = fs.readdirSync(DOCS)
  .filter(f => f.endsWith('.md') && f !== '引用对照.md')
  .sort();

// ---------- 读每节的条目标题 ----------
const sections = new Map();
for (const f of bookFiles) {
  const num = Number(f.slice(0, 2));
  const titles = new Map();
  for (const line of fs.readFileSync(path.join(BOOK, f), 'utf8').split(/\r?\n/)) {
    const m = /^### (\d+)\. (.*)$/.exec(line);
    if (m) titles.set(Number(m[1]), m[2].trim());
  }
  sections.set(num, { file: f, base: f.replace(/\.md$/, ''), titles });
}

// ---------- 引用解析 ----------
const SPEC = '[\\d、,\\s]+?(?:(?:到|至)\\s*第?\\s*\\d+)?';
const CROSS_RE = new RegExp(`第\\s*(\\d+)\\s*节第\\s*(${SPEC})\\s*条`, 'g');
const SELF_RE = new RegExp(`第\\s*(${SPEC})\\s*条`, 'g');
const FIELDS = /^- (说人话|收益|备注|成本)：/;
const CROSS_FIELDS = /^- (说人话|收益|备注|成本|来源)：/;
const CITE = /(《[^》]*》|〔[^〕]*〕|\d+\s*号|该(?:解释|意见|办法|规定|条例|通知|法)|[^\s，。；：、（）「」]{0,8}(?:法|条例|办法|规定|准则|细则|公约))$/;

const stats = { cross: 0, self: 0, links: 0, skipped: 0, multi: 0, range: 0, missing: 0 };
const unresolved = [];

const inLink = (line, idx) => line.lastIndexOf('[[', idx) > line.lastIndexOf(']]', idx);
// 已经写成 markdown 链接 [文字](地址) 的保持原样：再套一层内链会把链接结构打坏
const inMarkdownLink = (line, idx) => {
  // 只跳过「引用正好落在 [文字](地址) 的方括号里」的情况。
  // 早先只判断前面出现过 '['，把写在链接后面的引用也一起跳过了：13 节那条备注先给了
  // 一个 docs 链接，后面「防跌倒本身见第 1 节第 13 条」就整段没转，干净上游上会少 4 处内链。
  const open = line.lastIndexOf('[', idx);
  if (open < 0) return false;
  if (open > 0 && line[open - 1] === '[') return false;
  const close = line.indexOf(']', open);
  if (close < 0 || close >= idx) {
    return close > 0 && line[close + 1] === '(';
  }
  return false;
};

function linkifyNumbers(spec, target, selfFile) {
  const file = target ? target.base : selfFile;
  let ok = true;
  const text = spec.replace(/\d+/g, d => {
    const n = Number(d);
    const title = target ? target.titles.get(n) : null;
    if (!title) { ok = false; return d; }
    return `[[${file}#${n}. ${title}|${d}]]`;
  });
  return { text, ok };
}

function rewriteLine(line, ctx) {
  const { cur, isDoc, fileNum, fileName } = ctx;
  const inEntry = !isDoc && cur > 0;
  const allowCross = inEntry ? CROSS_FIELDS.test(line) : true;
  const allowSelf = inEntry ? FIELDS.test(line) : true;
  if (!allowCross && !allowSelf) return line;

  const edits = [];
  const taken = [];
  const self = isDoc ? null : sections.get(fileNum);

  if (allowCross) {
    for (const m of line.matchAll(CROSS_RE)) {
      const start = m.index, end = start + m[0].length;
      if (inLink(line, start) || inMarkdownLink(line, start)) continue;
      const targetNum = Number(m[1]);
      const target = sections.get(targetNum);
      const spec = m[2];
      if (isDoc && !target) continue;

      if (/[到至]/.test(spec)) {
        stats.range++; stats.skipped++;
        unresolved.push({ file: fileName, line: ctx.lineNo, text: m[0], reason: '区间引用（第 X 到 Y 条），无法链到单一条目' });
        taken.push([start, end]); continue;
      }
      if (!target) {
        stats.missing++;
        unresolved.push({ file: fileName, line: ctx.lineNo, text: m[0], reason: `上游没有第 ${targetNum} 节` });
        taken.push([start, end]); continue;
      }
      if (!/^\s*\d+\s*$/.test(spec)) {
        const r = linkifyNumbers(spec, target, null);
        if (!r.ok) {
          stats.missing++;
          unresolved.push({ file: fileName, line: ctx.lineNo, text: m[0], reason: '多号引用中有条号在该节不存在' });
          taken.push([start, end]); continue;
        }
        const specAt = m[0].indexOf(spec);
        edits.push({ start, end, text: m[0].slice(0, specAt) + r.text + m[0].slice(specAt + spec.length) });
        stats.cross++; stats.multi++; stats.links++;
        taken.push([start, end]); continue;
      }

      const n = Number(spec.trim());
      const title = target.titles.get(n);
      if (!title) {
        stats.missing++;
        unresolved.push({ file: fileName, line: ctx.lineNo, text: m[0], reason: `第 ${targetNum} 节没有第 ${n} 条` });
        taken.push([start, end]); continue;
      }
      edits.push({ start, end, text: `[[${target.base}#${n}. ${title}|${m[0]}]]` });
      stats.cross++; stats.links++;
      taken.push([start, end]);
    }
  }

  if (allowSelf && !isDoc && self) {
    for (const m of line.matchAll(SELF_RE)) {
      const start = m.index, end = start + m[0].length;
      if (inLink(line, start) || inMarkdownLink(line, start)) continue;
      if (taken.some(([a, b]) => start < b && end > a)) continue;

      const tailBefore = line.slice(0, start).replace(/\s+$/, '');
      if (CITE.test(tailBefore)) { stats.skipped++; continue; }

      const spec = m[1];
      if (/[到至]/.test(spec)) {
        stats.range++; stats.skipped++;
        unresolved.push({ file: fileName, line: ctx.lineNo, text: m[0], reason: '区间引用（第 X 到 Y 条），无法链到单一条目' });
        continue;
      }
      if (!/^\s*\d+\s*$/.test(spec)) {
        const r = linkifyNumbers(spec, self, self.base);
        if (!r.ok) {
          stats.missing++;
          unresolved.push({ file: fileName, line: ctx.lineNo, text: m[0], reason: '多号引用中有条号在本节不存在（可能是法条）' });
          continue;
        }
        const specAt = m[0].indexOf(spec);
        edits.push({ start, end, text: m[0].slice(0, specAt) + r.text + m[0].slice(specAt + spec.length) });
        stats.self++; stats.multi++; stats.links++;
        continue;
      }
      const n = Number(spec.trim());
      const title = self.titles.get(n);
      if (!title) {
        stats.missing++;
        unresolved.push({ file: fileName, line: ctx.lineNo, text: m[0], reason: `本节只有 ${self.titles.size} 条，没有第 ${n} 条（可能是法条）` });
        continue;
      }
      edits.push({ start, end, text: `[[#${n}. ${title}|${m[0]}]]` });
      stats.self++; stats.links++;
    }
  }

  edits.sort((a, b) => b.start - a.start);
  for (const e of edits) line = line.slice(0, e.start) + e.text + line.slice(e.end);
  return line;
}

// ---------- frontmatter ----------
function frontmatter({ title, kind, section, url }) {
  const lines = [
    '---',
    `title: ${JSON.stringify(title)}`,
    `upstream: ${JSON.stringify('eternity4719/HowToLiveBetter')}`,
    `upstream_commit: ${JSON.stringify(COMMIT)}`,
    `source: ${JSON.stringify(url)}`,
    `license: ${JSON.stringify(LICENSE)}`,
  ];
  if (section) lines.push(`section: ${section}`);
  lines.push('tags:', `  - 高性价比人生指南/${kind}`, '---', '');
  return lines.join(EOL);
}

// ---------- 处理单个文件 ----------
function processFile(filePath, kind, section, url, isDoc) {
  let content = fs.readFileSync(filePath, 'utf8');
  const hasFm = /^---\r?\n/.test(content);

  if (!hasFm) {
    const title = isDoc
      ? path.basename(filePath, '.md')
      : (/^# (.+)$/m.exec(content)?.[1]?.trim() ?? path.basename(filePath, '.md'));
    content = frontmatter({ title, kind, section, url }) + content;
  }

  const pieces = content.split(/(?<=\n)/);
  let cur = 0;
  let lineNo = 0;
  for (let i = 0; i < pieces.length; i++) {
    const raw = pieces[i];
    const nl = raw.endsWith('\r\n') ? '\r\n' : raw.endsWith('\n') ? '\n' : '';
    const line = nl ? raw.slice(0, -nl.length) : raw;
    lineNo++;
    if (!isDoc) {
      const t = /^### (\d+)\. (.*)$/.exec(line);
      if (t) { cur = Number(t[1]); continue; }
    }
    pieces[i] = rewriteLine(line, { cur, isDoc, fileNum: section, fileName: path.basename(filePath), lineNo }) + nl;
  }
  const next = pieces.join('');
  if (next !== fs.readFileSync(filePath, 'utf8')) fs.writeFileSync(filePath, next, 'utf8');
  return !hasFm;
}

// ---------- 主流程 ----------
let fmAdded = 0;
for (const f of bookFiles) {
  const num = Number(f.slice(0, 2));
  const url = `${REPO}/blob/${COMMIT}/book/${f}`;
  if (processFile(path.join(BOOK, f), '章节', num, url, false)) fmAdded++;
}
for (const f of docFiles) {
  const url = `${REPO}/blob/${COMMIT}/docs/${f}`;
  if (processFile(path.join(DOCS, f), '专题', 0, url, true)) fmAdded++;
}

const verifyDir = path.join(DOCS, '核实记录');
const verifyCount = fs.existsSync(verifyDir) ? fs.readdirSync(verifyDir).filter(f => f.endsWith('.md')).length : 0;

// ---------- MOC ----------
const moc = [];
moc.push('---');
moc.push('title: "高性价比人生指南"');
moc.push('aliases:');
moc.push('  - "HowToLiveBetter"');
moc.push(`upstream: ${JSON.stringify('eternity4719/HowToLiveBetter')}`);
moc.push(`upstream_commit: ${JSON.stringify(COMMIT)}`);
moc.push(`license: ${JSON.stringify(LICENSE)}`);
moc.push('tags:');
moc.push('  - 高性价比人生指南/MOC');
moc.push('---');
moc.push('');
moc.push('# 高性价比人生指南');
moc.push('');
moc.push('《高性价比人生指南》：按「花掉什么、换回什么」算账的生活建议合集，每条标注成本、收益与证据等级。');
moc.push('');
moc.push(`- 上游仓库：${REPO}`);
moc.push(`- 本地基线提交：\`${COMMIT}\``);
moc.push(`- 正文许可：${LICENSE}`);
moc.push('- 原书总目录：[[README|README（术语表与完整目录）]]');
moc.push('');
moc.push('## 章节');
moc.push('');
for (const f of bookFiles) {
  const num = Number(f.slice(0, 2));
  const base = f.replace(/\.md$/, '');
  const head = /^# (.+)$/m.exec(fs.readFileSync(path.join(BOOK, f), 'utf8'))?.[1]?.trim() ?? base;
  moc.push(`- [[${base}]]（${sections.get(num).titles.size} 条）`);
}
moc.push('');
moc.push('## 专题长文');
moc.push('');
for (const f of docFiles) {
  moc.push(`- [[${f.replace(/\.md$/, '')}]]`);
}
moc.push('');
moc.push('## 关于审校记录');
moc.push('');
moc.push(`\`docs/核实记录/\`（${verifyCount} 个文件）是原书写作过程中的核实与审校记录，**不是正文**，里面的条号是当时的历史状态。`);
moc.push('为了不让它污染全局搜索和关系图谱，已在 Obsidian 设置里把该目录和 `_obsidian/` 排除；文件仍在磁盘上，需要时可以直接打开。');
moc.push('');
moc.push('`docs/引用对照.md` 是上游 `tools/check-refs.mjs` 生成的引用核对表，属于工具产物；本目录的正文已经把交叉引用改写成内链，该表保留作为改造前的快照。');
moc.push('');
moc.push('自动改造时没能转成内链的引用（只有区间引用「第 X 到 Y 条」这类）单列在 [未处理引用](_obsidian/未处理引用.md) 里，正文保留原文。');
moc.push('');
moc.push('## 更新');
moc.push('');
moc.push('本目录是独立 git 仓库（上游 `eternity4719/HowToLiveBetter`），被所在的 Obsidian 库排除在版本控制之外。');
moc.push('改造由 `_obsidian/obsidianify.mjs` 生成，可重复执行。`_obsidian/` 用 `.git/info/exclude` 本地排除，`git reset --hard` 不会删它，重跑一次就能重建全部改造。拉取上游更新后的完整流程：');
moc.push('');
moc.push('```bash');
moc.push('cd "E:/02-文档/Obsidian/高性价比人生指南"');
moc.push('git fetch origin');
moc.push('git checkout main && git merge --ff-only origin/main');
moc.push('git checkout obsidian');
moc.push('git reset --hard main          # 丢弃本地改造，回到纯净上游');
moc.push('node _obsidian/obsidianify.mjs # 重新生成 frontmatter、内链、本页');
moc.push('git add -A && git commit -m "obsidian: 重建知识库形态"');
moc.push('```');
moc.push('');
moc.push('如果改过笔记想保留，用 `git merge origin/main` 代替 `reset --hard`，冲突处手工处理。');
moc.push('');
fs.writeFileSync(path.join(ROOT, 'HowToLiveBetter.md'), moc.join(EOL) + EOL, 'utf8');

// ---------- 未处理清单 ----------
const byFile = new Map();
for (const u of unresolved) {
  if (!byFile.has(u.file)) byFile.set(u.file, []);
  byFile.get(u.file).push(u);
}
const rep = [];
rep.push('---');
rep.push('title: "未处理的交叉引用"');
rep.push('tags:');
rep.push('  - 高性价比人生指南/元数据');
rep.push('---');
rep.push('');
rep.push('# 未处理的交叉引用');
rep.push('');
rep.push('自动改造时没法安全转成内链的引用，全部保留原文。多号引用（「第 3、10、11 条」）如果每个条号都能定位，已经逐个转成内链，所以不在本表；');
rep.push('本表收录的是：区间引用、目标条目不存在、以及无法判断是条目引用还是法条条款号的情况。');
rep.push('');
for (const [f, list] of byFile) {
  rep.push(`## ${f}（${list.length} 处）`);
  rep.push('');
  for (const u of list) rep.push(`- 第 ${u.line} 行：\`${u.text}\` — ${u.reason}`);
  rep.push('');
}
if (!byFile.size) rep.push('（没有未处理的引用）');
fs.writeFileSync(path.join(OUT, '未处理引用.md'), rep.join(EOL) + EOL, 'utf8');

console.log(JSON.stringify({ fmAdded, ...stats, unresolved: unresolved.length }, null, 2));
