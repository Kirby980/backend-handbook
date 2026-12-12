#!/usr/bin/env node
/**
 * 将每个专题目录编译为一册 PDF。
 *
 * 设计约束：只读 Markdown 源文件，不修改任何原文；所有排版、公式、图表、
 * 链接重写都只发生在内存中的 HTML 里。
 *
 * 用法：
 *   node tools/pdf/build.mjs                  # 编译全部专题
 *   node tools/pdf/build.mjs backend mysql    # 只编译指定专题
 *   node tools/pdf/build.mjs --list           # 列出可编译专题
 *   node tools/pdf/build.mjs --out pdf --keep-html
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Marked } from 'marked';
import hljs from 'highlight.js';
import katex from 'katex';
import puppeteer from 'puppeteer-core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BUILD_ROOT = path.join(__dirname, '.build');
const DEFAULT_OUT = path.join(REPO_ROOT, 'pdf');
const EXCLUDED_TOP_DIRS = new Set(['.git', 'node_modules', 'pdf', 'tools']);

const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const opts = { topics: [], out: DEFAULT_OUT, keepHtml: false, list: false, chrome: process.env.CHROME_PATH || '' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--list' || arg === '-l') opts.list = true;
    else if (arg === '--keep-html') opts.keepHtml = true;
    else if (arg === '--out' || arg === '-o') opts.out = path.resolve(process.cwd(), argv[++i]);
    else if (arg === '--chrome') opts.chrome = argv[++i];
    else if (arg === '--help' || arg === '-h') { printHelp(); process.exit(0); }
    else if (arg.startsWith('-')) { console.error(`未知参数：${arg}`); printHelp(); process.exit(2); }
    else opts.topics.push(arg.replace(/\/+$/, ''));
  }
  return opts;
}

function printHelp() {
  console.log(`用法：node tools/pdf/build.mjs [专题...] [选项]

专题名就是仓库根目录下的目录名，例如 backend、golang、mysql。

选项：
  --list, -l       只列出可编译的专题
  --out, -o <dir>  PDF 输出目录（默认：<仓库>/pdf）
  --keep-html      保留中间 HTML（默认构建完成后删除）
  --chrome <path>  指定 Chrome/Chromium 可执行文件
  --help, -h       显示本帮助
`);
}

// ---------------------------------------------------------------------------
// 通用工具
// ---------------------------------------------------------------------------
function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function plainText(value) {
  return String(value)
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/[`*_~]/g, '')
    .trim();
}

function slugify(value) {
  return plainText(value)
    .toLowerCase()
    .replace(/[^\p{Letter}\p{Number}]+/gu, '-')
    .replace(/^-+|-+$/g, '') || 'section';
}

function extractH1(markdown) {
  const match = /^#\s+(.+?)\s*$/m.exec(markdown);
  return match ? plainText(match[1]) : '';
}

function cleanTitle(title) {
  return title.replace(/\s*[·|]\s*总目录\s*$/, '').trim();
}

function naturalCompare(a, b) {
  return collator.compare(a, b);
}

async function exists(target) {
  try { await fsp.access(target); return true; } catch { return false; }
}

async function hasMarkdown(dir) {
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return false; }
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) return true;
    if (entry.isDirectory() && (await hasMarkdown(full))) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// 目录与专题发现
// ---------------------------------------------------------------------------
async function discoverTopics() {
  const entries = await fsp.readdir(REPO_ROOT, { withFileTypes: true });
  const topics = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || EXCLUDED_TOP_DIRS.has(entry.name)) continue;
    if (await hasMarkdown(path.join(REPO_ROOT, entry.name))) topics.push(entry.name);
  }
  return topics.sort(naturalCompare);
}

async function parseTopicLabels() {
  const labels = new Map();
  const readmePath = path.join(REPO_ROOT, 'README.md');
  if (!(await exists(readmePath))) return labels;
  const readme = await fsp.readFile(readmePath, 'utf8');
  const row = /\|\s*([^|]+?)\s*\|\s*\d+\s*\|[^|]*\|[^|]*\|\s*\[[^\]]*\]\(\.\/([^/)]+)\/INDEX\.md\)/g;
  let match;
  while ((match = row.exec(readme)) !== null) {
    const label = plainText(match[1]).replace(/^[^\p{Letter}\p{Number}]+/u, '').trim();
    if (label) labels.set(match[2], label);
  }
  return labels;
}

function parseGitInfo() {
  const info = { remote: '', branch: 'main' };
  try {
    info.branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim() || 'main';
  } catch { /* 忽略：非 git 环境 */ }
  try {
    const remote = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
    const match = /github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?$/.exec(remote);
    if (match) info.remote = `https://github.com/${match[1]}/${match[2]}`;
  } catch { /* 忽略 */ }
  return info;
}

