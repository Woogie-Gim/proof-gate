import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { assertTuningInput, scriptArgs, splitManifestSchema } from '@proofgate/eval';
import { z } from 'zod';
import { decodeGray } from '../src/quality/measure-image';
import { computeImageMetrics } from '../src/quality/image-metrics';
import { assessQuality, loadQualityConfig, QUALITY_GRADES, QUALITY_METRICS, type QualityConfig, type QualityGrade } from '../src/quality/quality-score';

// 개발용 렌더 PNG의 품질 지표 분포와 단계별 등급 분포 (SPEC 7.10), 홀드아웃 PNG는 열지 않음
// 예: pnpm --filter api quality:measure -- --docs
//     pnpm --filter api quality:measure -- --from packages/eval/out/quality/<파일>.json --docs  (저장된 지표로 등급만 다시 계산)

const REPO_ROOT = resolve(__dirname, '../../..');
const EVAL_OUT = join(REPO_ROOT, 'packages/eval/out');
const RENDER_DIR = join(EVAL_OUT, 'render');
const QUALITY_OUT = join(EVAL_OUT, 'quality');
const DEFAULT_MANIFEST = 'packages/eval/datasets/seed42-n240-4b91f2e3.json';

const { values } = parseArgs({
  args: scriptArgs(),
  options: {
    manifest: { type: 'string', default: DEFAULT_MANIFEST },
    config: { type: 'string', default: 'config/quality.json' },
    from: { type: 'string' },
    limit: { type: 'string' },
    docs: { type: 'boolean', default: false },
  },
});

const renderManifestSchema = z.object({
  files: z.array(z.object({ docId: z.string(), type: z.string(), png: z.string(), params: z.object({ level: z.int() }) })),
});

const sampleSchema = z.object({
  setId: z.string(),
  docId: z.string(),
  type: z.string(),
  level: z.int(),
  metrics: z.object({ edge: z.number(), noise: z.number(), contrast: z.number(), skew: z.number(), margin: z.number() }),
});
type Sample = z.infer<typeof sampleSchema>;

const savedSchema = z.object({ datasetVersion: z.string(), measuredAt: z.string(), samples: z.array(sampleSchema) });

function quantile(sorted: readonly number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(p * sorted.length)))] ?? Number.NaN;
}

function fmt(value: number, digits = 2): string {
  return Number.isFinite(value) ? value.toFixed(digits) : '-';
}

