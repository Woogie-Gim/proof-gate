import { defaultExclude, defineConfig } from 'vitest/config';

// 기본 테스트, CI에서 실행하므로 브라우저가 필요한 *.browser.spec.ts 제외
export default defineConfig({
  test: {
    exclude: [...defaultExclude, 'src/**/*.browser.spec.ts'],
  },
});
