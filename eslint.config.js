import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';
import globals from 'globals';

export default tseslint.config(
  { ignores: ['dist/', 'node_modules/', '**/*.js', '**/*.cjs'] },
  eslint.configs.recommended,
  tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...globals.node, ...globals.es2022 },
      parserOptions: {
        // tsconfig.json's default include skips dot-folders, so the skill
        // scripts are type-checked with its options here instead.
        projectService: {
          allowDefaultProject: ['.claude/skills/e2e/*.ts'],
          defaultProject: 'tsconfig.json',
        },
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/explicit-function-return-type': 'warn',
      '@typescript-eslint/no-explicit-any': 'warn',
      'prefer-const': 'error',
      '@typescript-eslint/no-inferrable-types': 'off',
    },
  },
  {
    // Example hooks stay async even when the sample body does no I/O, so a
    // reader can drop a database or API call into them without reshaping it.
    files: [
      'getting_started/examples/overview.ts',
      'getting_started/examples/features/**/*.ts',
      'getting_started/examples/partners/**/*.ts',
    ],
    rules: {
      '@typescript-eslint/require-await': 'off',
    },
  }
);