async function measure(setIds: ReadonlySet<string>, config: QualityConfig): Promise<Sample[]> {
  const manifestPath = join(RENDER_DIR, 'manifest.json');
  if (!existsSync(manifestPath)) throw new Error('렌더 결과 없음, pnpm --filter eval render -- --seed 42 먼저 실행');
  const files = renderManifestSchema.parse(JSON.parse(await readFile(manifestPath, 'utf8'))).files.filter((file) => setIds.has(file.png.split('/')[0] ?? ''));
  const samples: Sample[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < files.length) {
      const file = files[next];
      next += 1;
      if (file === undefined) continue;
      const image = await decodeGray(await readFile(join(RENDER_DIR, file.png)), config.resizeMaxEdge);
      samples.push({ setId: file.png.split('/')[0] ?? '', docId: file.docId, type: file.type, level: file.params.level, metrics: computeImageMetrics(image) });
      if (samples.length % 200 === 0) console.log(`측정 ${samples.length}/${files.length}`);
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  return samples.sort((a, b) => a.docId.localeCompare(b.docId) || a.level - b.level);
}

function renderMarkdown(samples: readonly Sample[], config: QualityConfig, datasetVersion: string, measuredAt: string): string {
  const levels = [...new Set(samples.map((sample) => sample.level))].sort();
  const assessed = samples.map((sample) => ({ ...sample, ...assessQuality(sample.metrics, config) }));
  const lines: string[] = [];
  lines.push('# 개발용 이미지 품질 분포', '');
  lines.push(`평가셋 ${datasetVersion} 개발용 분할, 렌더 PNG ${samples.length}장, 측정 ${measuredAt}, 품질 설정 ${config.version}. 홀드아웃 PNG는 열지 않았습니다(SPEC 6.8, 7.10).`, '');
  lines.push('## 지표 분포 (p5 / p50 / p95)', '');
  lines.push(`| 지표 | ${levels.map((level) => `L${level}`).join(' | ')} | 정규화 [bad, good] | 가중치 |`);
  lines.push(`| --- | ${levels.map(() => '---').join(' | ')} | --- | --- |`);
  for (const metric of QUALITY_METRICS) {
    const cells = levels.map((level) => {
      const sorted = samples.filter((sample) => sample.level === level).map((sample) => sample.metrics[metric]).sort((a, b) => a - b);
      return `${fmt(quantile(sorted, 0.05))} / ${fmt(quantile(sorted, 0.5))} / ${fmt(quantile(sorted, 0.95))}`;
    });
    const rule = config.metrics[metric];
    lines.push(`| ${metric} | ${cells.join(' | ')} | [${rule.bad}, ${rule.good}] | ${rule.weight} |`);
  }
  const scoreCells = levels.map((level) => {
    const sorted = assessed.filter((sample) => sample.level === level).map((sample) => sample.score).sort((a, b) => a - b);
    return `${fmt(quantile(sorted, 0.05), 3)} / ${fmt(quantile(sorted, 0.5), 3)} / ${fmt(quantile(sorted, 0.95), 3)}`;
  });
  lines.push(`| 품질 점수 | ${scoreCells.join(' | ')} | | |`, '');
  lines.push(`## 단계별 등급 분포 (good ≥ ${config.grades.good}, fair ≥ ${config.grades.fair})`, '');
  lines.push('| 단계 | 양호 | 보통 | 불량 | 점수 최소 | 점수 최대 |', '| --- | --- | --- | --- | --- | --- |');
  for (const level of levels) {
    const group = assessed.filter((sample) => sample.level === level);
    const count = (grade: QualityGrade): string => {
      const n = group.filter((sample) => sample.grade === grade).length;
      return `${n} (${((100 * n) / group.length).toFixed(1)}%)`;
    };
    const scores = group.map((sample) => sample.score);
    lines.push(`| L${level} | ${QUALITY_GRADES.map(count).join(' | ')} | ${fmt(Math.min(...scores), 3)} | ${fmt(Math.max(...scores), 3)} |`);
  }
  lines.push('', '## 문서 유형별 불량 비율', '', `| 유형 | ${levels.map((level) => `L${level}`).join(' | ')} |`, `| --- | ${levels.map(() => '---').join(' | ')} |`);
  for (const type of [...new Set(samples.map((sample) => sample.type))].sort()) {
    const cells = levels.map((level) => {
      const group = assessed.filter((sample) => sample.level === level && sample.type === type);
      return `${group.filter((sample) => sample.grade === 'poor').length}/${group.length}`;
    });
    lines.push(`| ${type} | ${cells.join(' | ')} |`);
  }
  lines.push('', '등급은 합성 열화 단계를 구분하는 값이며 실제 스캔 품질과 어긋날 수 있습니다(SPEC 7.10 한계).', '');
  return lines.join('\n');
}

async function main(): Promise<void> {
  const config = loadQualityConfig(values.config);
  const splitManifest = splitManifestSchema.parse(JSON.parse(await readFile(resolve(REPO_ROOT, values.manifest), 'utf8')));
  let samples: Sample[];
  let measuredAt: string;
  if (values.from !== undefined) {
    const saved = savedSchema.parse(JSON.parse(await readFile(resolve(REPO_ROOT, values.from), 'utf8')));
    if (saved.datasetVersion !== splitManifest.version) throw new Error(`저장된 지표의 평가셋 ${saved.datasetVersion}과 매니페스트 ${splitManifest.version}가 다름`);
    assertTuningInput(saved.samples, splitManifest);
    samples = saved.samples;
    measuredAt = saved.measuredAt;
  } else {
    const limit = values.limit === undefined ? Number.POSITIVE_INFINITY : Number(values.limit);
    const dev = splitManifest.sets.filter((set) => set.split === 'dev').slice(0, limit);
    // 파일을 열기 전에 분할 확인
    assertTuningInput(dev, splitManifest);
    measuredAt = new Date().toISOString();
    samples = await measure(new Set(dev.map((set) => set.setId)), config);
    await mkdir(QUALITY_OUT, { recursive: true });
    const outPath = join(QUALITY_OUT, `${measuredAt.replace(/[:.]/g, '-')}-quality-dev.json`);
    await writeFile(outPath, `${JSON.stringify({ datasetVersion: splitManifest.version, measuredAt, samples }, null, 2)}\n`);
    console.log(`지표 원자료 ${outPath}`);
  }
  const markdown = renderMarkdown(samples, config, splitManifest.version, measuredAt);
  console.log(markdown);
  if (values.docs) {
    const docPath = join(REPO_ROOT, 'docs/eval/quality-dev.md');
    await writeFile(docPath, markdown);
    console.log(`문서 저장 ${docPath}`);
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
