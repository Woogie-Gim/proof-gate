import type { ItemizedBill } from '@proofgate/schema';
import { describe, expect, it } from 'vitest';
import { ACCESS_RULE } from '../auth/access';
import { AuthController } from '../auth/auth.controller';
import type { ResolvedContinuous } from '../confidence/continuous-confidence';
import { DocumentsController } from '../documents/documents.controller';
import { HealthController } from '../health/health.controller';
import { correctionSchema, isCorrectable, mergeCorrections } from './corrections';
import { buildReviewSnapshot, reviewSnapshotSchema } from './review-snapshot';
import { ReviewController } from './review.controller';
import { ruleOutcomeOf, toRuleResult } from './rule-outcome';

const BILL: ItemizedBill = { type: 'ITEMIZED_BILL', hospital: '온울내과의원', treatmentDate: '2026-10-07', items: [{ name: '진찰료', amount: null }], total: 100 };

describe('ruleOutcomeOf', () => {
  it('passed와 applicable을 함께 읽고, applicable이 확인되지 않으면 통과로 보지 않는다', () => {
    expect(ruleOutcomeOf(true, true)).toBe('PASSED');
    expect(ruleOutcomeOf(false, true)).toBe('VIOLATED');
    expect(ruleOutcomeOf(true, false)).toBe('NOT_APPLICABLE');
    expect(ruleOutcomeOf(true, undefined)).toBe('NOT_APPLICABLE');
    expect(ruleOutcomeOf(false, undefined)).toBe('VIOLATED');
    expect(toRuleResult({ ruleId: 'R-01', passed: true, detail: null }).outcome).toBe('NOT_APPLICABLE');
  });
});

describe('금액 수정', () => {
  it('항목은 추출된 행만 고칠 수 있다', () => {
    expect(isCorrectable(BILL, { field: 'items', itemIndex: 0, amount: 1 })).toBe(true);
    expect(isCorrectable(BILL, { field: 'items', itemIndex: 1, amount: 1 })).toBe(false);
    expect(isCorrectable({ ...BILL, items: null }, { field: 'items', itemIndex: 0, amount: 1 })).toBe(false);
    expect(isCorrectable(BILL, { field: 'claimAmount', amount: 1 })).toBe(false);
    expect(correctionSchema.safeParse({ field: 'items', amount: 1 }).success).toBe(false);
  });

  it('같은 필드는 마지막 값만 남고 다른 항목은 유지한다', () => {
    expect(mergeCorrections([{ field: 'items', itemIndex: 0, amount: 1 }, { field: 'total', amount: 2 }], [{ field: 'items', itemIndex: 0, amount: 3 }])).toEqual([
      { field: 'items', itemIndex: 0, amount: 3 },
      { field: 'total', amount: 2 },
    ]);
  });
});

describe('buildReviewSnapshot', () => {
  it('분기 당시 값과 신뢰도를 저장 형식으로 옮기고 형식 위반은 필드 이름만 남긴다', () => {
    const resolved = {
      fields: BILL,
      fieldDetails: { total: { source: 'agree', group: 'numeric', base: 1, confidence: 1 } },
      formatViolations: [{ field: 'maskedAccountNumber', value: '1' }],
      documentConfidence: 0.9,
    } as unknown as ResolvedContinuous;
    const snapshot = buildReviewSnapshot(resolved, { threshold: 0.8, confidenceVersion: 'v', model: 'm', promptVersion: 'p' });
    expect(reviewSnapshotSchema.parse(JSON.parse(JSON.stringify(snapshot)))).toEqual(snapshot);
    expect(snapshot).toMatchObject({ fields: BILL, fieldDetails: { total: { source: 'agree', confidence: 1 } }, formatViolations: ['maskedAccountNumber'] });
  });
});

describe('경로별 권한 선언', () => {
  const ruleOf = (controller: { prototype: object }, method: string): unknown =>
    Reflect.getMetadata(ACCESS_RULE, Reflect.get(controller.prototype, method) as object) ?? Reflect.getMetadata(ACCESS_RULE, controller);

  it('업로드는 업로더, 상태 조회는 전 역할, 검수는 검수자, 로그인과 헬스체크는 공개', () => {
    expect(ruleOf(DocumentsController, 'upload')).toEqual(['UPLOADER']);
    expect(ruleOf(DocumentsController, 'get')).toEqual(['UPLOADER', 'REVIEWER', 'ADMIN']);
    for (const method of ['list', 'get', 'correct', 'approve', 'reject']) expect(ruleOf(ReviewController, method)).toEqual(['REVIEWER']);
    expect(ruleOf(AuthController, 'login')).toBe('public');
    expect(ruleOf(HealthController, 'check')).toBe('public');
  });
});
