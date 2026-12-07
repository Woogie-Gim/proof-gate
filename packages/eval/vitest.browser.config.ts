import { defineConfig } from 'vitest/config';

// Playwright Chromium이 필요한 렌더 테스트, pnpm --filter eval test:render 로 수동 실행
export default defineConfig({
  test: {
    include: ['src/**/*.browser.spec.ts'],
    testTimeout: 180_000,
    hookTimeout: 180_000,
  },
});
