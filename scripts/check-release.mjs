// 发布前检查：拦截个人信息与敏感内容进入仓库。
// 用法：
//   node scripts/check-release.mjs                    检查暂存区内容与文件名（无暂存改动时回退为全部跟踪文件）
//   node scripts/check-release.mjs --message <文件>   检查提交信息文本
//   node scripts/check-release.mjs --history          扫描全部提交的作者、提交者、提交信息与全部文件内容（含二进制）
// 钩子（hooks/ 目录，经 core.hooksPath 启用）在提交前自动调用前两种；GitHub Actions 推送后重跑三种。
//
// 个人专属的禁用词（平台账号名、真名等）不写在本文件里：本文件是公开的，写进来等于公开。
// 它们放在未跟踪的本地文件 scripts/check-release.local.json 里，格式：{"forbidden": ["词1", "词2"]}。
// 没有这个文件时只按下面的通用规则检查。
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

const FORBIDDEN = [
  [/@(gmail|foxmail|126|sina|sohu|hotmail|icloud|outlook|live|qq|yahoo|protonmail)\.com|@163\.com|@proton\.(me|com)/i, '个人邮箱地址'],
  [/\/(?:home|Users)\/[^\s/"'`]+|[A-Z]:\\Users\\/i, '本机用户目录路径'],
  [/\bsk-[A-Za-z0-9_-]{16,}/, '形似 API 密钥的字符串'],
  [/\b(?:gho|ghp|ghu|ghs|github_pat)_[A-Za-z0-9_]{16,}\b/, '形似 GitHub 令牌的字符串'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, '形似私钥的内容'],
  [/\b(?:192\.168|172\.(?:1[6-9]|2\d|3[01])|10)\.\d{1,3}\.\d{1,3}\b/, '内网 IP 地址'],
  [/\b1[3-9]\d{9}\b/, '形似手机号的 11 位号码'],
];
const IMAGE_EXT = /\.(png|jpe?g|webp|gif|ico|bmp|tiff?|avif|heic|svg)$/i;

// 本地禁用词文件：未跟踪，内容可能是任意文字，按字面量逐个查找
const LOCAL_RULES = join(HERE, 'check-release.local.json');
if (existsSync(LOCAL_RULES)) {
  try {
    const { forbidden = [] } = JSON.parse(readFileSync(LOCAL_RULES, 'utf8'));
    for (const word of forbidden) if (typeof word === 'string' && word) FORBIDDEN.push([new RegExp(escapeRe(word), 'i'), '本地禁用词']);
  } catch (err) {
    console.error(`本地禁用词文件格式有误（${LOCAL_RULES}）：${err.message}`);
    process.exit(2);
  }
}
function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

const problems = [];

function scanText(label, text) {
  for (const [re, what] of FORBIDDEN) if (re.test(text)) problems.push(`${label}：疑似${what}（规则 ${re}）`);
}

// git 的 -z 输出按字节分隔，经 latin1 解码切分后再还原为 UTF-8，中文文件名不丢
function pathsFromBytes(out) {
  return out.split('\0').filter(Boolean).map((p) => Buffer.from(p, 'latin1').toString('utf8'));
}

function git(args) {
  return execFileSync('git', args, { encoding: 'latin1', maxBuffer: 1024 * 1024 * 1024 });
}

function inGitRepo() {
  try { git(['rev-parse', '--git-dir']); return true; } catch { return false; }
}

function scanIndex() {
  let files = pathsFromBytes(git(['diff', '--cached', '-z', '--name-only', '--diff-filter=AMR']));
  if (!files.length) files = pathsFromBytes(git(['ls-files', '-z']));
  for (const file of files) {
    scanText(`${file}（文件名）`, file);
    if (IMAGE_EXT.test(file) && !file.startsWith('assets/')) {
      problems.push(`${file}：图片只能放在 assets/ 下`);
      continue;
    }
    // 读暂存区版本（git show :路径）：查的是真正会被提交的内容，不是工作区
    try {
      scanText(file, git(['show', `:${file}`]));
    } catch {
      // 暂存区里已经没有这个路径就跳过
    }
  }
}

function scanHistory() {
  // 1. 全部提交的作者、提交者、提交信息（不受路径限制，空提交和合并提交也覆盖）
  const idents = git(['log', '--all', '--format=%an%n%ae%n%cn%n%ce']);
  const emails = git(['log', '--all', '--format=%ae%n%ce']).split('\n').filter(Boolean);
  scanText('提交身份', idents);
  for (const e of emails) {
    if (!/^[A-Za-z0-9-]+(\+[A-Za-z0-9-]+)?@users\.noreply\.github\.com$/.test(e.trim())) {
      problems.push(`提交身份邮箱不是 GitHub noreply 地址：${e.trim()}`);
    }
  }
  scanText('提交信息', git(['log', '--all', '--format=%B%n%N']));
  // 2. 历史中出现过的所有路径名
  scanText('历史文件名', git(['log', '--all', '--name-only', '--format=']).split('\n').join('\n'));
  // 3. 对象库里全部 blob 的内容（历史上每个版本的每个文件），二进制也读：
  //    git log -p 对二进制只显示差异说明，所以直接读对象。只挑 blob，跳过 commit 和 tree。
  const entries = git(['cat-file', '--batch-all-objects', '--batch-check=%(objectname) %(objecttype) %(objectsize)']).split('\n');
  for (const entry of entries) {
    const [oid, type, size] = entry.split(' ');
    if (type !== 'blob') continue;
    if (Number(size) > 64 * 1024 * 1024) { problems.push(`对象 ${oid}：文件超过 64MB，未扫描，请人工确认`); continue; }
    scanText(`历史对象 ${oid}`, git(['cat-file', 'blob', oid]));
  }
}

const argv = process.argv.slice(2);
if (argv[0] === '--message') {
  try {
    scanText('提交信息', readFileSync(argv[1], 'utf8'));
  } catch {
    // 没有可读的提交信息文件就跳过
  }
} else if (argv[0] === '--history') {
  scanHistory();
} else if (inGitRepo()) {
  scanIndex();
} else {
  console.error('不在 git 仓库里，无法检查。');
  process.exit(2);
}

if (problems.length) {
  console.error('发布检查未通过：');
  for (const p of problems.slice(0, 40)) console.error(`  - ${p}`);
  if (problems.length > 40) console.error(`  ……另有 ${problems.length - 40} 条`);
  console.error('请清理后再提交；如为误报，先核对 scripts/check-release.mjs 的规则再调整。');
  process.exit(1);
}
console.log('发布检查通过。');
