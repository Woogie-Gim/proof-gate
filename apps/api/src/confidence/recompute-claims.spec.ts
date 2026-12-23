import { type ClaimSetLabel, generateDataset } from '@proofgate/eval';
import { describe, expect, it } from 'vitest';
import type { ConfidenceConfig } from './confidence-config';
import { loadConfidenceConfig } from './confidence-config';
import type { QualityInput } from './continuous-confidence';
import { prepareClaims, type RecomputeClaim, type RecomputeDocument, routeAt, type SignalConfig } from './recompute-claims';

const sets = generateDataset({ seed: 42 }).sets;
const RULES = { claimDeadlineYears: 3, autoApproveLimit: 1_000_000 };
const config = loadConfidenceConfig('config/confidence.json');
const LEGACY: ConfidenceConfig = {
  ...config,
  qualityWeights: { agree: { name: 0, items: 0, account: 0, numeric: 0 }, adopted: { name: 0, items: 0, account: 0, numeric: 0 } },
  poorAdoptedCap: { name: 1, items: 1, account: 1, numeric: 1 },
  documentQualityWeight: 0,
  formats: [],
};
const B: SignalConfig = { key: 'B', label: '판정 추가', judge: { enabled: true, adoptedConfidence: 0.9 }, confidence: LEGACY };
const C: SignalConfig = { key: 'C', label: '판정+품질+형식', judge: { enabled: true, adoptedConfidence: 0.9 }, confidence: config };
const POOR: QualityInput = { score: 0.2, grade: 'poor', known: true };
const GOOD: QualityInput = { score: 0.99, grade: 'good', known: true };

function findSet(predicate: (set: ClaimSetLabel) => boolean): ClaimSetLabel {
  const found = sets.find(predicate);
  if (found === undefined) throw new Error('세트 없음');
  return found;
}

const normal = findSet((set) => set.scenario === 'NORMAL' && set.documents.length === 4);
const duplicate = findSet((set) => set.scenario === 'R-03' && set.expected.duplicateOf !== null);
const original = findSet((set) => set.setId === duplicate.expected.duplicateOf);

function claimOf(label: ClaimSetLabel, order: number, quality: QualityInput, edit: (doc: RecomputeDocument) => RecomputeDocument = (doc) => doc): RecomputeClaim {
  return {
    setId: label.setId,
    level: 3,
    label,
    order,
    documents: label.documents.map((doc) =>
      edit({ docId: doc.docId, predictedType: doc.fields.type, fileHash: `${label.setId}:${doc.docId}`, runs: [doc.fields, doc.fields], judgments: [], quality, injected: [] }),
    ),
  };
}

// 통장 사본 예금주를 두 회차가 다르게 읽고 판정이 1회차의 틀린 값을 채택한 경우
function misjudgedHolder(doc: RecomputeDocument): RecomputeDocument {
  const fields = doc.runs[0];
  if (fields?.type !== 'BANK_COPY') return doc;
  const wrong = { ...fields, accountHolder: `${fields.accountHolder}x` };
  return { ...doc, runs: [wrong, fields], judgments: [{ field: 'accountHolder', ok: true, value: wrong.accountHolder, attempts: 1 }] };
}

