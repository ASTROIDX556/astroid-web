#!/usr/bin/env node
// Heuristic malware scanner for source repos. Complements ClamAV, which only
// knows binary signatures and cannot see obfuscated JavaScript loaders.
//
// Usage:
//   node scan-repo.mjs --target <dir> [--base <dir>] [--reviewed true|false]
//
// Reads files only; it never imports or executes anything from --target.
// With --base (the PR's base branch), files that differ from base are
// "changed" and build-sensitive changes require the `security-reviewed` label.

import fs from 'node:fs';
import path from 'node:path';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((pairs, arg, i, all) => {
    if (arg.startsWith('--')) pairs.push([arg.slice(2), all[i + 1]]);
    return pairs;
  }, []),
);
const target = path.resolve(args.target ?? '.');
const base = args.base ? path.resolve(args.base) : null;
const reviewed = args.reviewed === 'true';

const SKIP_DIRS = new Set(['.git', 'node_modules', '.next', 'out', 'build', 'coverage']);
const CODE_EXT = /\.(c|m)?(j|t)sx?$|\.(json|ya?ml|sh|bash|ps1|cmd|bat|vbs|py|rb|php|html?|vue|svelte|css|scss)$/i;
const EXECUTABLE_EXT = /\.(exe|dll|so|dylib|scr|com|bat|cmd|ps1|vbs|vbe|jse|wsf|msi|jar|apk|bin|elf|lnk|hta)$/i;
// Formats that are always text. A NUL byte in one is a trick to make scanners
// treat the file as binary and skip it.
const TEXT_EXT = /\.([cm]?[jt]sx?|json|sh|bash|ya?ml|toml|md|rs|py|html?|css|svg|sql|prisma)$/i;
const SENSITIVE = [
  /^package\.json$/,
  /^\.npmrc$/,
  /^\.yarnrc(\.yml)?$/,
  /^\.gitignore$/,
  /^\.gitattributes$/,
  /^(postcss|tailwind|next|vite|vitest|jest|babel|webpack|rollup|eslint|prettier|svelte|astro)\.config\.[cm]?[jt]s$/,
  /^\.eslintrc(\.[a-z]+)?$/,
  /^\.babelrc(\.[a-z]+)?$/,
  /^eslint-local-rules\.js$/,
  /^eslint-rules\//,
  /^scripts\//,
  /^\.github\//,
  /^\.husky\//,
  /^\.vscode\//,
  /^\.devcontainer\//,
  /^[^/.]+$/, // extensionless file at repo root (e.g. a dropped `init` loader)
];
// Built from code points so this file contains no literal invisible characters.
const charClass = (...ranges) =>
  new RegExp(`[${ranges.map(([a, b]) => `${String.fromCharCode(a)}-${String.fromCharCode(b)}`).join('')}]`);
const BIDI = charClass([0x202a, 0x202e], [0x2066, 0x2069]);
const ZERO_WIDTH = charClass([0x200b, 0x200d], [0x2060, 0x2060], [0xfeff, 0xfeff]);
const BOM = String.fromCharCode(0xfeff);

const LIFECYCLE = ['preinstall', 'install', 'postinstall', 'prepare', 'prepublish', 'prepublishOnly', 'prepack', 'postpack'];

const findings = [];
const add = (level, file, rule, detail) => findings.push({ level, file, rule, detail });

function walk(root, rel = '') {
  const out = [];
  for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    const relPath = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) out.push({ relPath, symlink: true });
    else if (entry.isDirectory()) {
      // In a PR scan the target is a fresh checkout, so nothing is skipped except
      // .git: a payload committed under build/ or out/ must not go unscanned.
      if (entry.name === 'node_modules' && base) add('block', relPath, 'committed-dependency', 'node_modules must never be committed');
      else if (entry.name !== '.git' && (base || !SKIP_DIRS.has(entry.name))) out.push(...walk(root, relPath));
    } else if (entry.isFile()) out.push({ relPath });
  }
  return out;
}

function readBase(relPath) {
  if (!base) return null;
  try {
    return fs.readFileSync(path.join(base, relPath));
  } catch {
    return null;
  }
}

const isBinary = (buf) => buf.subarray(0, 8000).includes(0);

