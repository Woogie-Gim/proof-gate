import { describe, expect, it } from 'vitest';
import { generateDataset } from '../generate.js';
import { DEGRADATION_LEVELS } from './degrade.js';
import { RENDER_PATH_PATTERN, renderPath } from './paths.js';

const { sets } = generateDataset({ seed: 42 });

// 파일명에 들어가면 안 되는 이름과 기관명 값
const nameValues = new Set(
  sets.flatMap((set) =>
    set.documents.flatMap((doc) => {
      const f = doc.fields;
      switch (f.type) {
        case 'CLAIM_FORM':
          return [f.claimant, f.accountHolder];
        case 'ITEMIZED_BILL':
          return [f.hospital];
        case 'RECEIPT':
          return [f.hospital, f.patientName];
        case 'BANK_COPY':
          return [f.accountHolder, f.maskedAccountNumber];
      }
    }),
  ).filter((value): value is string => value !== null),
);

describe('renderPath', () => {
  const paths = sets.flatMap((set) =>
    set.documents.flatMap((doc) =>
      DEGRADATION_LEVELS.flatMap((level) => (['png', 'pdf'] as const).map((ext) => renderPath(set.setId, doc.fields.type, level, ext))),
    ),
  );

  it('세트 ID, 문서 유형, 단계로만 구성', () => {
    expect(renderPath('set-0001', 'RECEIPT', 2, 'png')).toBe('set-0001/RECEIPT-L2.png');
    for (const path of paths) {
      expect(path).toMatch(RENDER_PATH_PATTERN);
    }
  });

  it('경로가 서로 겹치지 않음', () => {
    expect(new Set(paths).size).toBe(paths.length);
  });

  it('이름, 기관명, 계좌번호가 경로에 들어가지 않음', () => {
    expect(nameValues.size).toBeGreaterThan(0);
    const leaked = paths.filter((path) => [...nameValues].some((value) => path.includes(value)));
    expect(leaked).toEqual([]);
  });

  it('규칙 밖 세트 ID는 거부', () => {
    expect(() => renderPath('김가명', 'RECEIPT', 1, 'png')).toThrow();
  });
});
