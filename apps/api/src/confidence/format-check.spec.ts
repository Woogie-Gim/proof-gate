import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { assertTuningInput, generateDataset, splitManifestSchema } from '@proofgate/eval';
import { describe, expect, it } from 'vitest';
import { loadConfidenceConfig } from './confidence-config';
import { checkFieldFormat, findFormatViolations, matchesFormat } from './format-check';

const { formats } = loadConfidenceConfig('config/confidence.json');
const ACCOUNT = formats.find((format) => format.type === 'BANK_COPY' && format.field === 'maskedAccountNumber')?.patterns ?? [];

describe('format-check', () => {
  it('저장소 설정에 통장 사본 계좌번호 형식이 있음', () => {
    expect(ACCOUNT.length).toBeGreaterThan(0);
  });

  it.each([
    ['302-****-***418', true],
    ['518-****-***524', true],
    ['518-****-****524', false],
    ['518-****-**524', false],
    ['518-***-***524', false],
    ['518-*****-***524', false],
    ['51-****-***524', false],
    ['518-****-***5240', false],
    ['518****-***524', false],
    ['518-****-***52*', false],
    [' 518-****-***524', false],
  ])('계좌번호 %s 형식 일치 %s', (value, expected) => {
    expect(matchesFormat(value, ACCOUNT)).toBe(expected);
    expect(checkFieldFormat('BANK_COPY', 'maskedAccountNumber', value, formats)).toBe(expected);
  });

  it('null은 검사하지 않고 문자열이 아니면 위반', () => {
    expect(matchesFormat(null, ACCOUNT)).toBe(true);
    expect(matchesFormat(518524, ACCOUNT)).toBe(false);
  });

  it('형식 규칙이 없는 필드와 유형은 항상 통과', () => {
    expect(checkFieldFormat('BANK_COPY', 'accountHolder', '아무 값', formats)).toBe(true);
    expect(checkFieldFormat('CLAIM_FORM', 'maskedAccountNumber', 'x', formats)).toBe(true);
  });

  it('채택 값에서 위반 필드와 값을 찾음', () => {
    expect(findFormatViolations('BANK_COPY', { type: 'BANK_COPY', accountHolder: '장진솔', maskedAccountNumber: '518-****-****524' }, formats)).toEqual([
      { field: 'maskedAccountNumber', value: '518-****-****524' },
    ]);
    expect(findFormatViolations('BANK_COPY', { type: 'BANK_COPY', accountHolder: '장진솔', maskedAccountNumber: '518-****-***524' }, formats)).toEqual([]);
    expect(findFormatViolations('BANK_COPY', null, formats)).toEqual([]);
  });

  it('seed 42 개발용 세트의 통장 사본 정답 라벨은 모두 형식을 지킴', () => {
    const manifest = splitManifestSchema.parse(JSON.parse(readFileSync(resolve(__dirname, '../../../../packages/eval/datasets/seed42-n240-4b91f2e3.json'), 'utf8')));
    const devIds = new Set(manifest.sets.filter((set) => set.split === 'dev').map((set) => set.setId));
    const dev = generateDataset({ seed: 42 }).sets.filter((set) => devIds.has(set.setId));
    assertTuningInput(dev, manifest);
    const bankCopies = dev.flatMap((set) => set.documents.map((doc) => doc.fields)).filter((fields) => fields.type === 'BANK_COPY');
    expect(bankCopies.length).toBeGreaterThan(100);
    const violations = bankCopies.flatMap((fields) => findFormatViolations('BANK_COPY', fields, formats));
    expect(violations).toEqual([]);
  });
});
