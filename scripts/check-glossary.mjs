import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const BANNED_RULES = [
  { label: 'legacy brand happy+claw', pattern: new RegExp('happy' + 'claw', 'i') },
  { label: 'legacy brand mini+claw', pattern: new RegExp('mini' + 'claw', 'i') },
  { label: 'legacy pricing brand', pattern: new RegExp('ka' + 'boo', 'i') },
  { label: 'legacy table registered_groups', pattern: new RegExp('\\bregistered_' + 'groups\\b') },
  { label: 'legacy column target_main_jid', pattern: new RegExp('\\btarget_main_' + 'jid\\b') },
  { label: 'legacy column target_agent_id', pattern: new RegExp('\\btarget_agent_' + 'id\\b') },
  { label: 'legacy route user-im', pattern: new RegExp('user[-_]' + 'im\\b') },
  { label: 'legacy route /config/claude', pattern: new RegExp('/api/config/' + 'claude\\b') },
  { label: 'hardcoded Chief check', pattern: new RegExp("(?:===|!==|\\?)\\s*['\"]Chi" + "ef['\"]") },
];

const SCAN_EXTS = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.sql']);

function collectFiles(dir, out) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFiles(full, out);
    } else if (SCAN_EXTS.has(path.extname(entry.name))) {
      out.push(full);
    }
  }
}

export function scanGlossary(rootDir = process.cwd()) {
  const targets = [];
  const packagesDir = path.join(rootDir, 'packages');
  if (fs.existsSync(packagesDir)) {
    for (const pkg of fs.readdirSync(packagesDir, { withFileTypes: true })) {
      if (!pkg.isDirectory()) continue;
      collectFiles(path.join(packagesDir, pkg.name, 'src'), targets);
      collectFiles(path.join(packagesDir, pkg.name, 'migrations'), targets);
    }
  }
  const scriptsDir = path.join(rootDir, 'scripts');
  if (fs.existsSync(scriptsDir)) {
    for (const entry of fs.readdirSync(scriptsDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name !== 'check-glossary.mjs' && SCAN_EXTS.has(path.extname(entry.name))) {
        targets.push(path.join(scriptsDir, entry.name));
      }
    }
  }

  const violations = [];
  for (const file of targets) {
    const rel = path.relative(rootDir, file).split(path.sep).join('/');
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    lines.forEach((line, idx) => {
      for (const rule of BANNED_RULES) {
        if (rule.pattern.test(line)) {
          violations.push({ file: rel, line: idx + 1, rule: rule.label, text: line.trim() });
        }
      }
    });
  }
  return violations;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const violations = scanGlossary(process.cwd());
  if (violations.length > 0) {
    for (const v of violations) {
      console.error(`[glossary] ${v.file}:${v.line} (${v.rule}): ${v.text}`);
    }
    process.exit(1);
  }
  console.log('[glossary] OK (0 violations)');
}
