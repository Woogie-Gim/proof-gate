import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { scriptArgs } from './cli-args.js';
import type { GeneratorConfigInput } from './config.js';
import { generateDataset } from './generate.js';
import { planIncrementalRender } from './render/incremental.js';
import { type RenderedFile, renderDataset, renderedFileSchema } from './render/renderer.js';

// 서류 렌더 CLI, 기본은 새 세트와 라벨이 바뀐 세트만 그리는 증분, 예: pnpm --filter eval render -- --seed 42 (--clean은 전체)

const { values } = parseArgs({
  args: scriptArgs(),
  options: {
    seed: { type: 'string', default: '42' },
    out: { type: 'string', default: 'out' },
    normal: { type: 'string' },
    'per-violation': { type: 'string' },
    limit: { type: 'string' },
    concurrency: { type: 'string', default: '4' },
    clean: { type: 'boolean', default: false },
  },
});

// 숫자가 아닌 값은 NaN으로 넘겨 설정 스키마에서 거부
const toNumber = (value: string | undefined) => (value === undefined ? undefined : Number(value));

const input: GeneratorConfigInput = { seed: Number(values.seed) };
const normalCount = toNumber(values.normal);
const perViolationCount = toNumber(values['per-violation']);
if (normalCount !== undefined) input.normalCount = normalCount;
if (perViolationCount !== undefined) input.perViolationCount = perViolationCount;

const limit = toNumber(values.limit);
if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
  throw new Error(`--limit 은 1 이상 정수: ${values.limit}`);
}

const previousManifestSchema = z.object({ config: z.object({ seed: z.number() }), files: z.array(renderedFileSchema) });

// 이전 manifest, 시드가 다르면 열화 파라미터가 달라 재사용하지 않음
async function readPrevious(renderDir: string, seed: number): Promise<RenderedFile[]> {
  const path = join(renderDir, 'manifest.json');
  if (!existsSync(path)) return [];
  const previous = previousManifestSchema.parse(JSON.parse(await readFile(path, 'utf8')));
  return previous.config.seed === seed ? previous.files : [];
}

async function main() {
  const { manifest, sets } = generateDataset(input);
  const selected = limit === undefined ? sets : sets.slice(0, limit);
  const renderDir = join(resolve(values.out), 'render');

  if (values.clean) {
    await rm(renderDir, { recursive: true, force: true });
  }
  await mkdir(renderDir, { recursive: true });

  const plan = planIncrementalRender(selected, await readPrevious(renderDir, manifest.config.seed), (relative) => existsSync(join(renderDir, relative)));
  // 다시 그릴 세트와 빠진 세트의 이전 파일은 지움, 남은 파일이 섞이지 않게 함
  await Promise.all([...plan.remove, ...plan.render.map((set) => set.setId)].map((setId) => rm(join(renderDir, setId), { recursive: true, force: true })));

  const started = Date.now();
  const rendered = plan.render.length === 0
    ? []
    : await renderDataset(plan.render, { seed: manifest.config.seed, outDir: renderDir, concurrency: Number(values.concurrency) });

  // 이전 형식 항목의 PNG 해시를 채움
  const reused = await Promise.all(
    [...plan.reuse.values()].flat().map(async (file) =>
      file.pngSha256 !== undefined
        ? file
        : { ...file, pngSha256: createHash('sha256').update(await readFile(join(renderDir, file.png))).digest('hex') }),
  );
  const bySet = new Map<string, RenderedFile[]>();
  for (const file of [...reused, ...rendered]) {
    const setId = file.png.split('/')[0] ?? '';
    bySet.set(setId, [...(bySet.get(setId) ?? []), file]);
  }
  const files = selected.flatMap((set) => bySet.get(set.setId) ?? []);

  await writeFile(
    join(renderDir, 'manifest.json'),
    `${JSON.stringify({ config: manifest.config, setCount: selected.length, files }, null, 2)}\n`,
  );

  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  console.log(
    `seed ${manifest.config.seed}, ${selected.length}세트 (재사용 ${plan.reuse.size}, 렌더 ${plan.render.length}, 삭제 ${plan.remove.length}), 문서 ${files.length / 3}건 x 3단계 -> ${renderDir} (${seconds}s)`,
  );
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
