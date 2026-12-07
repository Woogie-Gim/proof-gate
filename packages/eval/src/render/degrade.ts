import sharp from 'sharp';
import { z } from 'zod';
import { createRng, deriveSeed, type Rng } from '../random.js';

// 열화 3단계 파라미터와 sharp 후처리, SPEC 6.3 표 기준

export const DEGRADATION_LEVELS = [1, 2, 3] as const;
export const degradationLevelSchema = z.union([z.literal(1), z.literal(2), z.literal(3)]);
export type DegradationLevel = z.infer<typeof degradationLevelSchema>;

const fractionSchema = z.number().min(0).max(0.05);

export const degradationParamsSchema = z.object({
  level: degradationLevelSchema,
  // 기울기(도), 부호 포함
  angle: z.number(),
  // 가우시안 흐림 시그마, 0이면 미적용
  blurSigma: z.number().nonnegative(),
  // 해상도 저하 배율, 축소 후 원래 크기로 복원
  scale: z.number().positive().max(1),
  // 대비 a와 밝기 b, 픽셀값 a * x + b
  contrast: z.number().positive().max(1),
  brightness: z.number().nonnegative(),
  // 픽셀 노이즈 표준편차와 노이즈 전용 시드
  noiseStd: z.number().nonnegative(),
  noiseSeed: z.int().nonnegative(),
  // 변마다 잘라낼 비율
  crop: z.object({ top: fractionSchema, right: fractionSchema, bottom: fractionSchema, left: fractionSchema }),
  // 템플릿 단계 열화
  mergeTable: z.boolean(),
});
export type DegradationParams = z.infer<typeof degradationParamsSchema>;

type Side = keyof DegradationParams['crop'];
const SIDES: readonly Side[] = ['top', 'right', 'bottom', 'left'];
const NO_CROP = { top: 0, right: 0, bottom: 0, left: 0 } as const;

// 소수 셋째 자리까지, manifest 가독성용
function uniform(rng: Rng, min: number, max: number): number {
  return Math.round((min + rng.next() * (max - min)) * 1000) / 1000;
}

function signed(rng: Rng, min: number, max: number): number {
  const magnitude = uniform(rng, min, max);
  return rng.chance(0.5) ? -magnitude : magnitude;
}

export function degradationParams(level: DegradationLevel, seed: number, docId: string): DegradationParams {
  const rng = createRng(deriveSeed(seed, 'degrade', docId, level));

  if (level === 1) {
    return {
      level, angle: 0, blurSigma: 0, scale: 1, contrast: 1, brightness: 0,
      noiseStd: 0, noiseSeed: 0, crop: { ...NO_CROP }, mergeTable: false,
    };
  }

  if (level === 2) {
    return {
      level,
      angle: signed(rng, 0.4, 1.2),
      blurSigma: uniform(rng, 0.5, 0.9),
      scale: uniform(rng, 0.8, 0.9),
      contrast: 1,
      brightness: 0,
      noiseStd: uniform(rng, 5, 9),
      noiseSeed: rng.int(0, 0x7fffffff),
      crop: { ...NO_CROP },
      mergeTable: false,
    };
  }

  const contrast = uniform(rng, 0.55, 0.7);
  const crop: Record<Side, number> = { ...NO_CROP };
  const sideCount = rng.int(1, 2);
  const sides = [...SIDES];
  for (let i = 0; i < sideCount; i += 1) {
    const [side] = sides.splice(rng.int(0, sides.length - 1), 1);
    if (side !== undefined) {
      crop[side] = uniform(rng, 0.02, 0.05);
    }
  }
  return {
    level,
    angle: signed(rng, 2, 4),
    blurSigma: uniform(rng, 1.0, 1.6),
    scale: uniform(rng, 0.55, 0.7),
    contrast,
    // 대비를 낮춘 만큼 회색으로 들뜨게 해 흰 바탕이 바래 보이도록 함
    brightness: Math.round((1 - contrast) * 255 * uniform(rng, 0.5, 0.9)),
    noiseStd: uniform(rng, 12, 18),
    noiseSeed: rng.int(0, 0x7fffffff),
    crop,
    mergeTable: true,
  };
}

// 원본 크기와 잘림 비율로 결과 크기 계산
export function degradedSize(width: number, height: number, params: DegradationParams) {
  const { top, right, bottom, left } = cropPixels(width, height, params);
  return { width: width - left - right, height: height - top - bottom };
}

function cropPixels(width: number, height: number, params: DegradationParams) {
  return {
    top: Math.round(height * params.crop.top),
    right: Math.round(width * params.crop.right),
    bottom: Math.round(height * params.crop.bottom),
    left: Math.round(width * params.crop.left),
  };
}

// 스캔본처럼 흑백 1채널로 변환, 노이즈 PNG 용량을 약 1/3로 줄임
async function grey(input: Buffer) {
  const { data, info } = await sharp(input).flatten({ background: '#ffffff' }).toColourspace('b-w').raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

// 시드 기반 가우시안 노이즈 (Box-Muller), 픽셀마다 모든 채널에 같은 값
function addNoise(pixels: Buffer, channels: number, std: number, seed: number): void {
  const rng = createRng(seed);
  for (let offset = 0; offset < pixels.length; offset += channels) {
    const u = 1 - rng.next();
    const v = rng.next();
    const delta = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v) * std;
    for (let c = 0; c < channels; c += 1) {
      const value = (pixels[offset + c] ?? 0) + delta;
      pixels[offset + c] = value < 0 ? 0 : value > 255 ? 255 : Math.round(value);
    }
  }
}

// 순서: 해상도 저하, 회전 후 원래 크기로 가운데 맞춤, 흐림, 대비, 흑백 변환, 노이즈, 잘림
export async function applyDegradation(png: Buffer, params: DegradationParams): Promise<Buffer> {
  const { width, height } = await sharp(png).metadata();
  if (params.level === 1) {
    return sharp(png).flatten({ background: '#ffffff' }).removeAlpha().png().toBuffer();
  }

  let image = await sharp(png)
    .flatten({ background: '#ffffff' })
    .resize(Math.max(1, Math.round(width * params.scale)), Math.max(1, Math.round(height * params.scale)))
    .png()
    .toBuffer();
  image = await sharp(image).resize(width, height).png().toBuffer();

  const rotated = await sharp(image).rotate(params.angle, { background: '#ffffff' }).toBuffer({ resolveWithObject: true });
  image = await sharp(rotated.data)
    .extract({
      left: Math.floor((rotated.info.width - width) / 2),
      top: Math.floor((rotated.info.height - height) / 2),
      width,
      height,
    })
    .png()
    .toBuffer();

  let pipeline = sharp(image);
  if (params.blurSigma >= 0.3) {
    pipeline = pipeline.blur(params.blurSigma);
  }
  if (params.contrast !== 1 || params.brightness !== 0) {
    pipeline = pipeline.linear(params.contrast, params.brightness);
  }
  const pixels = await grey(await pipeline.png().toBuffer());
  addNoise(pixels.data, 1, params.noiseStd, params.noiseSeed);

  const crop = cropPixels(width, height, params);
  const size = degradedSize(width, height, params);
  return sharp(pixels.data, { raw: { width: pixels.width, height: pixels.height, channels: 1 } })
    .extract({ left: crop.left, top: crop.top, width: size.width, height: size.height })
    // raw 1채널 입력도 명시하지 않으면 sRGB 3채널로 저장됨
    .toColourspace('b-w')
    .png()
    .toBuffer();
}
