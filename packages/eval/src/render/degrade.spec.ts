import sharp from 'sharp';
import { beforeAll, describe, expect, it } from 'vitest';
import { generateDataset } from '../generate.js';
import {
  applyDegradation,
  DEGRADATION_LEVELS,
  type DegradationParams,
  degradationParams,
  degradationParamsSchema,
  degradedSize,
} from './degrade.js';

const docIds = generateDataset({ seed: 42 })
  .sets.flatMap((set) => set.documents)
  .map((doc) => doc.docId);

const croppedSides = (params: DegradationParams) => Object.values(params.crop).filter((value) => value > 0).length;

describe('degradationParams', () => {
  it.each(DEGRADATION_LEVELS)('L%d 같은 시드와 문서면 같은 파라미터', (level) => {
    for (const docId of docIds) {
      expect(degradationParams(level, 42, docId)).toEqual(degradationParams(level, 42, docId));
    }
  });

  it.each([2, 3] as const)('L%d 시드나 문서가 다르면 파라미터가 달라짐', (level) => {
    const base = degradationParams(level, 42, 'set-0001-RECEIPT');
    expect(degradationParams(level, 43, 'set-0001-RECEIPT')).not.toEqual(base);
    expect(degradationParams(level, 42, 'set-0002-RECEIPT')).not.toEqual(base);
  });

  it('같은 문서라도 단계마다 다른 난수열 사용', () => {
    const l2 = degradationParams(2, 42, 'set-0001-RECEIPT');
    const l3 = degradationParams(3, 42, 'set-0001-RECEIPT');
    expect(l2.noiseSeed).not.toBe(l3.noiseSeed);
  });

  it('모든 파라미터가 스키마를 통과', () => {
    for (const docId of docIds) {
      for (const level of DEGRADATION_LEVELS) {
        expect(degradationParamsSchema.safeParse(degradationParams(level, 42, docId)).success).toBe(true);
      }
    }
  });

  it('L1은 변형 없음', () => {
    const params = degradationParams(1, 42, 'set-0001-RECEIPT');
    expect(params).toMatchObject({ angle: 0, blurSigma: 0, scale: 1, contrast: 1, brightness: 0, noiseStd: 0, mergeTable: false });
    expect(croppedSides(params)).toBe(0);
  });

  it('L2는 SPEC 범위의 약한 열화, 잘림과 표 병합 없음', () => {
    for (const docId of docIds) {
      const p = degradationParams(2, 42, docId);
      expect(Math.abs(p.angle)).toBeGreaterThanOrEqual(0.4);
      expect(Math.abs(p.angle)).toBeLessThanOrEqual(1.2);
      expect(p.blurSigma).toBeGreaterThanOrEqual(0.5);
      expect(p.blurSigma).toBeLessThanOrEqual(0.9);
      expect(p.noiseStd).toBeGreaterThanOrEqual(5);
      expect(p.noiseStd).toBeLessThanOrEqual(9);
      expect(p.scale).toBeGreaterThanOrEqual(0.8);
      expect(p.scale).toBeLessThanOrEqual(0.9);
      expect(p.contrast).toBe(1);
      expect(croppedSides(p)).toBe(0);
      expect(p.mergeTable).toBe(false);
    }
  });

  it('L3는 SPEC 범위의 강한 열화, 1~2변 잘림과 표 병합', () => {
    for (const docId of docIds) {
      const p = degradationParams(3, 42, docId);
      expect(Math.abs(p.angle)).toBeGreaterThanOrEqual(2);
      expect(Math.abs(p.angle)).toBeLessThanOrEqual(4);
      expect(p.blurSigma).toBeGreaterThanOrEqual(1.0);
      expect(p.blurSigma).toBeLessThanOrEqual(1.6);
      expect(p.contrast).toBeGreaterThanOrEqual(0.55);
      expect(p.contrast).toBeLessThanOrEqual(0.7);
      expect(p.brightness).toBeGreaterThan(0);
      expect(p.noiseStd).toBeGreaterThanOrEqual(12);
      expect(p.noiseStd).toBeLessThanOrEqual(18);
      expect(p.scale).toBeGreaterThanOrEqual(0.55);
      expect(p.scale).toBeLessThanOrEqual(0.7);
      expect(croppedSides(p)).toBeGreaterThanOrEqual(1);
      expect(croppedSides(p)).toBeLessThanOrEqual(2);
      for (const value of Object.values(p.crop).filter((v) => v > 0)) {
        expect(value).toBeGreaterThanOrEqual(0.02);
        expect(value).toBeLessThanOrEqual(0.05);
      }
      expect(p.mergeTable).toBe(true);
    }
  });

  it('기울기 방향은 양쪽 모두 나옴', () => {
    const signs = new Set(docIds.map((docId) => Math.sign(degradationParams(3, 42, docId).angle)));
    expect(signs).toEqual(new Set([-1, 1]));
  });
});

describe('applyDegradation', () => {
  const WIDTH = 300;
  const HEIGHT = 420;
  let source: Buffer;

  // 흰 바탕에 검은 사각형, 실제 스크린샷과 같은 RGBA PNG
  beforeAll(async () => {
    const block = await sharp({ create: { width: 120, height: 60, channels: 4, background: '#000000ff' } }).png().toBuffer();
    source = await sharp({ create: { width: WIDTH, height: HEIGHT, channels: 4, background: '#ffffffff' } })
      .composite([{ input: block, left: 90, top: 180 }])
      .png()
      .toBuffer();
  });

  it.each(DEGRADATION_LEVELS)('L%d 결과는 PNG이고 크기가 잘림을 반영한 기대값', async (level) => {
    for (const docId of ['set-0001-CLAIM_FORM', 'set-0002-ITEMIZED_BILL', 'set-0003-BANK_COPY']) {
      const params = degradationParams(level, 42, docId);
      const meta = await sharp(await applyDegradation(source, params)).metadata();
      const expected = degradedSize(WIDTH, HEIGHT, params);

      expect(meta.format).toBe('png');
      expect({ width: meta.width, height: meta.height }).toEqual(expected);
      expect(meta.hasAlpha).toBe(false);
      if (level === 3) {
        expect(expected.width * expected.height).toBeLessThan(WIDTH * HEIGHT);
      } else {
        expect(expected).toEqual({ width: WIDTH, height: HEIGHT });
      }
    }
  });

  it.each([2, 3] as const)('L%d는 스캔본처럼 흑백 1채널', async (level) => {
    const degraded = await applyDegradation(source, degradationParams(level, 42, 'set-0001-RECEIPT'));
    expect((await sharp(degraded).metadata()).channels).toBe(1);
  });

  it('L3는 대비 저하로 흰 바탕이 바래 평균 밝기가 낮아짐', async () => {
    const mean = async (level: 1 | 3) =>
      (await sharp(await applyDegradation(source, degradationParams(level, 42, 'set-0001-RECEIPT'))).stats()).channels[0]?.mean ?? Number.NaN;
    // 노이즈가 극값을 만들 수 있으므로 최솟값 대신 평균으로 비교
    expect(await mean(3)).toBeLessThan((await mean(1)) - 20);
  });
});
