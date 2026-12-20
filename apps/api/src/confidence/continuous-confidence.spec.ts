import type { ExtractedDocument } from '@proofgate/schema';
import { describe, expect, it } from 'vitest';
import { gradeOf, loadQualityConfig, unknownQualityScore } from '../quality/quality-score';
import { capsNotBelow, type ConfidenceConfig, loadConfidenceConfig } from './confidence-config';
import { documentConfidenceOf, fieldConfidenceOf, type QualityInput, qualityInputOf, resolveContinuous } from './continuous-confidence';
import { resolveExtraction } from './judge-signal';

const config = loadConfidenceConfig('config/confidence.json');
const qualityConfig = loadQualityConfig('config/quality.json');
const JUDGE_ON = { enabled: true, adoptedConfidence: 0.9 };
const JUDGE_OFF = { enabled: false, adoptedConfidence: 0.9 };

function quality(score: number): QualityInput {
  return { score, grade: gradeOf(score, qualityConfig.grades), known: true };
}

// 이전 정의(가중치 0, 상한 1, 문서 계수 0, 형식 검사 없음)
const LEGACY: ConfidenceConfig = {
  ...config,
  qualityWeights: { agree: { name: 0, items: 0, account: 0, numeric: 0 }, adopted: { name: 0, items: 0, account: 0, numeric: 0 } },
  poorAdoptedCap: { name: 1, items: 1, account: 1, numeric: 1 },
  documentQualityWeight: 0,
  formats: [],
};

const bank = (holder: string, account: string): ExtractedDocument => ({ type: 'BANK_COPY', accountHolder: holder, maskedAccountNumber: account });
const claim = (claimant: string, amount: number | null): ExtractedDocument => ({ type: 'CLAIM_FORM', claimant, claimDate: '2026-10-17', claimAmount: amount, accountHolder: claimant });

describe('continuous-confidence 필드 식', () => {
  it('품질 1이면 일치 1.0, 채택 0.9로 이전 이산 값과 같음', () => {
    expect(fieldConfidenceOf('agree', 'name', 1, quality(1), config)).toBe(1);
    expect(fieldConfidenceOf('adopted', 'name', 0.9, quality(1), config)).toBeCloseTo(0.9);
  });

  it('일치 이름은 품질 0에서도 0.85로 기본 임계값 0.8 위, 금액과 날짜는 감점 없음', () => {
    expect(fieldConfidenceOf('agree', 'name', 1, quality(0), config)).toBeCloseTo(0.85);
    expect(fieldConfidenceOf('agree', 'numeric', 1, quality(0), config)).toBe(1);
  });

  it('불량 이미지 채택은 상한 0.7로 임계값 아래, 등급 경계 0.5부터는 상한 없이 감점만', () => {
    const justPoor = quality(qualityConfig.grades.fair - 0.0001);
    const fairEdge = quality(qualityConfig.grades.fair);
    expect(justPoor.grade).toBe('poor');
    expect(fairEdge.grade).toBe('fair');
    expect(fieldConfidenceOf('adopted', 'name', 0.9, justPoor, config)).toBeLessThanOrEqual(0.7);
    expect(fieldConfidenceOf('adopted', 'numeric', 0.9, quality(0.45), config)).toBe(0.7);
    expect(fieldConfidenceOf('adopted', 'name', 0.9, fairEdge, config)).toBeCloseTo(0.9 * (1 - 0.3 * 0.5));
    expect(fieldConfidenceOf('adopted', 'numeric', 0.9, fairEdge, config)).toBeCloseTo(0.9 * (1 - 0.15 * 0.5));
  });

  it('기본 설정의 불량 채택 상한은 모두 기본 임계값 0.8 아래', () => {
    expect(capsNotBelow(config, 0.8)).toEqual([]);
    expect(capsNotBelow(config, 0.7)).toEqual(['name', 'items', 'account', 'numeric']);
  });

  it('판정 없음 0.5와 기본값 0은 품질로 바뀌지 않음', () => {
    expect(fieldConfidenceOf('pending', 'name', 0.5, quality(0), config)).toBe(0.5);
    expect(fieldConfidenceOf('pending', 'name', 0.5, quality(1), config)).toBe(0.5);
    expect(fieldConfidenceOf('none', 'name', 0, quality(1), config)).toBe(0);
  });

  it('엄격 변형은 불량 이미지 일치 필드에도 상한', () => {
    const strict = { ...config, poorAgreeCap: { name: 0.7, items: 1, account: 1, numeric: 1 } };
    expect(fieldConfidenceOf('agree', 'name', 1, quality(0.3), strict)).toBe(0.7);
    expect(fieldConfidenceOf('agree', 'numeric', 1, quality(0.3), strict)).toBe(1);
    expect(fieldConfidenceOf('agree', 'name', 1, quality(0.6), strict)).toBeCloseTo(1 - 0.15 * 0.4);
  });

  it('문서 계수는 최솟값에 1 - wDoc(1 - q)', () => {
    expect(documentConfidenceOf([1, 0.9], quality(1), config)).toBeCloseTo(0.9);
    expect(documentConfidenceOf([1, 0.9], quality(0), config)).toBeCloseTo(0.9 * 0.95);
  });

  it('품질 결과가 없으면 보통 등급 하한', () => {
    expect(qualityInputOf(null, unknownQualityScore(qualityConfig))).toEqual({ score: 0.5, grade: 'fair', known: false });
    expect(qualityInputOf({ ok: false }, 0.5).known).toBe(false);
    expect(qualityInputOf({ ok: true, score: 0.9, grade: 'good' }, 0.5)).toEqual({ score: 0.9, grade: 'good', known: true });
  });
});

