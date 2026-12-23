import { type ClaimSetLabel, generateDataset, referenceViolations } from '@proofgate/eval';
import { describe, expect, it } from 'vitest';
import { evaluateClaim, violationsOf } from './rule-engine';
import type { RuleDocument } from './rule-types';
import { CONFIG } from './testing/rule-docs';

// 합성 라벨 세트를 claim으로 보고 규칙 엔진, 라벨 기대 위반, 참조 판정기 결과를 대조

const SEEDS = Array.from({ length: 25 }, (_, i) => i + 1);

// 세트마다 문서별 고유 해시, 중복 세트는 다른 파일로 다시 낸 청구(SAME_FIELDS 경로)
function toRuleDocuments(set: ClaimSetLabel): RuleDocument[] {
  return set.documents.map((doc) => ({
    documentId: doc.docId,
    claimId: set.setId,
    fileHash: `hash-${doc.docId}`,
    type: doc.fields.type,
    fields: doc.fields,
  }));
}

describe('규칙 엔진과 참조 판정기 대조', () => {
  it.each(SEEDS)('seed %i: 모든 세트의 엔진 위반 = 라벨 기대 위반 = 참조 판정기', (seed) => {
    const { sets } = generateDataset({ seed });
    const mismatches = sets.flatMap((set, index) => {
      const earlier = sets.slice(0, index);
      const engine = violationsOf(evaluateClaim({ documents: toRuleDocuments(set), priorDocuments: earlier.flatMap(toRuleDocuments) }, CONFIG));
      const reference = referenceViolations(set, earlier, CONFIG);
      const expected = set.expected.violations;
      const same = JSON.stringify(engine) === JSON.stringify(expected) && JSON.stringify(reference) === JSON.stringify(expected);
      return same ? [] : [{ setId: set.setId, scenario: set.scenario, variant: set.variant, expected, engine, reference }];
    });
    expect(mismatches).toEqual([]);
  });

  it.each(SEEDS)('seed %i: 정상 세트는 R-08, R-09를 판정하고 모두 통과 (통장 사본 없는 세트의 R-09는 판정 불가)', (seed) => {
    const { sets } = generateDataset({ seed });
    const normals = sets.filter((set) => set.scenario === 'NORMAL');
    const checks = normals.flatMap((set) =>
      evaluateClaim({ documents: toRuleDocuments(set), priorDocuments: [] }, CONFIG)
        .filter((check) => check.ruleId === 'R-08' || check.ruleId === 'R-09')
        .map((check) => ({ setId: set.setId, variant: set.variant, ruleId: check.ruleId, applicable: check.applicable, passed: check.passed })));
    const noBankCopy = (check: { variant: string | null; ruleId: string }) => check.variant === 'NO_BANK_COPY' && check.ruleId === 'R-09';
    expect(normals.length).toBeGreaterThan(0);
    expect(checks.filter((check) => !noBankCopy(check) && (!check.applicable || !check.passed))).toEqual([]);
    expect(checks.filter(noBankCopy).every((check) => !check.applicable)).toBe(true);
    expect(checks).toHaveLength(normals.length * 2);
  });

  // 라벨에는 null이 없으므로 세트마다 필드 하나를 비워 판정 불가 처리까지 대조
  it.each(SEEDS)('seed %i: 값이 null이어도 엔진 위반 = 참조 판정기, 항목 금액 null이면 둘 다 R-01 위반 없음', (seed) => {
    const { sets } = generateDataset({ seed });
    const withFields = (set: ClaimSetLabel, docIndex: number, edit: (fields: Record<string, unknown>) => Record<string, unknown>): ClaimSetLabel =>
      ({ ...set, documents: set.documents.map((doc, i) => (i === docIndex ? { ...doc, fields: edit(doc.fields) } : doc)) }) as ClaimSetLabel;
    const mismatches = sets.flatMap((set, index) => {
      const paths = set.documents.flatMap((doc, i) => Object.keys(doc.fields).filter((key) => key !== 'type').map((key) => ({ i, key })));
      const path = paths[index % paths.length];
      const billIndex = set.documents.findIndex((doc) => doc.fields.type === 'ITEMIZED_BILL');
      const nullItem = (fields: Record<string, unknown>) => ({ ...fields, items: (fields.items as object[]).map((item, i) => (i === 0 ? { ...item, amount: null } : item)) });
      const variants = [
        ...(path === undefined ? [] : [{ name: path.key, set: withFields(set, path.i, (fields) => ({ ...fields, [path.key]: null })) }]),
        ...(billIndex < 0 ? [] : [{ name: 'items[].amount', set: withFields(set, billIndex, nullItem) }]),
      ];
      const earlier = sets.slice(0, index);
      return variants.flatMap((variant) => {
        const engine = violationsOf(evaluateClaim({ documents: toRuleDocuments(variant.set), priorDocuments: earlier.flatMap(toRuleDocuments) }, CONFIG));
        const reference = referenceViolations(variant.set, earlier, CONFIG);
        const same = JSON.stringify(engine) === JSON.stringify(reference) && !(variant.name === 'items[].amount' && engine.includes('R-01'));
        return same ? [] : [{ setId: set.setId, name: variant.name, engine, reference }];
      });
    });
    expect(mismatches).toEqual([]);
  });

  it('R-03 세트를 같은 파일로 다시 내면 SAME_FILE로 잡음', () => {
    const { sets } = generateDataset({ seed: 42 });
    const duplicate = sets.find((set) => set.scenario === 'R-03');
    const original = sets.find((set) => set.setId === duplicate?.expected.duplicateOf);
    if (duplicate === undefined || original === undefined) throw new Error('R-03 세트 없음');

    const sameFiles = toRuleDocuments(duplicate).map((doc) => ({ ...doc, fileHash: `hash-${doc.documentId.replace(duplicate.setId, original.setId)}` }));
    const r03 = evaluateClaim({ documents: sameFiles, priorDocuments: toRuleDocuments(original) }, CONFIG).find((check) => check.ruleId === 'R-03');
    expect(r03).toMatchObject({ passed: false, code: 'SAME_FILE', detail: { sameFile: true, sameFields: true, duplicateOf: [original.setId] } });
  });

  it('정상 세트 원본은 뒤 세트와 비교하지 않으므로 R-03이 붙지 않음', () => {
    const { sets } = generateDataset({ seed: 42 });
    const duplicate = sets.find((set) => set.scenario === 'R-03');
    const original = sets.find((set) => set.setId === duplicate?.expected.duplicateOf);
    if (original === undefined) throw new Error('원 세트 없음');
    const index = sets.indexOf(original);
    const checks = evaluateClaim({ documents: toRuleDocuments(original), priorDocuments: sets.slice(0, index).flatMap(toRuleDocuments) }, CONFIG);
    expect(violationsOf(checks)).toEqual([]);
  });
});