// ---------------------------------------------------------------------------
// 收集专题下的全部 Markdown，并决定阅读顺序
// ---------------------------------------------------------------------------
async function collectUnit(topic) {
  const unitRoot = path.join(REPO_ROOT, topic);
  const docs = [];
  const items = [];
  const contentCache = new Map();

  async function walk(dir, depth) {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    const mdNames = entries
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.md'))
      .map((entry) => entry.name);
    const dirNames = entries
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules')
      .map((entry) => entry.name);

    let indexText = '';
    if (mdNames.includes('INDEX.md')) indexText = await fsp.readFile(path.join(dir, 'INDEX.md'), 'utf8');

    let group = '';
    if (depth > 0) {
      const indexTitle = extractH1(indexText);
      if (indexTitle) {
        group = cleanTitle(indexTitle);
        items.push({ kind: 'group', label: group, depth });
      }
    }

    const first = mdNames.includes('INDEX.md') ? ['INDEX.md'] : [];
    const last = ['ROADMAP.md', 'QUIZ.md'].filter((name) => mdNames.includes(name));
    const middle = mdNames
      .filter((name) => !['INDEX.md', 'ROADMAP.md', 'QUIZ.md'].includes(name))
      .sort(naturalCompare);
    const orderedFiles = [...first, ...middle, ...last];

    for (const name of orderedFiles) {
      const abs = path.join(dir, name);
      const content = await fsp.readFile(abs, 'utf8');
      contentCache.set(abs, content);
      const doc = {
        kind: 'doc',
        abs,
        rel: path.relative(REPO_ROOT, abs),
        group,
        title: cleanTitle(extractH1(content) || path.basename(name, '.md')),
        content,
      };
      docs.push(doc);
      items.push(doc);
    }

    const referenced = (name) => {
      const at = indexText.indexOf(`${name}/`);
      return at < 0 ? Number.MAX_SAFE_INTEGER : at;
    };
    const subdirs = dirNames
      .filter((name) => name !== 'libraries' || depth === 0)
      .sort((a, b) => referenced(a) - referenced(b) || naturalCompare(a, b));

    for (const name of subdirs) {
      const full = path.join(dir, name);
      if (await hasMarkdown(full)) await walk(full, depth + 1);
    }
  }

  await walk(unitRoot, 0);
  docs.forEach((doc, index) => { doc.id = `doc-${index + 1}`; doc.number = index + 1; });

  const indexDoc = docs.find((doc) => path.basename(doc.abs) === 'INDEX.md');
  const indexTitle = indexDoc ? extractH1(indexDoc.content) : '';
  const mermaidCount = docs.reduce((sum, doc) => sum + (doc.content.match(/^```mermaid\s*$/gm) || []).length, 0);
  const charCount = docs.reduce((sum, doc) => sum + doc.content.replace(/\s+/g, '').length, 0);

  return { topic, root: unitRoot, docs, items, indexTitle, mermaidCount, charCount, contentCache };
}

// ---------------------------------------------------------------------------
// Markdown -> HTML
// ---------------------------------------------------------------------------
const KATEX_OPTIONS = { throwOnError: false, strict: 'ignore', trust: false, output: 'html' };

function renderMath(tex, displayMode) {
  return wrapCjk(katex.renderToString(tex, { ...KATEX_OPTIONS, displayMode }));
}

const displayMathExtension = {
  name: 'displayMath',
  level: 'block',
  start(src) {
    const at = src.indexOf('$$');
    return at < 0 ? undefined : at;
  },
  tokenizer(src) {
    const match = /^\$\$[ \t]*\n?([\s\S]+?)\n?\$\$[ \t]*(?:\n+|$)/.exec(src);
    if (!match) return undefined;
    return { type: 'displayMath', raw: match[0], text: match[1] };
  },
  renderer(token) {
    return `<div class="math-display">${renderMath(token.text, true)}</div>`;
  },
};

const inlineMathExtension = {
  name: 'inlineMath',
  level: 'inline',
  start(src) {
    const at = src.indexOf('$');
    return at < 0 ? undefined : at;
  },
  tokenizer(src) {
    const block = /^\$\$([^\n]+?)\$\$/.exec(src);
    if (block) return { type: 'inlineMath', raw: block[0], text: block[1], display: true };
    const match = /^\$([^\n$]+?)\$/.exec(src);
    if (!match) return undefined;
    const tex = match[1];
    // 中文资料里 $ 常用于美元金额（如 $0.5 / $1M）。只有出现 LaTeX 常见记号时才按公式解析。
    if (!/[\\^_{}]/.test(tex)) return undefined;
    try {
      katex.renderToString(tex, { ...KATEX_OPTIONS, throwOnError: true, displayMode: false });
    } catch {
      return undefined;
    }
    return { type: 'inlineMath', raw: match[0], text: tex, display: false };
  },
  renderer(token) {
    return renderMath(token.text, Boolean(token.display));
  },
};

const LANG_ALIASES = new Map([
  ['js', 'javascript'], ['ts', 'typescript'], ['sh', 'bash'], ['shell', 'bash'], ['zsh', 'bash'],
  ['yml', 'yaml'], ['docker', 'dockerfile'], ['asm', 'x86asm'], ['proto', 'protobuf'],
  ['text', ''], ['txt', ''], ['promql', ''], ['redis', ''], ['output', ''], ['log', ''],
]);

function wrapCjk(html) {
  return html
    .split(/(<[^>]*>)/)
    .map((part, index) => (index % 2 === 1
      ? part
      : part.replace(/[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]+/g, '<span class="cjk">$&</span>')))
    .join('');
}

function highlightCode(code, info) {
  const lang = String(info || '').trim().split(/\s+/)[0].toLowerCase();
  const resolved = LANG_ALIASES.has(lang) ? LANG_ALIASES.get(lang) : lang;
  if (resolved && hljs.getLanguage(resolved)) {
    try {
      return wrapCjk(hljs.highlight(code, { language: resolved, ignoreIllegals: true }).value);
    } catch { /* 退回纯文本 */ }
  }
  return wrapCjk(escapeHtml(code));
}

function buildMarked(context) {
  const marked = new Marked({ gfm: true, breaks: true });
  marked.use({ extensions: [displayMathExtension, inlineMathExtension] });

  const renderer = {
    heading(text, level, raw) {
      const doc = context.currentDoc;
      const base = `${doc.id}--${slugify(raw)}`;
      let id = base;
      let suffix = 2;
      while (doc.headingIds.has(id)) id = `${base}-${suffix++}`;
      doc.headingIds.add(id);
      return `<h${level} id="${id}">${text}</h${level}>\n`;
    },
    code(code, info) {
      const lang = String(info || '').trim().split(/\s+/)[0].toLowerCase();
      if (lang === 'mermaid') {
        return `<div class="mermaid" data-src="${escapeHtml(code)}">${escapeHtml(code)}</div>\n`;
      }
      return `<pre class="code-block"><code class="hljs">${highlightCode(code, info)}</code></pre>\n`;
    },
    codespan(text) {
      return `<code>${wrapCjk(text)}</code>`;
    },
    link(href, title, text) {
      const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
      if (!href) return text;
      if (href.startsWith('#')) {
        return `<a href="#${context.currentDoc.id}"${titleAttr}>${text}</a>`;
      }
      if (/^(https?:|mailto:|tel:)/i.test(href)) {
        return `<a href="${escapeHtml(href)}"${titleAttr}>${text}</a>`;
      }
      if (/\.md(?:#.*)?$/i.test(href)) {
        const [filePart] = href.split('#');
        let decoded = filePart;
        try { decoded = decodeURIComponent(filePart); } catch { /* 保留原样 */ }
        const targetAbs = path.resolve(path.dirname(context.currentDoc.abs), decoded);
        const targetDoc = context.docByPath.get(targetAbs);
        if (targetDoc) return `<a href="#${targetDoc.id}"${titleAttr}>${text}</a>`;
        const repoPath = path.relative(REPO_ROOT, targetAbs);
        if (context.git.remote && !repoPath.startsWith('..')) {
          const url = `${context.git.remote}/blob/${context.git.branch}/${repoPath.split(path.sep).map(encodeURIComponent).join('/')}`;
          return `<a href="${escapeHtml(url)}"${titleAttr}>${text}</a>`;
        }
        return `<span class="link-plain">${text}</span>`;
      }
      return `<span class="link-plain">${text}</span>`;
    },
  };

  marked.use({ renderer });
  return marked;
}

// ---------------------------------------------------------------------------
// HTML 模板
// ---------------------------------------------------------------------------
const STYLESHEET = String.raw`
:root {
  --ink: #1f2328;
  --muted: #6a737d;
  --accent: #0b5cad;
  --accent-soft: #e8f1fa;
  --line: #d8dee4;
  --code-bg: #f6f8fa;
}

@font-face {
  font-family: "Handbook Sans";
  src: url("../../fonts/NotoSansSC-Regular.ttf") format("truetype");
  font-style: normal;
  font-weight: 400;
}
@font-face {
  font-family: "Handbook Sans";
  src: url("../../fonts/NotoSansSC-Bold.ttf") format("truetype");
  font-style: normal;
  font-weight: 700;
}

@page {
  size: A4;
  margin: 20mm 16mm 18mm;
}

html {
  -webkit-print-color-adjust: exact;
  print-color-adjust: exact;
}

body {
  margin: 0;
  color: var(--ink);
  font-family: "Handbook Sans", "Noto Sans CJK SC", "Noto Sans SC", "Source Han Sans SC", "PingFang SC", sans-serif;
  font-size: 10.2pt;
  line-height: 1.78;
  text-align: justify;
}

a { color: var(--accent); text-decoration: none; }
.link-plain { color: inherit; }
p { margin: 2.4mm 0; orphans: 2; widows: 2; }
strong { font-weight: 700; }
hr { border: none; border-top: 0.5pt solid var(--line); margin: 6mm 0; }

/* 封面 */
.cover {
  break-after: page;
  min-height: 226mm;
  display: flex;
  flex-direction: column;
  justify-content: center;
  padding: 0 3mm;
}
.cover .kicker {
  font-size: 8.5pt;
  letter-spacing: 0.22em;
  font-weight: 700;
  color: var(--accent);
  text-transform: uppercase;
}
.cover h1 {
  font-size: 31pt;
  line-height: 1.28;
  margin: 9mm 0 4mm;
  border: none;
  padding: 0;
  letter-spacing: 0.01em;
}
.cover .subtitle {
  font-size: 13pt;
  color: var(--muted);
  margin: 0;
}
.cover .rule {
  width: 34mm;
  height: 2.4pt;
  background: var(--accent);
  margin: 9mm 0 10mm;
}
.cover .meta {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6mm 12mm;
  max-width: 120mm;
  font-size: 9.5pt;
}
.cover .meta div { border-top: 0.6pt solid var(--line); padding-top: 2.2mm; }
.cover dt { color: var(--muted); font-size: 8.3pt; margin: 0; }
.cover dd { margin: 1mm 0 0; font-weight: 600; }
.cover .note { margin-top: 18mm; font-size: 8.3pt; color: var(--muted); }

/* 目录 */
.toc { padding-top: 2mm; }
.toc h1 {
  font-size: 21pt;
  margin: 0 0 8mm;
  padding-bottom: 3mm;
  border-bottom: 2pt solid var(--accent);
}
.toc ol { list-style: none; margin: 0; padding: 0; }
.toc .group {
  margin: 7mm 0 2.5mm;
  font-size: 11.5pt;
  font-weight: 700;
  color: var(--accent);
  border-bottom: 0.6pt solid var(--accent-soft);
  padding-bottom: 1.5mm;
}
.toc .group:first-child { margin-top: 0; }
.toc .entry {
  display: flex;
  gap: 3.5mm;
  padding: 1.5mm 0;
  border-bottom: 0.4pt dotted #c9d1d9;
  font-size: 9.8pt;
  line-height: 1.6;
  break-inside: avoid;
}
.toc .idx {
  min-width: 7mm;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}
.toc a { color: var(--ink); }

/* 正文 */
.doc { break-before: page; }
.doc-kicker {
  font-size: 8.2pt;
  letter-spacing: 0.08em;
  color: var(--muted);
  margin: 0 0 2.5mm;
}
.doc > h1 {
  font-size: 20pt;
  line-height: 1.42;
  margin: 0 0 7mm;
  padding-bottom: 3mm;
  border-bottom: 2pt solid var(--accent);
}
h1 { font-size: 20pt; line-height: 1.42; }
h2 {
  font-size: 14pt;
  line-height: 1.5;
  margin: 8mm 0 3mm;
  padding-left: 3mm;
  border-left: 3.2pt solid var(--accent);
  break-after: avoid;
}
h3 {
  font-size: 11.6pt;
  margin: 6mm 0 2mm;
  break-after: avoid;
}
h4, h5, h6 {
  font-size: 10.4pt;
  margin: 4mm 0 1.5mm;
  break-after: avoid;
}
ul, ol { margin: 2.4mm 0; padding-left: 6.5mm; }
li { margin: 0.9mm 0; }
li > p { margin: 1mm 0; }
blockquote {
  margin: 3mm 0;
  padding: 2.2mm 4mm;
  border-left: 2.6pt solid #9ec5e8;
  background: #f5f9fe;
  color: #38414d;
}
blockquote p { margin: 1mm 0; }

pre.code-block {
  background: var(--code-bg);
  border: 0.5pt solid var(--line);
  border-radius: 1.2mm;
  padding: 3mm 3.5mm;
  margin: 3mm 0;
  font-size: 7.9pt;
  line-height: 1.52;
  white-space: pre-wrap;
  word-break: break-word;
  overflow-wrap: anywhere;
}
pre.code-block code {
  font-family: "Liberation Mono", "Noto Sans Mono", monospace;
  background: none;
  padding: 0;
  font-size: inherit;
}
code {
  font-family: "Liberation Mono", "Noto Sans Mono", monospace;
  font-size: 0.88em;
  background: #eef1f4;
  padding: 0 0.9mm;
  border-radius: 0.8mm;
}
.cjk {
  font-family: "Handbook Sans", "Noto Sans CJK SC", sans-serif;
}

table {
  width: 100%;
  border-collapse: collapse;
  margin: 3mm 0;
  font-size: 8.5pt;
  line-height: 1.55;
  text-align: left;
}
th, td {
  border: 0.5pt solid #c9d1d9;
  padding: 1.6mm 2mm;
  vertical-align: top;
  word-break: normal;
  overflow-wrap: break-word;
}
th { background: #eef2f6; font-weight: 700; }
thead { display: table-header-group; }
tr { break-inside: avoid; }

details {
  margin: 3mm 0;
  padding: 2.4mm 3.4mm;
  border: 0.5pt dashed #b6c2cf;
  background: #fafbfc;
  break-inside: avoid;
}
details > summary {
  font-weight: 700;
  color: var(--accent);
  list-style: none;
}
details > summary::-webkit-details-marker { display: none; }
details[open] > summary { margin-bottom: 1.5mm; }

img { max-width: 100%; }

.mermaid {
  margin: 4mm 0;
  text-align: center;
  break-inside: avoid;
}
.mermaid svg {
  display: block;
  margin: 0 auto;
  max-width: 100% !important;
  max-height: 236mm !important;
  width: 100% !important;
  height: auto !important;
}
.mermaid-fallback {
  text-align: left;
  background: #fff8f0;
  border: 0.5pt solid #e3b341;
  border-radius: 1.2mm;
  padding: 2.5mm 3mm;
  font-size: 7.6pt;
  white-space: pre-wrap;
}

.math-display { margin: 2.5mm 0; }
.katex-display { margin: 0 !important; }
.katex { font-size: 1.03em; }

main { display: block; }
`;

function buildHeaderFooter(volumeName) {
  const font = `font-family:'Liberation Sans',Arial,sans-serif;font-size:8px;color:#8b949e;`;
  const headerTemplate = `<div style="${font}width:100%;padding:0 16mm;display:flex;justify-content:space-between;align-items:center;">
    <span>${escapeHtml(volumeName)}</span><span>OfferPilot · Backend Handbook</span>
  </div>`;
  const footerTemplate = `<div style="${font}width:100%;text-align:center;">
    <span class="pageNumber"></span> / <span class="totalPages"></span>
  </div>`;
  return { headerTemplate, footerTemplate };
}

function formatDate() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function makeVolume(unit, kind, topicLabel) {
  const auxFile = kind === 'roadmap' ? 'ROADMAP.md' : 'QUIZ.md';
  const filter = kind === 'main'
    ? (doc) => !['ROADMAP.md', 'QUIZ.md'].includes(path.basename(doc.abs))
    : (doc) => path.basename(doc.abs) === auxFile;

  const docs = unit.docs
    .filter(filter)
    .map((doc, index) => ({ ...doc, number: index + 1 }));
  if (!docs.length) return null;

  const items = [];
  let group = '';
  for (const doc of docs) {
    if (doc.group !== group) {
      if (doc.group) items.push({ kind: 'group', label: doc.group });
      group = doc.group;
    }
    items.push(doc);
  }

  const meta = {
    main: { suffix: '', title: topicLabel, subtitle: '后端工程师深度课程 · 中文知识库', volumeLabel: '主册' },
    roadmap: { suffix: '-roadmap', title: `${topicLabel} · 路线图`, subtitle: '学习路线与知识地图', volumeLabel: '路线图' },
    quiz: { suffix: '-quiz', title: `${topicLabel} · 自测题库`, subtitle: '自测题与参考答案', volumeLabel: '自测题库' },
  }[kind];

  return {
    kind,
    topic: unit.topic,
    docs,
    items,
    title: meta.title,
    subtitle: meta.subtitle,
    volumeLabel: meta.volumeLabel,
    fileBase: `${unit.topic}${meta.suffix}`,
    charCount: docs.reduce((sum, doc) => sum + doc.content.replace(/\s+/g, '').length, 0),
  };
}

function renderVolumeHtml(volume, git) {
  const context = {
    currentDoc: null,
    docByPath: new Map(volume.docs.map((doc) => [doc.abs, doc])),
    git,
  };
  const marked = buildMarked(context);

  const sections = volume.docs.map((doc) => {
    context.currentDoc = doc;
    doc.headingIds = new Set();
    let body = marked.parse(doc.content);
    body = body.replace(/<details(\s|>)/g, '<details open$1');
    const kicker = `<div class="doc-kicker">第 ${String(doc.number).padStart(2, '0')} / ${String(volume.docs.length).padStart(2, '0')} 篇${doc.group ? ` · ${escapeHtml(doc.group)}` : ''}</div>`;
    return `<section class="doc" id="${doc.id}">\n${kicker}\n${body}\n</section>`;
  }).join('\n');

  const toc = volume.items.map((item) => {
    if (item.kind === 'group') {
      return `<li class="group">${escapeHtml(item.label)}</li>`;
    }
    return `<li class="entry"><span class="idx">${String(item.number).padStart(2, '0')}</span><a href="#${item.id}">${escapeHtml(item.title)}</a></li>`;
  }).join('\n');

  const wan = (volume.charCount / 10000).toFixed(1);
  const documentTitle = `${volume.title} · OfferPilot 后端知识库`;

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>${escapeHtml(documentTitle)}</title>
<link rel="stylesheet" href="${pathToFileURL(path.join(__dirname, 'node_modules', 'katex', 'dist', 'katex.min.css')).href}">
<link rel="stylesheet" href="${pathToFileURL(path.join(__dirname, 'node_modules', 'highlight.js', 'styles', 'github.css')).href}">
<style>${STYLESHEET}</style>
</head>
<body>
<main>
  <section class="cover">
    <div class="kicker">OfferPilot · Backend Handbook</div>
    <h1>${escapeHtml(volume.title)}</h1>
    <p class="subtitle">${escapeHtml(volume.subtitle)}</p>
    <div class="rule"></div>
    <dl class="meta">
      <div><dt>卷别</dt><dd>${escapeHtml(volume.volumeLabel)}</dd></div>
      <div><dt>篇目</dt><dd>${volume.docs.length} 篇</dd></div>
      <div><dt>规模</dt><dd>约 ${wan} 万字</dd></div>
      <div><dt>生成日期</dt><dd>${formatDate()}</dd></div>
    </dl>
    <p class="note">本文档由仓库 Markdown 原文直接排版生成，未改动任何内容；内容基准日期以各专题 INDEX.md 标注为准。</p>
  </section>

  <nav class="toc">
    <h1>目录</h1>
    <ol>
${toc}
    </ol>
  </nav>

${sections}
</main>
<script src="${pathToFileURL(path.join(__dirname, 'node_modules', 'mermaid', 'dist', 'mermaid.min.js')).href}"></script>
</body>
</html>
`;
}

// ---------------------------------------------------------------------------
// 浏览器渲染
// ---------------------------------------------------------------------------
function findChrome(explicit) {
  const candidates = [
    explicit,
    process.env.CHROME_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/opt/google/chrome/chrome',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  ].filter(Boolean);
  return candidates.find((candidate) => fs.existsSync(candidate));
}

async function launchBrowser(chromePath) {
  return puppeteer.launch({
    executablePath: chromePath,
    headless: true,
    protocolTimeout: 15 * 60 * 1000,
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--allow-file-access-from-files',
      '--font-render-hinting=none',
      '--disable-lcd-text',
    ],
  });
}

async function renderVolumePdf(volume, git, browser, opts) {
  const buildDir = path.join(BUILD_ROOT, volume.fileBase);
  await fsp.mkdir(buildDir, { recursive: true });
  const htmlPath = path.join(buildDir, 'index.html');
  await fsp.writeFile(htmlPath, renderVolumeHtml(volume, git), 'utf8');

  const page = await browser.newPage();
  const mermaidFailures = [];
  try {
    page.setDefaultTimeout(0);
    await page.setViewport({ width: 1280, height: 1800, deviceScaleFactor: 1 });
    await page.goto(pathToFileURL(htmlPath).href, { waitUntil: 'load', timeout: 0 });
    await page.evaluate(() => document.fonts.ready);
    await page.evaluate(() => {
      document.querySelectorAll('details').forEach((node) => { node.open = true; });
    });

    const failures = await page.evaluate(async () => {
      const failed = [];
      if (!window.mermaid) return [{ message: 'mermaid 脚本未加载', source: '' }];
      window.mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'loose',
        theme: 'neutral',
        fontFamily: '"Handbook Sans", "Noto Sans CJK SC", "Noto Sans SC", sans-serif',
        flowchart: { htmlLabels: true, useMaxWidth: true, curve: 'basis' },
        sequence: { useMaxWidth: true },
        gantt: { useMaxWidth: true },
        er: { useMaxWidth: true },
        class: { useMaxWidth: true },
        state: { useMaxWidth: true },
      });
      const nodes = Array.from(document.querySelectorAll('.mermaid'));

      // 原始图表里存在少量旧语法（未加引号的特殊字符标签、序列图消息中的分号等）。
      // 这里只在首次渲染失败后做最小限度的“渲染修复”，Markdown 源文件保持不变。
      const repair = (source) => {
        const quote = (text, force) => {
          const value = text.trim();
          if (!value || /^".*"$/.test(value)) return null;
          if (!force && !/[()[\]{}@|\\]|\.\.\./.test(value)) return null;
          return `"${value.replace(/"/g, '&quot;')}"`;
        };
        const lines = source.split('\n');
        const isSequence = /^\s*sequenceDiagram\b/.test(lines[0] || '');
        return lines.map((line) => {
          if (/^\s*(style|classDef|class|linkStyle|click|%%)\b/.test(line)) return line;
          if (isSequence) {
            const at = line.indexOf(':');
            return at < 0 ? line : line.slice(0, at + 1) + line.slice(at + 1).replace(/;/g, '；');
          }
          line = line.replace(/\|((?:\\.|[^|\\\n])+)\|/g, (match, label) => {
            const quoted = quote(label, false);
            return quoted ? `|${quoted}|` : match;
          });
          line = line.replace(/-\.(.*?)\.->/g, (match, label) => {
            const quoted = quote(label, true);
            return quoted ? `-.${quoted}.->` : match;
          });
          line = line.replace(/([A-Za-z0-9_]+)\[([^\]\n]+)\]/g, (match, id, label) => {
            const quoted = quote(label, false);
            return quoted ? `${id}[${quoted}]` : match;
          });
          line = line.replace(/([A-Za-z0-9_]+)\{([^}\n]+)\}/g, (match, id, label) => {
            const quoted = quote(label, false);
            return quoted ? `${id}{${quoted}}` : match;
          });
          line = line.replace(/([A-Za-z0-9_]+)\(([^()\n]+)\)/g, (match, id, label) => {
            const quoted = quote(label, false);
            return quoted ? `${id}(${quoted})` : match;
          });
          return line;
        }).join('\n');
      };

      const renderInto = async (node, source) => {
        node.removeAttribute('data-processed');
        node.textContent = source;
        await window.mermaid.run({ nodes: [node] });
        const svg = node.querySelector('svg');
        const errorNode = svg && svg.querySelector('.error-icon, .error-text');
        if (errorNode) {
          const detail = (errorNode.textContent || '').trim();
          throw new Error(detail || 'mermaid 返回错误图');
        }
      };

      for (const node of nodes) {
        const source = node.getAttribute('data-src') || node.textContent || '';
        try {
          await renderInto(node, source);
        } catch (firstError) {
          try {
            await renderInto(node, repair(source));
          } catch (secondError) {
            failed.push({ message: String((secondError && secondError.message) || secondError), source: source.slice(0, 200) });
            const fallback = document.createElement('pre');
            fallback.className = 'mermaid-fallback';
            fallback.textContent = source;
            node.replaceWith(fallback);
          }
        }
      }
      return failed;
    });
    mermaidFailures.push(...failures);

    await fsp.mkdir(opts.out, { recursive: true });
    const pdfPath = path.join(opts.out, `${volume.fileBase}.pdf`);
    const { headerTemplate, footerTemplate } = buildHeaderFooter(volume.fileBase);
    await page.pdf({
      path: pdfPath,
      format: 'A4',
      printBackground: true,
      preferCSSPageSize: true,
      displayHeaderFooter: true,
      headerTemplate,
      footerTemplate,
      margin: { top: '20mm', right: '16mm', bottom: '18mm', left: '16mm' },
      outline: true,
      tagged: true,
      timeout: 0,
    });
    return { pdfPath, mermaidFailures };
  } finally {
    await page.close();
    if (!opts.keepHtml) await fsp.rm(buildDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
function pdfPageCount(file) {
  try {
    const output = execFileSync('pdfinfo', [file], { encoding: 'utf8' });
    const match = /^Pages:\s+(\d+)/m.exec(output);
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

function formatBytes(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const allTopics = await discoverTopics();
  if (!allTopics.length) {
    console.error('没有找到任何包含 Markdown 的专题目录。');
    process.exit(1);
  }
  if (opts.list) {
    const labels = await parseTopicLabels();
    for (const topic of allTopics) console.log(`${topic}\t${labels.get(topic) || ''}`);
    return;
  }

  const topics = opts.topics.length ? opts.topics : allTopics;
  const unknown = topics.filter((topic) => !allTopics.includes(topic));
  if (unknown.length) {
    console.error(`未知专题：${unknown.join(', ')}\n可用专题：${allTopics.join(', ')}`);
    process.exit(2);
  }

  const chromePath = findChrome(opts.chrome);
  if (!chromePath) {
    console.error('未找到 Chrome/Chromium，请用 --chrome 指定可执行文件路径，或设置 CHROME_PATH。');
    process.exit(2);
  }

  const labels = await parseTopicLabels();
  const git = parseGitInfo();
  await fsp.mkdir(opts.out, { recursive: true });

  console.log(`Chrome：${chromePath}`);
  console.log(`输出目录：${opts.out}`);
  console.log(`待编译专题：${topics.join(', ')}\n`);

  const browser = await launchBrowser(chromePath);
  const results = [];
  let failed = 0;

  try {
    for (let index = 0; index < topics.length; index += 1) {
      const topic = topics[index];
      try {
        const unit = await collectUnit(topic);
        const topicLabel = labels.get(topic) || cleanTitle(unit.indexTitle) || topic;
        const volumes = ['main', 'roadmap', 'quiz']
          .map((kind) => makeVolume(unit, kind, topicLabel))
          .filter(Boolean);
        if (!volumes.length) {
          console.log(`[${index + 1}/${topics.length}] ${topic} 跳过（无 Markdown）`);
          continue;
        }
        for (const volume of volumes) {
          const started = Date.now();
          process.stdout.write(`[${index + 1}/${topics.length}] ${volume.fileBase} ... `);
          try {
            const { pdfPath, mermaidFailures } = await renderVolumePdf(volume, git, browser, opts);
            const pages = pdfPageCount(pdfPath);
            const size = formatBytes((await fsp.stat(pdfPath)).size);
            const seconds = ((Date.now() - started) / 1000).toFixed(1);
            console.log(`${volume.docs.length} 篇 / ${pages ?? '?'} 页 / ${size} / ${seconds}s`);
            if (mermaidFailures.length) {
              console.log(`  mermaid 渲染失败 ${mermaidFailures.length} 个：`);
              for (const failure of mermaidFailures.slice(0, 5)) {
                console.log(`  - ${failure.message} :: ${failure.source.replace(/\s+/g, ' ').slice(0, 120)}`);
              }
            }
            results.push({ name: volume.fileBase, pdfPath, pages, size, mermaidFailures: mermaidFailures.length });
          } catch (error) {
            failed += 1;
            console.log('失败');
            console.error(error);
          }
        }
      } catch (error) {
        failed += 1;
        console.log(`${topic} 失败`);
        console.error(error);
      }
    }
  } finally {
    await browser.close();
    if (!opts.keepHtml) await fsp.rm(BUILD_ROOT, { recursive: true, force: true });
  }

  console.log('\n编译完成：');
  for (const result of results) {
    const name = path.basename(result.pdfPath);
    console.log(`  ${name}\t${result.pages ?? '?'} 页\t${result.size}`);
  }
  if (failed) {
    console.error(`\n${failed} 个文件编译失败。`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
