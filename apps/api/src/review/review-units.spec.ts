import { BadRequestException } from '@nestjs/common';
import type { DocumentType, ItemizedBill } from '@proofgate/schema';
import { describe, expect, it } from 'vitest';
import { ACCESS_RULE } from '../auth/access';
import { AuthController } from '../auth/auth.controller';
import type { ResolvedContinuous } from '../confidence/continuous-confidence';
import { DocumentsController } from '../documents/documents.controller';
import { HealthController } from '../health/health.controller';
import { applyCorrections, mergeCorrections, parseCorrections } from './corrections';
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

describe('필드 수정', () => {
  const parse = (type: DocumentType, field: string, value: unknown) => parseCorrections(type, [{ field, value }]);

  it('유형별 금액, 이름, 날짜를 형식에 맞으면 받고 이름은 앞뒤 공백을 지운다', () => {
    expect(parse('CLAIM_FORM', 'claimant', ' 홍길순 ')).toEqual([{ field: 'claimant', value: '홍길순' }]);
    expect(parse('RECEIPT', 'treatmentDate', '2026-10-07')).toEqual([{ field: 'treatmentDate', value: '2026-10-07' }]);
    expect(parse('BANK_COPY', 'accountHolder', '홍길순')).toHaveLength(1);
    expect(parse('ITEMIZED_BILL', 'items', [{ name: '진찰료', amount: 100 }, { name: '검사료', amount: 0 }])).toHaveLength(1);
  });

  it.each<[DocumentType, string, unknown]>([
    ['CLAIM_FORM', 'claimant', ''], ['CLAIM_FORM', 'claimant', null], ['CLAIM_FORM', 'claimant', 'ㄱ'.repeat(101)],
    ['CLAIM_FORM', 'claimDate', '2026-02-30'], ['CLAIM_FORM', 'claimDate', '2026/10/07'],
    ['CLAIM_FORM', 'claimAmount', 1.5], ['CLAIM_FORM', 'claimAmount', '100'], ['CLAIM_FORM', 'claimAmount', -1],
    ['ITEMIZED_BILL', 'items', []], ['ITEMIZED_BILL', 'items', [{ name: '진찰료', amount: null }]], ['ITEMIZED_BILL', 'items', [{ name: '진찰료', amount: 1, memo: 'x' }]],
    ['CLAIM_FORM', 'hospital', '온울내과의원'], ['CLAIM_FORM', 'type', 'RECEIPT'], ['CLAIM_FORM', 'constructor', 'x'],
    ['BANK_COPY', 'maskedAccountNumber', '302-****-***418'],
  ])('%s %s %j는 거부한다', (type, field, value) => {
    expect(() => parse(type, field, value)).toThrow(BadRequestException);
  });

  it('형식 오류 메시지에 입력 값을 넣지 않는다', () => {
    expect(() => parse('CLAIM_FORM', 'claimDate', '홍길순')).toThrow(expect.not.objectContaining({ message: expect.stringContaining('홍길순') as string }) as Error);
  });

  it('같은 필드는 마지막 값만 남고 추출값에 덮어쓴다', () => {
    const merged = mergeCorrections([{ field: 'total', value: 1 }, { field: 'hospital', value: '가' }], [{ field: 'total', value: 2 }]);
    expect(merged).toEqual([{ field: 'total', value: 2 }, { field: 'hospital', value: '가' }]);
    expect(applyCorrections('ITEMIZED_BILL', BILL, merged)).toEqual({ ...BILL, total: 2, hospital: '가' });
    expect(applyCorrections('ITEMIZED_BILL', BILL, [])).toBe(BILL);
  });

  it('추출값이 없는 문서는 수정한 필드만 채우고 나머지는 null', () => {
    expect(applyCorrections('BANK_COPY', null, [{ field: 'accountHolder', value: '홍길순' }])).toEqual({ type: 'BANK_COPY', accountHolder: '홍길순', maskedAccountNumber: null });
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
