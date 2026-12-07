import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Browser, chromium } from 'playwright';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateDataset } from '../generate.js';
import { DEGRADATION_LEVELS, degradationParams, degradedSize } from './degrade.js';
import { labelFieldPaths } from './field-paths.js';
import { parseWon } from './format.js';
import { DEVICE_SCALE_FACTOR, type RenderedFile, renderDataset } from './renderer.js';
import { PAGE_HEIGHT, PAGE_WIDTH, renderHtml } from './templates.js';

// Chromium이 설치되지 않은 환경에서는 전체 건너뜀
const hasChromium = existsSync(chromium.executablePath());

const SEED = 7;
const { sets } = generateDataset({ seed: SEED, normalCount: 1, perViolationCount: 1 });
// 정상 세트와 표 병합이 들어가는 세부내역서가 있는 세트 하나씩
const sample = sets.filter((set) => set.scenario === 'NORMAL' || set.scenario === 'R-01');
const documents = sample.flatMap((set) => set.documents);

const CROP_LIMIT = 0.05;

describe.skipIf(!hasChromium)('브라우저 표시값', () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await chromium.launch();
  });

  afterAll(async () => {
    await browser.close();
  });

  it.each(documents.flatMap((doc) => [false, true].map((mergeTable) => [doc.docId, mergeTable, doc] as const)))(
    '%s mergeTable=%s 값이 보이고 잘림 여백 안쪽에 있음',
    async (_docId, mergeTable, doc) => {
      const page = await browser.newPage({ viewport: { width: PAGE_WIDTH, height: PAGE_HEIGHT } });
      try {
        await page.setContent(renderHtml(doc, { mergeTable }));
        for (const [path, value] of labelFieldPaths(doc.fields)) {
          const element = page.locator(`[data-field="${path}"]`);
          const text = await element.innerText();
          expect(typeof value === 'number' ? parseWon(text) : text, path).toBe(value);

          const box = await element.boundingBox();
          expect(box, path).not.toBeNull();
          if (box) {
            expect(box.x, path).toBeGreaterThan(PAGE_WIDTH * CROP_LIMIT);
            expect(box.x + box.width, path).toBeLessThan(PAGE_WIDTH * (1 - CROP_LIMIT));
            expect(box.y, path).toBeGreaterThan(PAGE_HEIGHT * CROP_LIMIT);
            expect(box.y + box.height, path).toBeLessThan(PAGE_HEIGHT * (1 - CROP_LIMIT));
          }
        }
        // 내용이 A4 한 장을 넘지 않음
        const overflow = await page.locator('.page').evaluate((el) => el.scrollHeight > el.clientHeight);
        expect(overflow).toBe(false);
      } finally {
        await page.close();
      }
    },
  );
});

describe.skipIf(!hasChromium)('renderDataset 출력 파일', () => {
  let outDir: string;
  let files: RenderedFile[];

  beforeAll(async () => {
    outDir = await mkdtemp(join(tmpdir(), 'proofgate-render-'));
    files = await renderDataset(sample, { seed: SEED, outDir, concurrency: 2 });
  });

  afterAll(async () => {
    await rm(outDir, { recursive: true, force: true });
  });

  it('문서마다 3단계 PNG와 PDF 생성', () => {
    expect(files).toHaveLength(documents.length * DEGRADATION_LEVELS.length);
    for (const file of files) {
      expect(existsSync(join(outDir, file.png)), file.png).toBe(true);
      expect(existsSync(join(outDir, file.pdf)), file.pdf).toBe(true);
    }
  });

  it('PNG 크기는 A4 스크린샷 크기에서 잘림만 반영', async () => {
    const width = Math.round(PAGE_WIDTH * DEVICE_SCALE_FACTOR);
    const height = Math.round(PAGE_HEIGHT * DEVICE_SCALE_FACTOR);
    for (const file of files) {
      const meta = await sharp(join(outDir, file.png)).metadata();
      const expected = degradedSize(width, height, file.params);
      expect({ width: meta.width, height: meta.height }, file.png).toEqual(expected);
      expect({ width: file.width, height: file.height }).toEqual(expected);
    }
  });

  it('PDF는 유효한 헤더로 시작', async () => {
    for (const file of files) {
      const head = (await readFile(join(outDir, file.pdf))).subarray(0, 5).toString('latin1');
      expect(head, file.pdf).toBe('%PDF-');
    }
  });

  it('기록된 열화 파라미터는 같은 시드로 다시 계산한 값과 같음', () => {
    for (const file of files) {
      expect(file.params).toEqual(degradationParams(file.params.level, SEED, file.docId));
    }
  });
});
