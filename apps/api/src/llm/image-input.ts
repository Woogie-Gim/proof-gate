import sharp from 'sharp';

// 이번 주차 모델 입력은 래스터 이미지만, PDF는 분류 실패로 처리 (SPEC 7.4)
export class UnsupportedInputError extends Error {
  constructor(mimeType: string) {
    super(`지원하지 않는 모델 입력 형식: ${mimeType} (PNG, JPEG만 지원)`);
    this.name = 'UnsupportedInputError';
  }
}

export interface PreparedImage {
  png: Buffer;
  width: number;
  height: number;
}

const RASTER_TYPES = new Set(['image/png', 'image/jpeg']);

// PNG로 변환하고 긴 변을 maxEdge 이하로 비율 유지 축소, 작은 이미지는 키우지 않음
export async function prepareImage(bytes: Uint8Array, mimeType: string, maxEdge: number): Promise<PreparedImage> {
  if (!RASTER_TYPES.has(mimeType)) {
    throw new UnsupportedInputError(mimeType);
  }
  const { data, info } = await sharp(bytes)
    .resize({ width: maxEdge, height: maxEdge, fit: 'inside', withoutEnlargement: true })
    .png()
    .toBuffer({ resolveWithObject: true });
  return { png: data, width: info.width, height: info.height };
}
