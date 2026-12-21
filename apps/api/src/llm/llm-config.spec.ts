import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadLlmConfig } from './llm-config';

const CONFIG_PATH = join(__dirname, '../../config/llm.json');

describe('loadLlmConfig', () => {
  it('저장소의 설정 파일이 스키마를 통과하고 기본 모델 단가를 찾는다', () => {
    const config = loadLlmConfig(CONFIG_PATH);
    expect(config.models.small.id).toMatch(/^claude-/);
    expect(config.models.small.pricing.inputPerMTok).toBeGreaterThan(0);
    expect(config.models.large.pricing.outputPerMTok).toBeGreaterThan(config.models.small.pricing.outputPerMTok);
  });

  it('환경변수 모델 ID가 파일 기본값을 덮어쓴다', () => {
    const config = loadLlmConfig(CONFIG_PATH, { small: 'claude-sonnet-5-5' });
    expect(config.models.small.id).toBe('claude-sonnet-5-5');
  });

  it('빈 문자열 덮어쓰기는 무시한다', () => {
    const base = loadLlmConfig(CONFIG_PATH);
    expect(loadLlmConfig(CONFIG_PATH, { small: '' }).models.small.id).toBe(base.models.small.id);
  });

  it('판정 비용 추정용 단계별 문서당 불일치 필드 수는 L1 < L2 < L3 (SPEC 7.4)', () => {
    const { fieldsPerDocument } = loadLlmConfig(CONFIG_PATH).judgeEstimate;
    expect(fieldsPerDocument).toEqual({ '1': 0.02, '2': 0.036, '3': 0.163 });
    expect(fieldsPerDocument['1']).toBeLessThan(fieldsPerDocument['2']);
    expect(fieldsPerDocument['2']).toBeLessThan(fieldsPerDocument['3']);
  });

  it('단가가 없는 모델을 고르면 기동을 막는다', () => {
    expect(() => loadLlmConfig(CONFIG_PATH, { large: 'claude-unknown-1' })).toThrow('모델 단가 없음');
  });
});
