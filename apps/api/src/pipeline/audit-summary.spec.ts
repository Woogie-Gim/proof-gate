import { describe, expect, it } from 'vitest';
import { auditSummary } from './audit-summary';

const SECRETS = ['홍길순', '온울내과의원', '2026-10-07', '48123', '진찰료', '302-****'];

function expectNoSecret(value: unknown): void {
  const text = JSON.stringify(value);
  for (const secret of SECRETS) expect(text).not.toContain(secret);
}

describe('auditSummary', () => {
  it('EXTRACT는 회차 값과 채택 값, 형식 오류 원문을 빼고 신뢰도와 null 필드 이름만 남긴다', () => {
    const fields = { type: 'CLAIM_FORM', claimant: '홍길순', claimDate: '2026-10-07', claimAmount: 48_123, accountHolder: null };
    const summary = auditSummary('EXTRACT', {
      type: 'CLAIM_FORM', runs: [{ ok: true, fields, attempts: 1 }, { ok: false, issues: '홍길순 형식 오류', attempts: 2 }], fields,
      fieldConfidence: { claimant: 0 }, nullFields: ['accountHolder'], documentConfidence: 0, schemaInvalid: true,
    });
    expect(summary).toEqual({
      type: 'CLAIM_FORM', runs: [{ ok: true, attempts: 1 }, { ok: false, attempts: 2 }],
      fieldConfidence: { claimant: 0 }, nullFields: ['accountHolder'], documentConfidence: 0, schemaInvalid: true,
    });
    expectNoSecret(summary);
  });

  it('JUDGE는 판정 값을, VALIDATE는 근거와 세부 값을 뺀다', () => {
    const judge = auditSummary('JUDGE', { judgments: [{ field: 'hospital', ok: true, value: '온울내과의원', attempts: 1 }] });
    expect(judge).toEqual({ judgments: [{ field: 'hospital', ok: true, attempts: 1 }] });
    const validate = auditSummary('VALIDATE', {
      violations: ['R-06'],
      checks: [{ ruleId: 'R-06', applicable: true, passed: false, code: 'CLAIMANT_MISMATCH', evidence: [{ value: '홍길순' }], targets: ['d'], detail: { claimant: '홍길순' } }],
    });
    expect(validate).toEqual({ violations: ['R-06'], checks: [{ ruleId: 'R-06', applicable: true, passed: false, code: 'CLAIMANT_MISMATCH' }] });
    expectNoSecret([judge, validate]);
  });

  it('CLASSIFY 오류 원문은 빼고, 허용 목록이 없거나 형식이 다르면 아무것도 남기지 않는다', () => {
    expect(auditSummary('CLASSIFY', { ok: false, issues: '홍길순', attempts: 2 })).toEqual({ ok: false, attempts: 2 });
    expect(auditSummary('POST', { claimant: '홍길순' })).toBeNull();
    expect(auditSummary('EXTRACT', { claimant: '홍길순' })).toBeNull();
  });
});
