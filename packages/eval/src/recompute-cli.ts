import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { scriptArgs } from './cli-args.js';
import { parseEvalCases } from './metrics/case-schema.js';
import { analyzeRealRun, renderAnalysisMarkdown } from './metrics/analysis.js';
import { computeMetrics } from './metrics/compute.js';
import { buildReport, renderMarkdown, type ReportMeta } from './metrics/report.js';

// 저장된 claim 원자료로 현재 지표 정의에 맞춰 리포트를 다시 계산 (SPEC 6.6 재집계), 파이프라인은 다시 돌리지 않음
// 예: pnpm --filter eval recompute -- out/eval/2026-12-13T04-44-32-508Z-mock-dev-injected.json --docs mock-injected

const { values, positionals } = parseArgs({
  args: scriptArgs(),
  allowPositionals: true,
  options: {
    docs: { type: 'string' },
  },
});

// pnpm --filter eval은 패키지 폴더에서 실행
const DOCS_EVAL_DIR = resolve('../../docs/eval');
const REALISTIC_MOCK_RATE = 0.03;

// meta는 원 실행 기록이므로 필수 키만 확인하고 나머지는 그대로 보존
const storedReportSchema = z.object({
  meta: z.looseObject({
    title: z.string(),
    mode: z.enum(['mock', 'real']),
    generatedAt: z.string(),
    dataset: z.looseObject({ version: z.string(), split: z.enum(['dev', 'holdout']) }),
  }),
});

async function recompute(reportPath: string): Promise<void> {
  const casesPath = reportPath.replace(/\.json$/, '.cases.json');
  if (!reportPath.endsWith('.json') || !existsSync(casesPath)) {
    throw new Error(`claim 원자료 없음: ${casesPath}`);
  }
  const stored = storedReportSchema.parse(JSON.parse(await readFile(reportPath, 'utf8')));
  const cases = parseEvalCases(JSON.parse(await readFile(casesPath, 'utf8')));
  const meta: ReportMeta = { ...(stored.meta as unknown as ReportMeta), recomputedAt: new Date().toISOString() };
  const report = buildReport(meta, computeMetrics(cases));
  // 실모델 리포트는 분석 부록도 현재 정의로 다시 계산, 비교 기준은 모의 현실화 비율 0.03 (SPEC 7.3)
  const analysis = stored.meta.mode === 'real' ? analyzeRealRun(cases, { mockRate: REALISTIC_MOCK_RATE }) : null;
  const markdown = analysis === null ? renderMarkdown(report) : `${renderMarkdown(report)}\n${renderAnalysisMarkdown(analysis)}`;

  const base = reportPath.replace(/\.json$/, '.recomputed');
  await writeFile(`${base}.json`, `${JSON.stringify(report, null, 2)}\n`);
  await writeFile(`${base}.md`, markdown);
  if (analysis !== null) await writeFile(`${base}.analysis.json`, `${JSON.stringify(analysis, null, 2)}\n`);
  const { claims } = report.metrics.overall;
  console.log(`${reportPath}: claim ${claims.claims}`);
  console.table({
    '자동 처리율 (정상 claim)': claims.autoProcessingNormal.display,
    '자동 처리율 (전체 claim)': claims.autoProcessing.display,
    '자동 승인 오류율 (핵심)': claims.autoApproveError.display,
    '비핵심 오독': claims.nonCoreMisread.display,
    '자동 승인 오류율 v1': claims.autoApproveErrorV1.display,
  });
  console.log(`  저장: ${base}.json, .md`);
  if (values.docs !== undefined) {
    await mkdir(DOCS_EVAL_DIR, { recursive: true });
    const docsPath = join(DOCS_EVAL_DIR, `${values.docs}.md`);
    await writeFile(docsPath, markdown);
    console.log(`  커밋용 요약: ${docsPath}`);
  }
}

async function main(): Promise<void> {
  if (positionals.length !== 1 || positionals[0] === undefined) {
    throw new Error('리포트 .json 경로 하나가 필요합니다');
  }
  await recompute(resolve(positionals[0]));
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
