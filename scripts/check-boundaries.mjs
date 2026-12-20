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

/**
 * Internal unidirectional layer DAG inside packages/core/src/<layer>/:
 *   L7: db -> []
 *   L7: observability -> [db]
 *   L6: security -> [db, observability]
 *   L2: capabilities -> [security, db, observability]
 *   L3: memory -> [security, db, observability]
 *   L3: prompt -> [capabilities, memory, security, db, observability]
 */
const CORE_LAYER_ALLOWED_DEPS = {
  db: new Set(),
  observability: new Set(['db']),
  security: new Set(['db', 'observability']),
  capabilities: new Set(['security', 'db', 'observability']),
  memory: new Set(['security', 'db', 'observability']),
  prompt: new Set(['capabilities', 'memory', 'security', 'db', 'observability']),
};

const BANNED_SCHEMA_LIBS = new Set([
  'ajv',
  'typebox',
  '@sinclair/typebox',
  'joi',
  'yup',
  'valibot',
  'superstruct',
]);

const SOURCE_EXTS = new Set(['.ts', '.tsx', '.js', '.mjs']);

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function collectFiles(dir, out) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectFiles(full, out);
    else if (SOURCE_EXTS.has(path.extname(entry.name))) out.push(full);
  }
}

function parseImportSpecifiers(content) {
  const results = [];
  const lines = content.split(/\r?\n/);
  const re =
    /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  lines.forEach((line, idx) => {
    for (const match of line.matchAll(re)) {
      const spec = match[1] ?? match[2];
      if (spec) results.push({ spec, line: idx + 1 });
    }
  });
  return results;
}

function resolveRelativeTsFile(fromFile, spec) {
  const raw = path.resolve(path.dirname(fromFile), spec);
  const candidates = [];
  if (raw.endsWith('.js') || raw.endsWith('.jsx')) {
    const stem = raw.replace(/\.jsx?$/, '');
    candidates.push(`${stem}.ts`, `${stem}.tsx`, path.join(stem, 'index.ts'), path.join(stem, 'index.tsx'));
  } else {
    candidates.push(raw, `${raw}.ts`, `${raw}.tsx`, path.join(raw, 'index.ts'), path.join(raw, 'index.tsx'));
  }
  return candidates.find((c) => fs.existsSync(c) && fs.statSync(c).isFile()) ?? null;
}

function packageOfRelativePath(rel) {
  const parts = rel.split('/');
  return parts[0] === 'packages' && parts[1] ? parts[1] : null;
}

function coreLayerOfRelativePath(rel) {
  const match = /^packages\/core\/src\/([^/]+)\//.exec(rel);
  return match ? match[1] : null;
}

function basePkgName(spec) {
  if (spec.startsWith('@')) return spec.split('/').slice(0, 2).join('/');
  return spec.split('/')[0];
}

function checkManifests(rootDir, violations) {
  const manifests = [path.join(rootDir, 'package.json')];
  const packagesDir = path.join(rootDir, 'packages');
  if (fs.existsSync(packagesDir)) {
    for (const pkg of fs.readdirSync(packagesDir, { withFileTypes: true })) {
      if (!pkg.isDirectory()) continue;
      const mf = path.join(packagesDir, pkg.name, 'package.json');
      if (fs.existsSync(mf)) manifests.push(mf);
    }
  }
  for (const mf of manifests) {
    if (!fs.existsSync(mf)) continue;
    const rel = toPosix(path.relative(rootDir, mf));
    const json = JSON.parse(fs.readFileSync(mf, 'utf8'));
    for (const section of ['dependencies', 'devDependencies', 'peerDependencies']) {
      const deps = json[section];
      if (!deps || typeof deps !== 'object') continue;
      for (const depName of Object.keys(deps)) {
        if (BANNED_SCHEMA_LIBS.has(depName)) {
          violations.push({
            file: rel,
            line: 1,
            rule: 'single-schema-library',
            message: `Forbidden second schema library '${depName}' in ${section}. FIX: Remove '${depName}' and use 'zod' + z.infer via public entrypoint '@yidot/protocol'.`,
          });
        }
      }
    }
  }
}

