import type { ExtractedDocument } from '@proofgate/schema';
import { describe, expect, it } from 'vitest';
import { gradeOf, loadQualityConfig } from '../quality/quality-score';
import { loadConfidenceConfig } from './confidence-config';
import { CONFIDENCE_PRESETS, confidencePreset, DEFAULT_CONFIDENCE_PRESET } from './confidence-presets';
import { resolveContinuous } from './continuous-confidence';
import { resolveExtraction } from './judge-signal';

const base = loadConfidenceConfig('config/confidence.json');
const qualityConfig = loadQualityConfig('config/quality.json');
const poor = { score: 0.2, grade: gradeOf(0.2, qualityConfig.grades), known: true };
const bank = (holder: string, account: string): ExtractedDocument => ({ type: 'BANK_COPY', accountHolder: holder, maskedAccountNumber: account });

describe('confidencePreset', () => {
  it('기본 구성은 C이고 C는 설정 파일 그대로 판정 켬', () => {
    expect(DEFAULT_CONFIDENCE_PRESET).toBe('C');
    expect(confidencePreset(base, 'C')).toEqual({ confidence: base, judgeEnabled: true });
  });

  it('A는 판정 끔, B는 판정 켬, 둘 다 설정 버전에 구성 접미사', () => {
    const a = confidencePreset(base, 'A');
    const b = confidencePreset(base, 'B');
    expect(a.judgeEnabled).toBe(false);
    expect(b.judgeEnabled).toBe(true);
    expect(a.confidence.version).toBe(`${base.version}-A`);
    expect(b.confidence.version).toBe(`${base.version}-B`);
    expect(new Set(CONFIDENCE_PRESETS.map((key) => confidencePreset(base, key).confidence.version)).size).toBe(3);
  });

  it('A와 B는 불량 이미지에서도 이전 정의(resolveExtraction)와 같은 신뢰도와 채택 값', () => {
    const right = bank('장진솔', '518-****-***524');
    const misread = bank('장진술', '518-****-****24');
    const judgments = [{ field: 'accountHolder', ok: true, value: '장진솔', attempts: 1 }];
    for (const key of ['A', 'B'] as const) {
      const { confidence, judgeEnabled } = confidencePreset(base, key);
      const settings = { enabled: judgeEnabled, adoptedConfidence: 0.9 };
      for (const [run1, run2] of [[right, right], [misread, right], [misread, misread]] as const) {
        const legacy = resolveExtraction('BANK_COPY', run1, run2, judgments, settings);
        const preset = resolveContinuous('BANK_COPY', run1, run2, judgments, settings, poor, confidence);
        expect(preset.fieldConfidence).toEqual(legacy.fieldConfidence);
        expect(preset.documentConfidence).toBe(legacy.documentConfidence);
        expect(preset.fields).toEqual(legacy.fields);
      }
    }
  });

  it('C는 형식 위반 계좌번호를 0으로, A는 형식 검사 없이 일치 1.0', () => {
    const wrong = bank('장진솔', '518-****-****24');
    const settings = { enabled: true, adoptedConfidence: 0.9 };
    const c = resolveContinuous('BANK_COPY', wrong, wrong, [], settings, poor, confidencePreset(base, 'C').confidence);
    const a = resolveContinuous('BANK_COPY', wrong, wrong, [], settings, poor, confidencePreset(base, 'A').confidence);
    expect(c.fieldConfidence.maskedAccountNumber).toBe(0);
    expect(a.fieldConfidence.maskedAccountNumber).toBe(1);
  });
});
