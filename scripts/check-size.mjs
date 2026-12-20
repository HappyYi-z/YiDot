import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const FILE_WARN_LINES = 400;
export const FILE_MAX_LINES = 600;
export const BACKEND_MAX_LINES = 35_000;
export const TOTAL_MAX_LINES = 60_000;

const SOURCE_EXTS = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.sql']);
const BACKEND_PACKAGES = new Set(['protocol', 'core', 'runtime-durable', 'runner-coding', 'server']);

function collectSourceFiles(dir, out) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectSourceFiles(full, out);
    } else if (SOURCE_EXTS.has(path.extname(entry.name))) {
      out.push(full);
    }
  }
}

export function scanSizes(rootDir = process.cwd()) {
  const warnings = [];
  const errors = [];
  let backendLines = 0;
  let totalLines = 0;
  const byPackage = {};

  const packagesDir = path.join(rootDir, 'packages');
  if (fs.existsSync(packagesDir)) {
    for (const pkg of fs.readdirSync(packagesDir, { withFileTypes: true })) {
      if (!pkg.isDirectory()) continue;
      const files = [];
      collectSourceFiles(path.join(packagesDir, pkg.name, 'src'), files);
      let pkgLines = 0;
      for (const file of files) {
        const content = fs.readFileSync(file, 'utf8');
        const lines = content.length === 0 ? 0 : content.split(/\r?\n/).length;
        pkgLines += lines;
        const rel = path.relative(rootDir, file).split(path.sep).join('/');
        if (lines > FILE_MAX_LINES) {
          errors.push({ file: rel, lines, limit: FILE_MAX_LINES, reason: 'file_exceeds_hard_limit' });
        } else if (lines > FILE_WARN_LINES) {
          warnings.push({ file: rel, lines, limit: FILE_WARN_LINES, reason: 'file_exceeds_target' });
        }
      }
      byPackage[pkg.name] = pkgLines;
      totalLines += pkgLines;
      if (BACKEND_PACKAGES.has(pkg.name)) backendLines += pkgLines;
    }
  }

  if (backendLines > BACKEND_MAX_LINES) {
    errors.push({ file: 'packages/(backend)', lines: backendLines, limit: BACKEND_MAX_LINES, reason: 'backend_budget_exceeded' });
  }
  if (totalLines > TOTAL_MAX_LINES) {
    errors.push({ file: 'packages/(all)', lines: totalLines, limit: TOTAL_MAX_LINES, reason: 'total_budget_exceeded' });
  }

  return { backendLines, totalLines, byPackage, warnings, errors };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const report = scanSizes(process.cwd());
  for (const w of report.warnings) {
    console.warn(`[size:warn] ${w.file}: ${w.lines} lines (target <= ${w.limit})`);
  }
  if (report.errors.length > 0) {
    for (const e of report.errors) {
      console.error(`[size:fail] ${e.file}: ${e.lines} lines (limit <= ${e.limit}, ${e.reason})`);
    }
    process.exit(1);
  }
  console.log(`[size] OK (backend=${report.backendLines}/${BACKEND_MAX_LINES}, total=${report.totalLines}/${TOTAL_MAX_LINES})`);
}
