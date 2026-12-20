import { describe, expect, it } from 'vitest';
import { brightnessQuantile, computeImageMetrics, contentMargin, contrastRatio, edgeStrength, type GrayImage, noiseSigma, skewDegrees } from './image-metrics';

function blank(width: number, height: number, value = 255): GrayImage {
  return { width, height, data: new Uint8Array(width * height).fill(value) };
}

function fillRect(image: GrayImage, x0: number, y0: number, x1: number, y1: number, value: number): void {
  for (let y = y0; y < y1; y += 1) for (let x = x0; x < x1; x += 1) image.data[y * image.width + x] = value;
}

// 글줄 흉내: degrees만큼 기운 굵기 3px 가로줄 여러 개
function linedPage(degrees: number): GrayImage {
  const image = blank(400, 400);
  const slope = Math.tan((degrees * Math.PI) / 180);
  for (let line = 0; line < 12; line += 1) {
    const baseY = 60 + line * 25;
    for (let x = 60; x < 340; x += 1) {
      const y = Math.round(baseY + (x - 200) * slope);
      fillRect(image, x, y, x + 1, y + 3, 0);
    }
  }
  return image;
}

// 결정적 의사 난수 노이즈
function withNoise(image: GrayImage, amplitude: number): GrayImage {
  let state = 12345;
  const data = image.data.map((value) => {
    state = (state * 1103515245 + 12345) % 2147483648;
    const offset = Math.round(((state / 2147483648) * 2 - 1) * amplitude);
    return Math.max(0, Math.min(255, value + offset));
  });
  return { ...image, data };
}

// 3x3 평균 흐림
function boxBlur(image: GrayImage): GrayImage {
  const data = new Uint8Array(image.data.length);
  for (let y = 0; y < image.height; y += 1) {
    for (let x = 0; x < image.width; x += 1) {
      let sum = 0;
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          const yy = Math.min(image.height - 1, Math.max(0, y + dy));
          const xx = Math.min(image.width - 1, Math.max(0, x + dx));
          sum += image.data[yy * image.width + xx] ?? 0;
        }
      }
      data[y * image.width + x] = Math.round(sum / 9);
    }
  }
  return { ...image, data };
}

describe('image-metrics', () => {
  it('균일 이미지는 경계, 노이즈, 대비가 0이고 내용이 없어 여백 0.5', () => {
    const image = blank(50, 40);
    expect(computeImageMetrics(image)).toEqual({ edge: 0, noise: 0, contrast: 0, skew: 0, margin: 0.5 });
  });

  it('밝기 분위수는 비율을 처음 채우는 밝기', () => {
    const image = blank(10, 10);
    fillRect(image, 0, 0, 10, 1, 0);
    expect(brightnessQuantile(image, 0.05)).toBe(0);
    expect(brightnessQuantile(image, 0.5)).toBe(255);
    expect(contrastRatio(image)).toBe(1);
  });

  it('흐리면 경계 기울기가 낮아짐', () => {
    const sharp = linedPage(0);
    expect(edgeStrength(sharp)).toBeGreaterThan(edgeStrength(boxBlur(sharp)));
  });

  it('노이즈를 더하면 노이즈 추정이 커지고 깨끗한 글줄은 거의 0', () => {
    const clean = linedPage(0);
    expect(noiseSigma(clean)).toBeLessThan(1);
    expect(noiseSigma(withNoise(clean, 20))).toBeGreaterThan(noiseSigma(withNoise(clean, 5)));
  });

  it.each([0, 1.5, -2.3, 3.7])('기운 글줄 %f도를 0.2도 안으로 추정', (degrees) => {
    expect(Math.abs(skewDegrees(linedPage(degrees)) - Math.abs(degrees))).toBeLessThanOrEqual(0.2);
  });

  it('범위 밖 기울기는 5도로 포화', () => {
    expect(skewDegrees(linedPage(8))).toBeLessThanOrEqual(5);
  });

  it('여백은 내용 경계 상자에서 가장 가까운 변까지 비율', () => {
    const centered = blank(200, 100);
    fillRect(centered, 40, 30, 160, 70, 0);
    expect(contentMargin(centered)).toBeCloseTo(0.2, 2);

    const touching = blank(200, 100);
    fillRect(touching, 0, 30, 160, 70, 0);
    expect(contentMargin(touching)).toBe(0);
  });

  it('버퍼 크기가 맞지 않으면 오류', () => {
    expect(() => edgeStrength({ width: 10, height: 10, data: new Uint8Array(5) })).toThrow('이미지 크기 오류');
  });
});
