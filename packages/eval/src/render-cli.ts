import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { scriptArgs } from './cli-args.js';
import type { GeneratorConfigInput } from './config.js';
import { generateDataset } from './generate.js';
import { renderDataset } from './render/renderer.js';

// 서류 렌더 CLI, 예: pnpm --filter eval render -- --seed 42 --limit 5

const { values } = parseArgs({
  args: scriptArgs(),
  options: {
    seed: { type: 'string', default: '42' },
    out: { type: 'string', default: 'out' },
    normal: { type: 'string' },
    'per-violation': { type: 'string' },
    limit: { type: 'string' },
    concurrency: { type: 'string', default: '4' },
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

async function main() {
  const { manifest, sets } = generateDataset(input);
  const selected = limit === undefined ? sets : sets.slice(0, limit);
  const renderDir = join(resolve(values.out), 'render');

  // 이전 실행의 남은 파일이 섞이지 않도록 렌더 폴더를 비우고 다시 생성
  await rm(renderDir, { recursive: true, force: true });
  await mkdir(renderDir, { recursive: true });

  const started = Date.now();
  const files = await renderDataset(selected, {
    seed: manifest.config.seed,
    outDir: renderDir,
    concurrency: Number(values.concurrency),
  });
  await writeFile(
    join(renderDir, 'manifest.json'),
    `${JSON.stringify({ config: manifest.config, setCount: selected.length, files }, null, 2)}\n`,
  );

  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  console.log(`seed ${manifest.config.seed}, ${selected.length}세트, 문서 ${files.length / 3}건 x 3단계 -> ${renderDir} (${seconds}s)`);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
