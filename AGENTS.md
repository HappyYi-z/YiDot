# YiDot Agent Rules

- **Canonical Glossary**: [docs/GLOSSARY.md](./docs/GLOSSARY.md)
- **Architecture Contract**: [docs/ARCH-CONTRACT.md](./docs/ARCH-CONTRACT.md)
- **Scope & Module Boundaries**: [docs/ADR-0001-scope.md](./docs/ADR-0001-scope.md)
- **Unified Verification Gate (local & CI)**: `npm run check`

## Rule ↔ Enforcement Map

| Rule | Enforcement Tool / Config | Scope |
| --- | --- | --- |
| Single runtime schema validator (`zod` only; `ajv`/`typebox`/`joi`/`yup`/`valibot`/`superstruct` forbidden) | `scripts/check-boundaries.mjs` + `eslint.config.mjs` (`no-restricted-imports`) | `package.json`, `packages/*/package.json`, `packages/*/src/**` |
| Strict compiler guarantees (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitOverride`, `noFallthroughCasesInSwitch`) | `tsconfig.base.json` (`npm run typecheck`) | All 6 workspace packages |
| Zero `any`, zero unvalidated `as` type assertions, zero `!` non-null assertions, exhaustive `switch` | `eslint.config.mjs` (`@typescript-eslint/*`, `npm run lint`) | `packages/*/src/**/*.{ts,tsx}` |
| Package-level unidirectional DAG & public entrypoint encapsulation (`exports: "."`) | `packages/*/package.json` + `scripts/check-boundaries.mjs` + `eslint.config.mjs` | All 6 workspace packages |
| Core internal layer unidirectional DAG (`L7 <- L6 <- L2 <- L3`) & layer barrel-only imports | `scripts/check-boundaries.mjs` (`npm run check:boundaries`) | `packages/core/src/**` |
| Zero circular dependencies | `scripts/check-boundaries.mjs` (DFS cycle detector) | `packages/*/src/**` |
| Zero sync `child_process` calls in core/server; zero module-level `bind*Database` singletons | `scripts/check-boundaries.mjs` + `eslint.config.mjs` | `packages/core/src/**`, `packages/server/src/**` |
| Glossary anti-drift (zero legacy brand/table/route/`Chief` literals) | `scripts/check-glossary.mjs` (`npm run check:glossary`) | `packages/*/src/**`, `scripts/**` |
| File & repo LOC ceilings (`<= 400` warn, `<= 600` fail; backend `<= 35k`, total `<= 60k`) | `scripts/check-size.mjs` (`npm run check:size`) | `packages/*/src/**` |
| Storage, schema trigger, protocol & guardrail behavioral invariants | `vitest` (`npm test`) | `packages/*/tests/**`, `scripts/tests/**` |
| Identical local & CI gate | `.github/workflows/ci.yml` (`npm run check`) | Repository-wide |
