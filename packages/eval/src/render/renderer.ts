import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { type Browser, chromium } from 'playwright';
import sharp from 'sharp';
import { documentTypeSchema } from '@proofgate/schema';
import { z } from 'zod';
import { labelHash } from '../dataset/hash.js';
import type { ClaimSetLabel, LabeledDocument } from '../label-schema.js';
import { applyDegradation, DEGRADATION_LEVELS, degradationParams, degradationParamsSchema } from './degrade.js';
import { renderPath } from './paths.js';
import { PAGE_HEIGHT, PAGE_WIDTH, renderHtml } from './templates.js';

// 라벨을 HTML 템플릿에 넣어 Playwright(Chromium)로 PNG와 PDF 생성, 열화는 sharp 후처리

// 스크린샷 배율, A4 794x1122 CSS 픽셀이 1191x1683 픽셀 PNG가 됨
export const DEVICE_SCALE_FACTOR = 1.5;

export const renderedFileSchema = z.object({
  docId: z.string(),
  type: documentTypeSchema,
  png: z.string(),
  pdf: z.string(),
  width: z.int().positive(),
  height: z.int().positive(),
  params: degradationParamsSchema,
  // 증분 렌더 판단용 라벨 해시와 PNG 바이트 해시, 이전 형식 manifest에는 없음
  labelHash: z.string().optional(),
  pngSha256: z.string().optional(),
});
export type RenderedFile = z.infer<typeof renderedFileSchema>;

export interface RenderOptions {
  seed: number;
  outDir: string;
  concurrency?: number;
}

const SCAN_PDF_JPEG_QUALITY = 85;
const SCAN_PDF_STYLE = '@page { size: A4; margin: 0; } html, body { margin: 0; } img { display: block; width: 210mm; height: 297mm; object-fit: contain; }';

async function launch(): Promise<Browser> {
  try {
    return await chromium.launch();
  } catch (error) {
    throw new Error('Chromium 실행 실패, pnpm --filter eval exec playwright install chromium 으로 브라우저 설치 필요', { cause: error });
  }
}

async function save(outDir: string, relative: string, data: Buffer): Promise<void> {
  const target = join(outDir, relative);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, data);
}

async function renderDocument(browser: Browser, setId: string, doc: LabeledDocument, options: RenderOptions): Promise<RenderedFile[]> {
  const context = await browser.newContext({
    viewport: { width: PAGE_WIDTH, height: PAGE_HEIGHT },
    deviceScaleFactor: DEVICE_SCALE_FACTOR,
  });
  const page = await context.newPage();
  const results: RenderedFile[] = [];

  try {
    for (const level of DEGRADATION_LEVELS) {
      const params = degradationParams(level, options.seed, doc.docId);
      await page.setContent(renderHtml(doc, { mergeTable: params.mergeTable }));
      const shot = await page.locator('.page').screenshot({ type: 'png' });
      const png = await applyDegradation(shot, params);

      // L1은 텍스트 레이어가 있는 원본 PDF, L2와 L3은 실제 스캐너처럼 JPEG 이미지만 담은 스캔형 PDF
      if (level !== 1) {
        const jpeg = await sharp(png).jpeg({ quality: SCAN_PDF_JPEG_QUALITY }).toBuffer();
        await page.setContent(
          `<!DOCTYPE html><html><head><style>${SCAN_PDF_STYLE}</style></head><body><img src="data:image/jpeg;base64,${jpeg.toString('base64')}"></body></html>`,
        );
      }
      const pdf = await page.pdf({ format: 'A4', printBackground: true, preferCSSPageSize: true });

      const pngPath = renderPath(setId, doc.fields.type, level, 'png');
      const pdfPath = renderPath(setId, doc.fields.type, level, 'pdf');
      await save(options.outDir, pngPath, png);
      await save(options.outDir, pdfPath, pdf);

      const { width, height } = await sharp(png).metadata();
      results.push({
        docId: doc.docId,
        type: doc.fields.type,
        png: pngPath,
        pdf: pdfPath,
        width,
        height,
        params,
        labelHash: labelHash(doc),
        pngSha256: createHash('sha256').update(png).digest('hex'),
      });
    }
  } finally {
    await context.close();
  }
  return results;
}

export async function renderDataset(sets: readonly ClaimSetLabel[], options: RenderOptions): Promise<RenderedFile[]> {
  const jobs = sets.flatMap((set) => set.documents.map((doc) => ({ setId: set.setId, doc })));
  const results: RenderedFile[][] = new Array<RenderedFile[]>(jobs.length);
  const browser = await launch();
  let next = 0;

  // 작업 순서와 무관하게 결과는 입력 순서로 정렬
  const worker = async () => {
    while (next < jobs.length) {
      const index = next;
      next += 1;
      const job = jobs[index];
      if (job !== undefined) {
        results[index] = await renderDocument(browser, job.setId, job.doc, options);
      }
    }
  };

  try {
    await Promise.all(Array.from({ length: Math.max(1, options.concurrency ?? 4) }, worker));
  } finally {
    await browser.close();
  }
  return results.flat();
}