describe('recompute-claims', () => {
  it('정답 그대로면 임계값 0.8에서 자동 승인', () => {
    const [result] = routeAt(prepareClaims([claimOf(normal, 0, GOOD)], C, RULES), 0.8);
    expect(result?.route).toBe('AUTO_APPROVED');
  });

  it('불량 이미지에서 틀린 이름 채택은 이전 정의면 자동 승인, 연속 결합이면 LOW_CONFIDENCE로 검수', () => {
    // 예금주 단독 오독은 R-09도 잡으므로 신뢰도 사유만 비교
    const claims = [claimOf(normal, 0, POOR, misjudgedHolder)];
    const holderWrong = (cases: ReturnType<typeof routeAt>) => cases[0]?.documents.find((doc) => doc.predictedType === 'BANK_COPY');
    const b = routeAt(prepareClaims(claims, B, RULES), 0.8);
    const c = routeAt(prepareClaims(claims, C, RULES), 0.8);
    expect(holderWrong(b)?.reasons).not.toContain('LOW_CONFIDENCE');
    expect(holderWrong(c)?.reasons).toContain('LOW_CONFIDENCE');
    expect(c[0]?.route).toBe('NEEDS_REVIEW');
  });

  it('R-03은 원 claim이 앞선 업로드일 때만 잡음', () => {
    const before = routeAt(prepareClaims([claimOf(original, 0, GOOD), claimOf(duplicate, 1, GOOD)], C, RULES), 0.8);
    expect(before.find((c) => c.setId === duplicate.setId)?.documents.some((doc) => doc.reasons.includes('R-03'))).toBe(true);
    expect(before.find((c) => c.setId === original.setId)?.documents.some((doc) => doc.reasons.includes('R-03'))).toBe(false);
  });

  it('분류 실패 문서는 CLASSIFY_FAILED로 검수', () => {
    const failed = claimOf(normal, 0, GOOD, (doc) => (doc.predictedType === 'RECEIPT' ? { ...doc, predictedType: null, runs: [] } : doc));
    const [result] = routeAt(prepareClaims([failed], C, RULES), 0.8);
    expect(result?.route).toBe('NEEDS_REVIEW');
    expect(result?.documents.find((doc) => doc.predictedType === null)?.reasons).toEqual(['CLASSIFY_FAILED']);
  });

  it('스키마 위반 회차가 있으면 SCHEMA_INVALID', () => {
    const invalid = claimOf(normal, 0, GOOD, (doc) => (doc.predictedType === 'RECEIPT' ? { ...doc, runs: [doc.runs[0] ?? null, null] } : doc));
    const [result] = routeAt(prepareClaims([invalid], C, RULES), 0.8);
    expect(result?.documents.find((doc) => doc.predictedType === 'RECEIPT')?.reasons).toContain('SCHEMA_INVALID');
  });

  // set-0064 L3 실측: 두 회차 모두 첫 행 금액 null, 나머지 금액은 한 행씩 밀림
  const shifted = findSet((set) => set.setId === 'set-0064');
  const shiftItems = (doc: RecomputeDocument): RecomputeDocument => {
    const fields = doc.runs[0];
    if (fields?.type !== 'ITEMIZED_BILL') return doc;
    const items = (fields.items ?? []).map((item, index, all) => ({ ...item, amount: index === 0 ? null : (all[index - 1]?.amount ?? null) }));
    return { ...doc, runs: [{ ...fields, items }, { ...fields, items }] };
  };

  it.each([['B', B], ['C', C]] as const)('set-0064 L3: 항목 금액이 null이면 이름이 모두 맞아도 NULL_FIELD로 검수 (구성 %s)', (_, signal) => {
    const [result] = routeAt(prepareClaims([claimOf(shifted, 0, POOR, shiftItems)], signal, RULES), 0.8);
    const doc = result?.documents.find((d) => d.predictedType === 'ITEMIZED_BILL');
    expect((doc?.fields as { items: { amount: number | null }[] }).items.map((item) => item.amount)).toEqual([null, 18_040, 26_730]);
    expect(doc?.reasons).toContain('NULL_FIELD');
    expect(result?.route).toBe('NEEDS_REVIEW');
  });

  // 문서 유형별 전 필드와 항목 안의 값, 어디가 null이어도 그 문서에 NULL_FIELD
  const nullCases = normal.documents.flatMap((doc) => {
    const top = Object.keys(doc.fields).filter((key) => key !== 'type').map((key) => ({ type: doc.fields.type, path: key, fields: { ...doc.fields, [key]: null } }));
    if (doc.fields.type !== 'ITEMIZED_BILL') return top;
    const { items } = doc.fields;
    const nested = (['name', 'amount'] as const).map((key) => ({ type: doc.fields.type, path: `items[].${key}`, fields: { ...doc.fields, items: (items ?? []).map((item, i) => (i === 0 ? { ...item, [key]: null } : item)) } }));
    return [...top, ...nested];
  });

  it.each(nullCases)('$type $path 한 회차라도 null이면 NULL_FIELD로 검수', ({ type, fields }) => {
    for (const runsOf of [(ok: unknown) => [fields, ok], (ok: unknown) => [ok, fields], () => [fields, fields]]) {
      const edit = (doc: RecomputeDocument) => (doc.predictedType === type ? { ...doc, runs: runsOf(doc.runs[0]) as RecomputeDocument['runs'] } : doc);
      const [result] = routeAt(prepareClaims([claimOf(normal, 0, GOOD, edit)], C, RULES), 0.8);
      expect(result?.documents.find((doc) => doc.predictedType === type)?.reasons).toContain('NULL_FIELD');
      expect(result?.route).toBe('NEEDS_REVIEW');
    }
  });
});
