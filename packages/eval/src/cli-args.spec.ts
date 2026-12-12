import { describe, expect, it } from 'vitest';
import { scriptArgs } from './cli-args.js';

describe('scriptArgs', () => {
  it('맨 앞 구분자 --만 제거', () => {
    expect(scriptArgs(['--', '--seed', '42'])).toEqual(['--seed', '42']);
  });

  it('구분자가 없으면 그대로', () => {
    expect(scriptArgs(['--seed', '42'])).toEqual(['--seed', '42']);
    expect(scriptArgs([])).toEqual([]);
  });

  it('뒤쪽의 --는 남겨 parseArgs가 판단', () => {
    expect(scriptArgs(['--seed', '42', '--', 'x'])).toEqual(['--seed', '42', '--', 'x']);
  });
});
