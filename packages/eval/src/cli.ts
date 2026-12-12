import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { scriptArgs } from './cli-args.js';
import type { GeneratorConfigInput } from './config.js';
import { generateDataset } from './generate.js';

// 합성 라벨 생성 CLI, 예: pnpm --filter eval generate -- --seed 42 --out out

const { values } = parseArgs({
  args: scriptArgs(),
  options: {
    seed: { type: 'string', default: '42' },
    out: { type: 'string', default: 'out' },
    normal: { type: 'string' },
    'per-violation': { type: 'string' },
  },
});

// 숫자가 아닌 값은 NaN으로 넘겨 설정 스키마에서 거부
const toNumber = (value: string | undefined) => (value === undefined ? undefined : Number(value));

const input: GeneratorConfigInput = { seed: Number(values.seed) };
const normalCount = toNumber(values.normal);
const perViolationCount = toNumber(values['per-violation']);
if (normalCount !== undefined) input.normalCount = normalCount;
if (perViolationCount !== undefined) input.perViolationCount = perViolationCount;

async function main() {
  const { manifest, sets } = generateDataset(input);
  const outDir = resolve(values.out);
  const labelsDir = join(outDir, 'labels');

  // 이전 실행의 남은 세트가 섞이지 않도록 라벨 폴더를 비우고 다시 생성
  await rm(labelsDir, { recursive: true, force: true });
  await mkdir(labelsDir, { recursive: true });
  await Promise.all(
    sets.map((set) => writeFile(join(labelsDir, `${set.setId}.json`), `${JSON.stringify(set, null, 2)}\n`)),
  );
  await writeFile(join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

  console.log(`seed ${manifest.config.seed}, ${manifest.setCount}세트 -> ${outDir}`);
  console.table(manifest.scenarioCounts);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
