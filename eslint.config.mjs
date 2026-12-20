import tseslint from 'typescript-eslint';

const SECOND_SCHEMA_LIB_PATTERNS = [
  {
    group: ['ajv', 'ajv/*', 'typebox', 'typebox/*', '@sinclair/typebox', 'joi', 'yup', 'valibot', 'superstruct'],
    message:
      "Only 'zod' is permitted as the runtime schema validator. Define schemas with zod and derive types via z.infer in '@yidot/protocol'.",
  },
  {
    group: ['@yidot/*/*', '../../*/src/*', '../../../*/src/*', '../../*/dist/*'],
    message:
      "Do not import internal files across packages. Import from the package public entrypoint '@yidot/<package>' instead.",
  },
];

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/node_modules/**',
      '**/coverage/**',
      'docs/**',
      'scripts/**/*.mjs',
      'eslint.config.mjs',
    ],
  },
  {
    files: ['packages/*/src/**/*.{ts,tsx}'],
    extends: [...tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/consistent-type-assertions': [
        'error',
        { assertionStyle: 'never' },
      ],
      '@typescript-eslint/no-non-null-assertion': 'error',
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
      '@typescript-eslint/no-unsafe-assignment': 'error',
      '@typescript-eslint/no-unsafe-member-access': 'error',
      '@typescript-eslint/no-unsafe-call': 'error',
      '@typescript-eslint/no-unsafe-return': 'error',
      '@typescript-eslint/no-unsafe-argument': 'error',
      'no-console': 'error',
      'no-restricted-imports': [
        'error',
        { patterns: SECOND_SCHEMA_LIB_PATTERNS },
      ],
    },
  },
  {
    files: ['packages/core/src/**/*.{ts,tsx}', 'packages/server/src/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: SECOND_SCHEMA_LIB_PATTERNS,
          paths: [
            {
              name: 'node:child_process',
              importNames: ['execSync', 'spawnSync', 'execFileSync'],
              message:
                'Synchronous child_process calls are forbidden in core/server. Use async execFile/spawn instead.',
            },
            {
              name: 'child_process',
              importNames: ['execSync', 'spawnSync', 'execFileSync'],
              message:
                'Synchronous child_process calls are forbidden in core/server. Use async execFile/spawn instead.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['packages/*/tests/**/*.ts', 'scripts/tests/**/*.ts', 'vitest.config.ts'],
    extends: [...tseslint.configs.recommended],
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      'no-restricted-imports': [
        'error',
        { patterns: SECOND_SCHEMA_LIB_PATTERNS },
      ],
    },
  },
);
