import eslint from '@eslint/js';
import tseslint from '@typescript-eslint/eslint-plugin';
import tsparser from '@typescript-eslint/parser';
import prettier from 'eslint-config-prettier';

export default [
  eslint.configs.recommended,
  {
    files: ['src/**/*.ts', 'tests/**/*.ts'],
    languageOptions: {
      parser: tsparser,
      parserOptions: {
        ecmaVersion: 2022,
        sourceType: 'module',
        // Lint-only program that includes tests/ — the build tsconfig
        // excludes them (rootDir=src), which broke typed linting for every
        // test file ("not found in any of the provided project(s)").
        project: './tsconfig.eslint.json',
      },
    },
    plugins: {
      '@typescript-eslint': tseslint,
    },
    rules: {
      ...tseslint.configs.recommended.rules,
      ...tseslint.configs['recommended-type-checked'].rules,
      // The compiler already rejects undefined names, and it knows the Node and
      // DOM types. This rule needs a hand-kept globals list, and reported
      // `fetch`, `URL` and `NodeJS` as undefined because the list lacked them.
      'no-undef': 'off',
      // `async` without `await` is deliberate here: route handlers, hooks and
      // the SDK's event store implement Promise-returning contracts, and `async`
      // is what turns a throw inside them into a rejection the caller handles.
      '@typescript-eslint/require-await': 'off',
      '@typescript-eslint/explicit-function-return-type': 'error',
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/await-thenable': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/strict-boolean-expressions': 'warn',
      'no-console': ['warn', { allow: ['error', 'warn'] }],
      // §4.2 path discipline: ban `as CanonicalPath` and `as LocalPath` casts
      // outside src/common/paths.ts. Use fromUserInput/fromValidated/toLocal/
      // toCanonical instead. See docs/specs/16-path-abstraction.md §4.2.
      'no-restricted-syntax': [
        'error',
        {
          selector:
            "TSAsExpression[typeAnnotation.type='TSTypeReference'][typeAnnotation.typeName.name='CanonicalPath']",
          message:
            'Do not cast `as CanonicalPath` directly. Use fromUserInput() or fromValidated() from src/common/paths.ts instead.',
        },
        {
          selector:
            "TSAsExpression[typeAnnotation.type='TSTypeReference'][typeAnnotation.typeName.name='LocalPath']",
          message:
            'Do not cast `as LocalPath` directly. Use toLocal() from src/common/paths.ts instead.',
        },
      ],
    },
  },
  {
    // Allow casts inside paths.ts itself — that is the one place where the
    // brand casts are legitimate (the internal normalizePath result is cast
    // to CanonicalPath, and toLocal identity-map fast-path casts to LocalPath).
    files: ['src/common/paths.ts'],
    rules: {
      'no-restricted-syntax': 'off',
    },
  },
  {
    files: ['tests/**/*.ts'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      'no-console': 'off',
      // Tests for path abstraction use literal `as LocalPath` to construct
      // test fixtures — this is the only permitted test-side cast.
      'no-restricted-syntax': 'off',
      // Mock plumbing (vi.fn(), `as unknown as X` fixtures) is untyped by
      // nature; the unsafe-* family would flag nearly every assertion on a
      // mock. Correctness-relevant typed rules (no-floating-promises,
      // await-thenable, no-misused-promises) stay ON for tests — an
      // unawaited `expect(...).rejects` is a real bug.
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
      '@typescript-eslint/unbound-method': 'off',
      '@typescript-eslint/explicit-function-return-type': 'off',
      // Test idiom, not a defect: fixture casts are deliberate.
      '@typescript-eslint/no-unnecessary-type-assertion': 'off',
    },
  },
  {
    // The admin UI is plain browser JavaScript, so no compiler checks it and
    // `no-undef` is the only guard against a misspelled name. List what it uses.
    files: ['src/admin/static/**/*.js'],
    languageOptions: {
      ecmaVersion: 2022,
      globals: {
        AbortSignal: 'readonly',
        URL: 'readonly',
        URLSearchParams: 'readonly',
        clearInterval: 'readonly',
        clearTimeout: 'readonly',
        confirm: 'readonly',
        console: 'readonly',
        document: 'readonly',
        fetch: 'readonly',
        history: 'readonly',
        localStorage: 'readonly',
        location: 'readonly',
        navigator: 'readonly',
        prompt: 'readonly',
        sessionStorage: 'readonly',
        setInterval: 'readonly',
        setTimeout: 'readonly',
        window: 'readonly',
      },
    },
  },
  prettier,
  {
    ignores: ['dist/**', 'node_modules/**', '*.js', '*.mjs'],
  },
];
