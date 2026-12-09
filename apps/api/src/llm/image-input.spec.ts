import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { prepareImage, UnsupportedInputError } from './image-input';

function blankImage(width: number, height: number, format: 'png' | 'jpeg'): Promise<Buffer> {
  const image = sharp({ create: { width, height, channels: 3, background: '#ffffff' } });
  return (format === 'png' ? image.png() : image.jpeg()).toBuffer();
}

describe('prepareImage', () => {
  it('긴 변을 상한으로 비율 유지 축소한다', async () => {
    const result = await prepareImage(await blankImage(2000, 1000, 'png'), 'image/png', 1500);
    expect([result.width, result.height]).toEqual([1500, 750]);
  });

  it('세로가 긴 렌더 서류 크기(1191x1683)는 세로 1500으로 줄인다', async () => {
    const result = await prepareImage(await blankImage(1191, 1683, 'png'), 'image/png', 1500);
    expect(result.height).toBe(1500);
    expect(result.width).toBe(1061);
  });

  it('상한보다 작은 이미지는 키우지 않는다', async () => {
    const result = await prepareImage(await blankImage(800, 600, 'png'), 'image/png', 1500);
    expect([result.width, result.height]).toEqual([800, 600]);
  });

  it('JPEG도 PNG로 바꿔 보낸다', async () => {
    const result = await prepareImage(await blankImage(400, 300, 'jpeg'), 'image/jpeg', 1500);
    expect((await sharp(result.png).metadata()).format).toBe('png');
  });

  it('PDF는 지원하지 않는다', async () => {
    await expect(prepareImage(Buffer.from('%PDF-1.7'), 'application/pdf', 1500)).rejects.toBeInstanceOf(UnsupportedInputError);
  });
});
