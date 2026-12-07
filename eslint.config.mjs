// 저장소 공통 ESLint 설정, typescript-eslint 타입 기반 권장 규칙
import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import tseslint from 'typescript-eslint';

export default defineConfig(
  {
    ignores: ['**/node_modules/**', '**/dist/**', '**/coverage/**', '**/src/generated/**', 'packages/eval/out/**', 'eslint.config.mjs'],
  },
  js.configs.recommended,
  tseslint.configs.recommendedTypeChecked,
  {
    files: ['apps/api/**/*.ts', 'packages/schema/**/*.ts', 'packages/eval/**/*.ts'],
    languageOptions: {
      parserOptions: {
        project: ['apps/api/tsconfig.json', 'apps/api/tsconfig.scripts.json', 'packages/schema/tsconfig.json', 'packages/eval/tsconfig.json', 'packages/eval/tsconfig.config.json'],
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    rules: {
      // any 금지, 외부 입력은 unknown으로 받아 Zod로 좁힘
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unsafe-argument': 'error',
      '@typescript-eslint/no-unsafe-assignment': 'error',
      '@typescript-eslint/no-unsafe-call': 'error',
      '@typescript-eslint/no-unsafe-member-access': 'error',
      '@typescript-eslint/no-unsafe-return': 'error',
      // 처리되지 않은 Promise 금지, 의도적 무시는 void로 표기
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },
);
