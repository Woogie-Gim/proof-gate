import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { scriptArgs } from './cli-args.js';
import { buildSplitManifest } from './dataset/manifest.js';
import { stratifiedSample } from './dataset/sample.js';
import { generateDataset } from './generate.js';

// 실모델 기준선 표본 매니페스트 생성 CLI (SPEC 6.6), 예: pnpm --filter eval sample -- --seed 42

const { values } = parseArgs({
  args: scriptArgs(),
  options: {
    seed: { type: 'string', default: '42' },
    'per-rule': { type: 'string', default: '3' },
    normal: { type: 'string', default: '23' },
    dir: { type: 'string', default: 'datasets/samples' },
  },
});

async function main() {
  const seed = Number(values.seed);
  const manifest = buildSplitManifest(generateDataset({ seed }), { seed });
  const sample = stratifiedSample(manifest, { seed, perRule: Number(values['per-rule']), normal: Number(values.normal) });
  const text = `${JSON.stringify(sample, null, 2)}\n`;
  const dir = resolve(values.dir);
  const path = join(dir, `${sample.name}.json`);

  console.log(`표본 ${sample.name}, 평가셋 ${sample.datasetVersion} 개발용 ${sample.sets.length}세트`);
  console.table(sample.counts);
  console.log(`우선순위 앞 11세트: ${sample.sets.slice(0, 11).map((set) => `${set.setId}(${set.scenario})`).join(', ')}`);

  if (existsSync(path)) {
    if ((await readFile(path, 'utf8')).replace(/\r\n/g, '\n') !== text) {
      throw new Error(`${path} 내용이 재생성 결과와 다름, 덮어쓰지 않음`);
    }
    console.log(`변경 없음: ${path}`);
    return;
  }
  await mkdir(dir, { recursive: true });
  await writeFile(path, text);
  console.log(`저장: ${path}`);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