function scanText(relPath, text) {
  const lines = text.split(/\n/);
  const isCode = CODE_EXT.test(relPath) || !path.extname(relPath);
  const isLockfile = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/.test(relPath);

  const hexIds = text.match(/_0x[0-9a-f]{4,6}/g)?.length ?? 0;
  if (hexIds >= 5) add('block', relPath, 'obfuscator-identifiers', `${hexIds} _0x… identifiers (javascript-obfuscator output)`);
  if (/\(\s*global\s*,\s*require\s*\)/.test(text)) add('block', relPath, 'global-require-iife', 'IIFE invoked with the Node global object and require: loader pattern');
  if (/\[\s*['"]constructor['"]\s*\]\s*\(/.test(text)) add('block', relPath, 'constructor-call', 'calls a constructor by bracket lookup: dynamic Function construction');
  if (/\bvar\s+z\s*=\s*'-[\w-]*'\s*;\s*\(function/.test(text)) add('block', relPath, 'known-campaign-marker', 'matches the postcss/init loader found in PR #469');

  // JavaScript in a file that is not code: the fake-font and `init` droppers.
  const jsLike = /\b(require\s*\(|function\s*\w*\s*\(|=>\s*\{|module\.exports|process\.(env|argv))/.test(text);
  const ext = path.extname(relPath).toLowerCase();
  const plainName = ['Dockerfile', 'Makefile', 'LICENSE', 'CODEOWNERS'].includes(path.basename(relPath));
  if (jsLike && !plainName && !relPath.startsWith('.husky/') && (ext === '' || !(CODE_EXT.test(relPath) || ['.md', '.mdx', '.svg', '.toml', '.example', '.txt'].includes(ext)))) {
    add('block', relPath, 'disguised-code', ext ? `"${ext}" file contains JavaScript` : 'extensionless file contains JavaScript');
  }
  if (/"runOn"\s*:\s*"folderOpen"|task\.allowAutomaticTasks/.test(text) && !relPath.startsWith('scripts/security/')) add('block', relPath, 'auto-run', 'editor task runs automatically when the folder is opened');

  if (!isCode) return;
  lines.forEach((line, i) => {
    const n = i + 1;
    if (!isLockfile && line.length > 1500) add('block', relPath, 'oversized-line', `line ${n} is ${line.length} chars`);
    // Comment banners pad ~60 spaces inside 80 columns; payloads pad hundreds of columns.
    if (/\S[ \t]{100,}\S/.test(line) || (line.length > 250 && /\S[ \t]{60,}\S/.test(line))) {
      add('block', relPath, 'whitespace-hidden-code', `line ${n}: code pushed off-screen by a long whitespace run`);
    }
    if (BIDI.test(line)) add('block', relPath, 'bidi-control', `line ${n}: bidirectional control character (Trojan Source)`);
    if (ZERO_WIDTH.test(i === 0 ? line.replace(BOM, '') : line)) add('review', relPath, 'zero-width-char', `line ${n}: zero-width character in code`);
  });

  if (/\.config\.[cm]?[jt]s$|^eslint|^\.eslintrc/.test(path.basename(relPath))) {
    if (/child_process|\beval\s*\(|new\s+Function\s*\(|require\(\s*['"](node:)?(https?|net|dgram|tls)['"]\s*\)|\bfetch\s*\(/.test(text)) {
      add('block', relPath, 'config-side-effects', 'build/lint config spawns processes, evals code, or makes network calls');
    }
  }
}

function scanPackageJson(relPath, text) {
  let pkg;
  try {
    pkg = JSON.parse(text);
  } catch {
    return add('block', relPath, 'invalid-package-json', 'package.json does not parse');
  }
  const scripts = pkg.scripts ?? {};
  let baseScripts = {};
  const baseText = readBase(relPath)?.toString('utf8');
  if (baseText) {
    try {
      baseScripts = JSON.parse(baseText).scripts ?? {};
    } catch {}
  }
  for (const [name, cmd] of Object.entries(scripts)) {
    if (base && baseScripts[name] === cmd) continue;
    if (LIFECYCLE.includes(name)) add('block', relPath, 'lifecycle-script', `"${name}" runs automatically on install: ${cmd}`);
    if (/\bnode\s+(?!--)[^\s&|;]+/.test(cmd) && !/\bnode\s+(--test|scripts\/)/.test(cmd)) {
      add('block', relPath, 'script-runs-file', `"${name}" executes an arbitrary file: ${cmd}`);
    }
    if (/\b(curl|wget|bash\s+-c|sh\s+-c|powershell|iex|base64\s+-d)\b/.test(cmd)) add('block', relPath, 'script-shell-download', `"${name}": ${cmd}`);
  }
}

function scanLockfile(relPath, text) {
  const bad = [...text.matchAll(/"resolved":\s*"([^"]+)"/g)]
    .map((m) => m[1])
    .filter((url) => !url.startsWith('https://registry.npmjs.org/'));
  if (bad.length) add('block', relPath, 'lockfile-foreign-source', `${bad.length} packages not from registry.npmjs.org, e.g. ${bad[0]}`);
}

function scanGitignore(relPath, text) {
  const ignoresEnv = (t) => t.split(/\r?\n/).some((l) => /^\/?\.env\*?$/.test(l.trim()));
  if (!ignoresEnv(text)) add('block', relPath, 'env-not-ignored', '.env is no longer git-ignored (secrets could be committed)');
  const added = text.split(/\r?\n/).filter((l) => /\.(bat|cmd|ps1|exe|vbs|sh)$/i.test(l.trim()));
  if (added.length) add('block', relPath, 'ignores-executables', `ignores executable files: ${added.join(', ')}`);
}

const files = walk(target);
let changed = 0;
let lineEndingOnly = 0;

for (const { relPath, symlink } of files) {
  const abs = path.join(target, relPath);
  if (symlink) {
    add('block', relPath, 'symlink', `symlink to ${fs.readlinkSync(abs)}`);
    continue;
  }
  const buf = fs.readFileSync(abs);
  const baseBuf = readBase(relPath);
  const isChanged = !base || !baseBuf || !buf.equals(baseBuf);
  if (base && isChanged) {
    changed += 1;
    if (baseBuf && buf.toString('utf8').replace(/\r/g, '') === baseBuf.toString('utf8').replace(/\r/g, '')) lineEndingOnly += 1;
    if (!reviewed && SENSITIVE.some((re) => re.test(relPath))) {
      add('review', relPath, 'sensitive-file-changed', 'build/CI/tooling file changed; a maintainer must inspect it and add the `security-reviewed` label');
    }
  }

  const magic = buf.subarray(0, 4).toString('latin1');
  if (EXECUTABLE_EXT.test(relPath) || magic === '\x7fELF' || magic.startsWith('MZ') || magic === '\xcf\xfa\xed\xfe') {
    add('block', relPath, 'executable-file', 'native executable or script binary committed to the repo');
    continue;
  }
  if (isBinary(buf)) {
    if (TEXT_EXT.test(relPath)) add('block', relPath, 'binary-in-source', 'source file contains NUL bytes, which hides its content from review and scanning');
    continue;
  }

  const text = buf.toString('utf8');
  scanText(relPath, text);
  if (path.basename(relPath) === 'package.json') scanPackageJson(relPath, text);
  if (/(^|\/)package-lock\.json$/.test(relPath)) scanLockfile(relPath, text);
  if (relPath === '.gitignore') scanGitignore(relPath, text);
}

if (base && lineEndingOnly >= 20 && !reviewed) {
  add('review', '(pull request)', 'mass-line-ending-rewrite', `${lineEndingOnly} of ${changed} changed files differ only in line endings; this noise is used to hide payloads in large diffs`);
}

const blocking = findings.filter((f) => f.level === 'block');
const needsReview = findings.filter((f) => f.level === 'review' && !reviewed);
const annotate = (f, kind) => {
  const msg = `${f.rule}: ${f.detail}`.replace(/\r?\n/g, ' ');
  console.log(process.env.GITHUB_ACTIONS ? `::${kind} file=${f.file},title=${f.rule}::${msg}` : `[${kind}] ${f.file} — ${msg}`);
};
blocking.forEach((f) => annotate(f, 'error'));
needsReview.forEach((f) => annotate(f, 'error'));

console.log(`\nScanned ${files.length} files${base ? ` (${changed} changed vs base)` : ''}.`);
if (blocking.length) {
  console.log(`${blocking.length} malware indicator(s) found. Do NOT merge. This cannot be overridden by a label.`);
  process.exit(1);
}
if (needsReview.length) {
  console.log(`${needsReview.length} finding(s) need a maintainer security review. Inspect them, then add the \`security-reviewed\` label.`);
  process.exit(1);
}
console.log('No malware indicators found.');