describe('resolveContinuous', () => {
  const right = bank('장진솔', '518-****-***524');
  const misread = bank('장진술', '518-****-***524');

  it('이전 정의 설정이면 resolveExtraction과 같은 신뢰도와 채택 값', () => {
    const cases: [ExtractedDocument | null, ExtractedDocument | null][] = [
      [right, right],
      [misread, right],
      [right, null],
      [claim('강희하', null), claim('강희하', null)],
    ];
    for (const [run1, run2] of cases) {
      for (const settings of [JUDGE_ON, JUDGE_OFF]) {
        const judgments = [{ field: 'accountHolder', ok: true, value: '장진솔', attempts: 1 }];
        const type = (run1 ?? run2)?.type ?? 'BANK_COPY';
        const legacy = resolveExtraction(type, run1, run2, judgments, settings);
        const continuous = resolveContinuous(type, run1, run2, judgments, settings, quality(0.2), LEGACY);
        expect(continuous.fieldConfidence).toEqual(legacy.fieldConfidence);
        expect(continuous.documentConfidence).toBe(legacy.documentConfidence);
        expect(continuous.fields).toEqual(legacy.fields);
      }
    }
  });

  it('불량 이미지에서 판정이 채택한 이름은 근거 adopted, 상한 0.7, 문서 신뢰도 임계값 아래', () => {
    const result = resolveContinuous('BANK_COPY', misread, right, [{ field: 'accountHolder', ok: true, value: '장진술', attempts: 1 }], JUDGE_ON, quality(0.45), config);
    expect(result.fields).toMatchObject({ accountHolder: '장진술' });
    expect(result.fieldDetails.accountHolder).toMatchObject({ source: 'adopted', group: 'name', base: 0.9, confidence: 0.7 });
    expect(result.documentConfidence).toBeLessThan(0.8);
  });

  it('양호 이미지 채택은 기존 수준을 유지해 임계값 위', () => {
    const result = resolveContinuous('BANK_COPY', misread, right, [{ field: 'accountHolder', ok: true, value: '장진솔', attempts: 1 }], JUDGE_ON, quality(0.99), config);
    expect(result.fieldConfidence.accountHolder).toBeGreaterThan(0.89);
    expect(result.documentConfidence).toBeGreaterThan(0.8);
  });

  it('형식 위반은 두 회차가 같아도 0이고 null 필드로 세지 않음', () => {
    const wrong = bank('장진솔', '518-****-****524');
    const result = resolveContinuous('BANK_COPY', wrong, wrong, [], JUDGE_ON, quality(1), config);
    expect(result.fieldConfidence.maskedAccountNumber).toBe(0);
    expect(result.fieldDetails.maskedAccountNumber?.source).toBe('agree');
    expect(result.formatViolations).toEqual([{ field: 'maskedAccountNumber', value: '518-****-****524' }]);
    expect(result.nullFields).toEqual([]);
    expect(result.documentConfidence).toBe(0);
  });

  it('null은 근거 none, 0, null 필드', () => {
    const result = resolveContinuous('CLAIM_FORM', claim('강희하', null), claim('강희하', null), [], JUDGE_ON, quality(1), config);
    expect(result.fieldDetails.claimAmount).toMatchObject({ source: 'none', confidence: 0 });
    expect(result.nullFields).toEqual(['claimAmount']);
  });

  it('판정 꺼짐과 결과 없음은 0.5, 불채택은 0', () => {
    expect(resolveContinuous('BANK_COPY', misread, right, [], JUDGE_OFF, quality(1), config).fieldDetails.accountHolder).toMatchObject({ source: 'pending', confidence: 0.5 });
    expect(resolveContinuous('BANK_COPY', misread, right, [], JUDGE_ON, quality(0), config).fieldDetails.accountHolder).toMatchObject({ source: 'pending', confidence: 0.5 });
    const rejected = resolveContinuous('BANK_COPY', misread, right, [{ field: 'accountHolder', ok: true, value: '장진설', attempts: 1 }], JUDGE_ON, quality(1), config);
    expect(rejected.fieldDetails.accountHolder).toMatchObject({ source: 'none', confidence: 0 });
  });
});