function detectCycles(graph, violations) {
  const state = new Map(); // 0=unvisited, 1=visiting, 2=visited
  const stack = [];
  const reported = new Set();

  function dfs(node) {
    state.set(node, 1);
    stack.push(node);
    const neighbors = graph.get(node) ?? [];
    for (const next of neighbors) {
      const st = state.get(next) ?? 0;
      if (st === 1) {
        const idx = stack.indexOf(next);
        const cycle = [...stack.slice(idx), next];
        const key = [...cycle].slice(0, -1).sort().join('|');
        if (!reported.has(key)) {
          reported.add(key);
          violations.push({
            file: cycle[0],
            line: 1,
            rule: 'no-circular-dependency',
            message: `Circular dependency detected: ${cycle.join(' -> ')}. FIX: Extract shared types to public entrypoint '@yidot/protocol' or invert dependency via constructor DI.`,
          });
        }
      } else if (st === 0) {
        dfs(next);
      }
    }
    stack.pop();
    state.set(node, 2);
  }

  for (const node of [...graph.keys()].sort()) {
    if ((state.get(node) ?? 0) === 0) dfs(node);
  }
}

export function scanBoundaries(rootDir = process.cwd()) {
  const violations = [];
  checkManifests(rootDir, violations);

  const packagesDir = path.join(rootDir, 'packages');
  if (!fs.existsSync(packagesDir)) return violations;

  const graph = new Map();
  const allFiles = [];
  for (const pkg of fs.readdirSync(packagesDir, { withFileTypes: true })) {
    if (!pkg.isDirectory()) continue;
    collectFiles(path.join(packagesDir, pkg.name, 'src'), allFiles);
  }

  for (const absFile of allFiles) {
    const rel = toPosix(path.relative(rootDir, absFile));
    const pkgName = packageOfRelativePath(rel);
    if (!pkgName) continue;
    const allowedPkgDeps = ALLOWED_WORKSPACE_DEPS[pkgName];
    const sourceLayer = coreLayerOfRelativePath(rel);
    const content = fs.readFileSync(absFile, 'utf8');
    const lines = content.split(/\r?\n/);

    if (!graph.has(rel)) graph.set(rel, []);
    const edges = graph.get(rel);

    for (const { spec, line } of parseImportSpecifiers(content)) {
      const depPkg = basePkgName(spec);

      // 1. Single schema library rule
      if (BANNED_SCHEMA_LIBS.has(depPkg)) {
        violations.push({
          file: rel,
          line,
          rule: 'single-schema-library',
          message: `Forbidden schema library '${spec}'. FIX: Use 'zod' and derive domain types via z.infer from '@yidot/protocol'.`,
        });
        continue;
      }

      // 2. Workspace package imports (@yidot/*)
      if (spec.startsWith('@yidot/')) {
        const targetPkg = spec.split('/').slice(0, 2).join('/');
        const targetShort = targetPkg.slice('@yidot/'.length);
        const hasSubpath = spec.split('/').length > 2;
        if (hasSubpath) {
          violations.push({
            file: rel,
            line,
            rule: 'no-cross-package-internal-import',
            message: `Deep internal import '${spec}' is forbidden. FIX: Import from the package public entrypoint '${targetPkg}' instead.`,
          });
        }
        if (allowedPkgDeps && !allowedPkgDeps.has(targetPkg)) {
          const hint =
            pkgName === 'server' && targetShort === 'runner-coding'
              ? `Communicate with '@yidot/runner-coding' via '@yidot/protocol' frame IPC over child_process/Docker instead of direct source import.`
              : `Allowed dependencies for '@yidot/${pkgName}': [${[...allowedPkgDeps].join(', ') || 'none'}]. Move shared contracts to '@yidot/protocol' or inject via constructor DI.`;
          violations.push({
            file: rel,
            line,
            rule: 'package-dag-direction',
            message: `Forbidden package dependency '@yidot/${pkgName}' -> '${targetPkg}'. FIX: ${hint}`,
          });
        } else {
          const targetEntry = toPosix(path.join('packages', targetShort, 'src', 'index.ts'));
          if (fs.existsSync(path.join(rootDir, targetEntry))) {
            edges.push(targetEntry);
          }
        }
        continue;
      }

      // 3. Relative imports (cross-package escape, cross-layer internal import, reverse layer import, cycle graph)
      if (spec.startsWith('.')) {
        const resolvedAbs = resolveRelativeTsFile(absFile, spec);
        const targetAbs = resolvedAbs ?? path.resolve(path.dirname(absFile), spec);
        const targetRel = toPosix(path.relative(rootDir, targetAbs));
        const targetPkg = packageOfRelativePath(targetRel);

        if (targetPkg && targetPkg !== pkgName) {
          violations.push({
            file: rel,
            line,
            rule: 'no-cross-package-relative-import',
            message: `Relative cross-package import '${spec}' (${targetRel}) bypasses package boundary. FIX: Import from the package public entrypoint '@yidot/${targetPkg}' instead.`,
          });
          continue;
        }

        if (resolvedAbs) {
          edges.push(targetRel);
        }

        // Internal layer rules inside packages/core/src/<layer>/
        if (pkgName === 'core' && sourceLayer && CORE_LAYER_ALLOWED_DEPS[sourceLayer]) {
          const targetLayer = coreLayerOfRelativePath(targetRel);
          if (targetLayer && targetLayer !== sourceLayer) {
            const allowedLayers = CORE_LAYER_ALLOWED_DEPS[sourceLayer];
            if (!allowedLayers.has(targetLayer)) {
              violations.push({
                file: rel,
                line,
                rule: 'core-layer-dag-direction',
                message: `Forbidden core layer dependency '${sourceLayer}' -> '${targetLayer}' (${spec}). FIX: '${sourceLayer}' may only depend on [${[...allowedLayers].join(', ') || 'none'}]; move shared types to '@yidot/protocol' or invert via DI.`,
              });
            } else {
              const targetFileInsideLayer = targetRel.slice(`packages/core/src/${targetLayer}/`.length);
              const isLayerBarrel =
                targetFileInsideLayer === 'index.ts' || targetFileInsideLayer === 'index.js';
              if (!isLayerBarrel) {
                violations.push({
                  file: rel,
                  line,
                  rule: 'no-cross-layer-internal-import',
                  message: `Cross-layer internal import '${spec}' into '${targetLayer}' is forbidden. FIX: Import from the layer public entrypoint '../${targetLayer}/index.js' instead.`,
                });
              }
            }
          }
        }
      }

      // 4. Runner-only SDK isolation
      if (depPkg === '@earendil-works/pi-coding-agent' && pkgName !== 'runner-coding') {
        violations.push({
          file: rel,
          line,
          rule: 'runner-sdk-isolation',
          message: `'${spec}' is restricted exclusively to '@yidot/runner-coding'. FIX: Depend on '@yidot/protocol' RuntimeEvent/StreamEvent contracts instead.`,
        });
      }
    }

    // 5. Runtime hygiene checks
    lines.forEach((text, idx) => {
      const lineNo = idx + 1;
      if ((pkgName === 'core' || pkgName === 'server') && /\b(?:execSync|spawnSync|execFileSync)\b/.test(text)) {
        violations.push({
          file: rel,
          line: lineNo,
          rule: 'no-sync-subprocess',
          message: `Synchronous child_process call in '@yidot/${pkgName}'. FIX: Use async execFile/spawn from 'node:child_process'.`,
        });
      }
      if (/\bfunction\s+bind[A-Z][A-Za-z0-9]*Database\b/.test(text)) {
        violations.push({
          file: rel,
          line: lineNo,
          rule: 'no-global-db-singleton',
          message: `Module-level bind*Database singleton is forbidden. FIX: Inject DatabaseContext via constructor from '@yidot/core' ('../db/index.js').`,
        });
      }
    });
  }

  detectCycles(graph, violations);
  return violations;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const violations = scanBoundaries(process.cwd());
  if (violations.length > 0) {
    for (const v of violations) {
      console.error(`[boundary:${v.rule}] ${v.file}:${v.line} — ${v.message}`);
    }
    process.exit(1);
  }
  console.log('[boundaries] OK (0 violations)');
}
