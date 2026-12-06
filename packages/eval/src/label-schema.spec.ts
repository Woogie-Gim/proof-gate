import { describe, expect, it } from 'vitest';
import { generateDataset } from './generate.js';
import { type ClaimSetLabel, claimSetLabelSchema } from './label-schema.js';

const { sets } = generateDataset({ seed: 42 });
const normal = sets.find((s) => s.scenario === 'NORMAL') as ClaimSetLabel;
const duplicate = sets.find((s) => s.scenario === 'R-03') as ClaimSetLabel;

const mutate = (set: ClaimSetLabel, change: (copy: ClaimSetLabel) => void): unknown => {
  const copy = structuredClone(set);
  change(copy);
  return copy;
};

describe('claimSetLabelSchema', () => {
  it('정상 라벨 통과', () => {
    expect(claimSetLabelSchema.safeParse(normal).success).toBe(true);
    expect(claimSetLabelSchema.safeParse(duplicate).success).toBe(true);
  });

  it('정답 값에 null이 있으면 거부', () => {
    const label = mutate(normal, (copy) => {
      Object.assign(copy.documents[0]?.fields ?? {}, { claimant: null });
    });

    expect(claimSetLabelSchema.safeParse(label).success).toBe(false);
  });

  it('추출 스키마 위반 필드 거부', () => {
    const label = mutate(normal, (copy) => {
      Object.assign(copy.documents[0]?.fields ?? {}, { claimDate: '2026-02-30' });
    });

    expect(claimSetLabelSchema.safeParse(label).success).toBe(false);
  });

  it('NORMAL에 위반이 있거나 위반 세트가 자동 승인이면 거부', () => {
    const normalWithViolation = mutate(normal, (copy) => {
      copy.expected.violations = ['R-01'];
    });
    const violationApproved = mutate(duplicate, (copy) => {
      copy.expected.route = 'AUTO_APPROVED';
    });

    expect(claimSetLabelSchema.safeParse(normalWithViolation).success).toBe(false);
    expect(claimSetLabelSchema.safeParse(violationApproved).success).toBe(false);
  });

  it('duplicateOf는 R-03에만 허용', () => {
    const missing = mutate(duplicate, (copy) => {
      copy.expected.duplicateOf = null;
    });
    const extra = mutate(normal, (copy) => {
      copy.expected.duplicateOf = 'set-0001';
    });

    expect(claimSetLabelSchema.safeParse(missing).success).toBe(false);
    expect(claimSetLabelSchema.safeParse(extra).success).toBe(false);
  });

  it('세트 안 문서 유형 중복 거부', () => {
    const label = mutate(normal, (copy) => {
      const first = copy.documents[0];
      if (first) copy.documents.push({ ...first, docId: `${first.docId}-copy` });
    });

    expect(claimSetLabelSchema.safeParse(label).success).toBe(false);
  });
});
