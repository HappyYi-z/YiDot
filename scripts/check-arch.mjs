import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ALLOWED_WORKSPACE_DEPS = {
  protocol: new Set(),
  core: new Set(['@yidot/protocol']),
  'runtime-durable': new Set(['@yidot/protocol', '@yidot/core']),
  'runner-coding': new Set(['@yidot/protocol']),
  server: new Set(['@yidot/protocol', '@yidot/core', '@yidot/runtime-durable']),
  web: new Set(['@yidot/protocol']),
};

const AJV_ALLOWED_FILE = 'packages/core/src/mcp/schema-validator.ts';
const SOURCE_EXTS = new Set(['.ts', '.tsx', '.js', '.mjs']);

function collectFiles(dir, out) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectFiles(full, out);
    else if (SOURCE_EXTS.has(path.extname(entry.name))) out.push(full);
  }
}

export function scanArchitecture(rootDir = process.cwd()) {
  const violations = [];
  const packagesDir = path.join(rootDir, 'packages');
  if (!fs.existsSync(packagesDir)) return violations;

  for (const pkg of fs.readdirSync(packagesDir, { withFileTypes: true })) {
    if (!pkg.isDirectory()) continue;
    const pkgName = pkg.name;
    const allowedDeps = ALLOWED_WORKSPACE_DEPS[pkgName];
    const files = [];
    collectFiles(path.join(packagesDir, pkgName, 'src'), files);

    for (const file of files) {
      const rel = path.relative(rootDir, file).split(path.sep).join('/');
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);

      lines.forEach((line, idx) => {
        const lineNo = idx + 1;
        const specMatches = [...line.matchAll(/(?:from|import)\s*\(?['"]([^'"]+)['"]\)?/g)];
        for (const m of specMatches) {
          const spec = m[1];
          if (spec.startsWith('@yidot/')) {
            const targetPkg = spec.split('/').slice(0, 2).join('/');
            if (allowedDeps && !allowedDeps.has(targetPkg)) {
              violations.push({
                file: rel,
                line: lineNo,
                rule: `forbidden workspace import ${pkgName} -> ${targetPkg}`,
              });
            }
          }
          if ((spec === 'ajv' || spec.startsWith('ajv/')) && rel !== AJV_ALLOWED_FILE) {
            violations.push({
              file: rel,
              line: lineNo,
              rule: `ajv is restricted exclusively to ${AJV_ALLOWED_FILE}`,
            });
          }
          if (
            (spec === 'typebox' || spec.startsWith('typebox/') || spec === '@earendil-works/pi-coding-agent') &&
            pkgName !== 'runner-coding'
          ) {
            violations.push({
              file: rel,
              line: lineNo,
              rule: `${spec} is restricted exclusively to packages/runner-coding`,
            });
          }
        }

        if ((pkgName === 'core' || pkgName === 'server') && /\b(?:execSync|spawnSync|execFileSync)\b/.test(line)) {
          violations.push({
            file: rel,
            line: lineNo,
            rule: 'synchronous child_process calls are forbidden in core/server',
          });
        }

        if (/\bfunction\s+bind[A-Z][A-Za-z0-9]*Database\b/.test(line)) {
          violations.push({
            file: rel,
            line: lineNo,
            rule: 'module-level bind*Database singletons are forbidden; inject DatabaseContext',
          });
        }
      });
    }
  }

  return violations;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const violations = scanArchitecture(process.cwd());
  if (violations.length > 0) {
    for (const v of violations) {
      console.error(`[arch] ${v.file}:${v.line}: ${v.rule}`);
    }
    process.exit(1);
  }
  console.log('[arch] OK (0 violations)');
}
