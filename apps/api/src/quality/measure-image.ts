import sharp from 'sharp';
import { z } from 'zod';
import { computeImageMetrics, type GrayImage } from './image-metrics';
import { assessQuality, QUALITY_GRADES, type QualityConfig } from './quality-score';

// 이미지 바이트를 회색조로 디코드해 품질 지표와 등급 계산 (SPEC 7.10)

const metricsSchema = z.object({ edge: z.number(), noise: z.number(), contrast: z.number(), skew: z.number(), margin: z.number() });

// QUALITY 단계 결과, 재사용 시 이 스키마로 다시 검증
export const qualityResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), version: z.string(), metrics: metricsSchema, score: z.number(), grade: z.enum(QUALITY_GRADES) }),
  z.object({ ok: z.literal(false), version: z.string(), issues: z.string() }),
]);

export type QualityResult = z.infer<typeof qualityResultSchema>;

// 흰 배경 합성, 1채널, 긴 변 maxEdge 이하로 축소 (작은 이미지는 키우지 않음)
export async function decodeGray(bytes: Buffer, maxEdge: number): Promise<GrayImage> {
  const { data, info } = await sharp(bytes)
    .flatten({ background: '#ffffff' })
    .toColourspace('b-w')
    .resize({ width: maxEdge, height: maxEdge, fit: 'inside', withoutEnlargement: true })
    .raw()
    .toBuffer({ resolveWithObject: true });
  if (info.channels !== 1) {
    throw new Error(`회색조 변환 결과 채널 수 ${info.channels}`);
  }
  return { width: info.width, height: info.height, data: new Uint8Array(data.buffer, data.byteOffset, data.length) };
}

// 디코드할 수 없는 입력은 실패 결과로 남기고 예외를 던지지 않음
export async function measureImageQuality(bytes: Buffer, config: QualityConfig): Promise<QualityResult> {
  let image: GrayImage;
  try {
    image = await decodeGray(bytes, config.resizeMaxEdge);
  } catch (error) {
    return { ok: false, version: config.version, issues: error instanceof Error ? error.message : String(error) };
  }
  const metrics = computeImageMetrics(image);
  const { score, grade } = assessQuality(metrics, config);
  return { ok: true, version: config.version, metrics, score, grade };
}
