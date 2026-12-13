import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { scriptArgs } from './cli-args.js';
import { buildSplitManifest, manifestFileName } from './dataset/manifest.js';
import { generateDataset } from './generate.js';

// 분할 매니페스트 생성 CLI, 예: pnpm --filter eval split -- --seed 42 (--check는 쓰지 않고 확인만)

const { values } = parseArgs({
  args: scriptArgs(),
  options: {
    seed: { type: 'string', default: '42' },
    'split-seed': { type: 'string' },
    dir: { type: 'string', default: 'datasets' },
    check: { type: 'boolean', default: false },
  },
});

async function main() {
  const seed = Number(values.seed);
  const manifest = buildSplitManifest(generateDataset({ seed }), { seed: Number(values['split-seed'] ?? seed) });
  const text = `${JSON.stringify(manifest, null, 2)}\n`;
  const dir = resolve(values.dir);
  const path = join(dir, manifestFileName(manifest.version));

  console.log(`평가셋 ${manifest.version}, ${manifest.sets.length}세트`);
  console.table(manifest.counts);

  if (existsSync(path)) {
    // 한 번 고정한 분할은 덮어쓰지 않음, 같은 버전인데 내용이 다르면 생성 코드 이상
    if ((await readFile(path, 'utf8')).replace(/\r\n/g, '\n') !== text) {
      throw new Error(`${path} 내용이 재생성 결과와 다름, 덮어쓰지 않음`);
    }
    console.log(`변경 없음: ${path}`);
    return;
  }
  if (values.check) {
    throw new Error(`매니페스트 없음: ${path}, pnpm --filter eval split -- --seed ${seed} 실행 후 커밋`);
  }
  await mkdir(dir, { recursive: true });
  await writeFile(path, text);
  console.log(`저장: ${path}`);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
