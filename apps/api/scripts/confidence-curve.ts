import './no-network';
import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  assertTuningInput,
  type ClaimSetLabel,
  claimSetLabelSchema,
  compareFields,
  computeMetrics,
  type CurveReport,
  type CurveSeries,
  candidateIntervals,
  DEFAULT_CANDIDATE_RULE,
  type EvalCase,
  parseEvalCases,
  pointAt,
  renderCurveMarkdown,
  renderCurveSvg,
  sameValue,
  scriptArgs,
  splitManifestSchema,
  sweepThresholds,
  thresholdGrid,
} from '@proofgate/eval';
import { documentSchemas, type DocumentType, documentTypeSchema, type ExtractedDocument } from '@proofgate/schema';
import sharp from 'sharp';
import { z } from 'zod';
import { type ConfidenceConfig, fieldGroupOf, loadConfidenceConfig } from '../src/confidence/confidence-config';
import { type ConfidencePreset, confidencePreset } from '../src/confidence/confidence-presets';
import type { QualityInput } from '../src/confidence/continuous-confidence';
import { findFormatViolations } from '../src/confidence/format-check';
import { type FieldJudgment, selectJudgeTargets } from '../src/confidence/judge-signal';
import { confidenceBreakpoints, type PreparedClaim, prepareClaims, type RecomputeClaim, type RecomputeDocument, routeAt, type SignalConfig } from '../src/confidence/recompute-claims';
import { injectionProfile, planInjections } from '../src/llm/error-injection';
import { callValidated } from '../src/llm/llm-call';
import type { MockFixtureIndex } from '../src/llm/mock-fixtures';
import { MockLlmProvider } from '../src/llm/mock-llm.provider';
import { judgeOutputSchema } from '../src/llm/prompts/judge.v1';
import { assessQuality, loadQualityConfig } from '../src/quality/quality-score';
import type { RuleConfig } from '../src/rules/rule-types';

// 저장된 실모델 결과와 판정으로 신뢰도 임계값 곡선을 다시 계산 (SPEC 6.7), 모델 API와 DB를 쓰지 않음
// 모의 곡선은 저장된 모의 실행을 주입 시드로 재연해 같은 방식으로 계산 (가정 의존, 참고용)
// 예: pnpm --filter api curve -- --docs

const REPO_ROOT = resolve(__dirname, '../../..');
const EVAL_OUT = join(REPO_ROOT, 'packages/eval/out');
const DOCS_EVAL = join(REPO_ROOT, 'docs/eval');

const { values } = parseArgs({
  args: scriptArgs(),
  options: {
    manifest: { type: 'string', default: 'packages/eval/datasets/seed42-n240-4b91f2e3.json' },
    real: { type: 'string', default: 'packages/eval/out/eval/2026-12-18T09-01-08-543Z-real-dev-real.cases.json' },
    judge: { type: 'string', default: 'packages/eval/out/judge/2026-12-18T09-28-51-529Z-judge-real.json' },
    quality: { type: 'string' },
    'mock-none': { type: 'string', default: 'packages/eval/out/eval/2026-12-18T09-12-02-466Z-mock-dev-injected.cases.json' },
    'mock-judge': { type: 'string', default: 'packages/eval/out/eval/2026-12-18T09-26-21-496Z-mock-dev-injected-judge.cases.json' },
    'judge-error-rate': { type: 'string', default: '0.1' },
    'skip-mock': { type: 'boolean', default: false },
    docs: { type: 'boolean', default: false },
  },
});

const COMPARE_AT = [0.8, 0.85, 0.9];
const TABLE_THRESHOLDS = thresholdGrid(0.02).filter((t) => t >= 0.5);
const REVIEW_PROBE = 'set-0041';

const judgeTrialSchema = z.object({
  setId: z.string(),
  level: z.int(),
  docId: z.string(),
  field: z.string(),
  ok: z.boolean(),
  value: z.unknown(),
  attempts: z.int(),
  outcome: z.string(),
});
const renderManifestSchema = z.object({
  files: z.array(z.object({ docId: z.string(), png: z.string(), pngSha256: z.string(), params: z.object({ level: z.int() }) })),
});
const qualitySamplesSchema = z.object({
  datasetVersion: z.string(),
  samples: z.array(z.object({ setId: z.string(), docId: z.string(), level: z.int(), metrics: z.object({ edge: z.number(), noise: z.number(), contrast: z.number(), skew: z.number(), margin: z.number() }) })),
});
const reportMetaSchema = z.object({ meta: z.object({ rules: z.object({ claimDeadlineYears: z.number(), autoApproveLimit: z.number() }) }) });

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(resolve(REPO_ROOT, path), 'utf8'));
}

function gitCommit(): string {
  const head = execSync('git rev-parse --short HEAD', { cwd: REPO_ROOT }).toString().trim();
  const dirty = execSync('git status --porcelain --untracked-files=no -- . ":!docs/eval"', { cwd: REPO_ROOT }).toString().trim();
  return dirty === '' ? head : `${head} (커밋 안 된 변경 있음)`;
}

async function latestQualityFile(): Promise<string> {
  if (values.quality !== undefined) return values.quality;
  const dir = join(EVAL_OUT, 'quality');
  const files = (await readdir(dir)).filter((name) => name.endsWith('-quality-dev.json')).sort();
  const last = files.at(-1);
  if (last === undefined) throw new Error('품질 지표 원자료 없음, pnpm --filter api quality:measure 먼저 실행');
  return join(dir, last);
}

// 업로드 순서: 단계마다 R-03 외 세트 먼저, 이어서 R-03 세트, 각각 세트 ID 순 (eval-run과 같음)
function uploadOrder(labels: readonly ClaimSetLabel[]): Map<string, number> {
  const sorted = [...labels].sort((a, b) => Number(a.scenario === 'R-03') - Number(b.scenario === 'R-03') || a.setId.localeCompare(b.setId));
  return new Map(sorted.map((label, index) => [label.setId, index]));
}

function signalConfigs(confidence: ConfidenceConfig): SignalConfig[] {
  const one = { name: 1, items: 1, account: 1, numeric: 1 };
  const scale = (factor: number): ConfidenceConfig['qualityWeights'] => {
    const scaled = (weights: typeof one) => Object.fromEntries(Object.entries(weights).map(([key, w]) => [key, Math.min(1, w * factor)])) as typeof one;
    return { agree: scaled(confidence.qualityWeights.agree), adopted: scaled(confidence.qualityWeights.adopted) };
  };
  // A, B, C는 파이프라인과 같은 프리셋 (SPEC 7.5)
  const preset = (key: ConfidencePreset) => {
    const { confidence: presetConfidence, judgeEnabled } = confidencePreset(confidence, key);
    return { judge: { enabled: judgeEnabled, adoptedConfidence: 0.9 }, confidence: presetConfidence };
  };
  const judgeOn = { enabled: true, adoptedConfidence: 0.9 };
  const b = preset('B');
  return [
    { key: 'A', label: 'A 2회 비교만', ...preset('A') },
    { key: 'B', label: 'B 판정 추가', ...b },
    { key: 'B+F', label: 'B + 형식 검사', judge: b.judge, confidence: { ...b.confidence, formats: confidence.formats } },
    { key: 'C', label: 'C 판정+품질+형식', ...preset('C') },
    { key: 'C-strict', label: 'C 엄격 (불량 일치 이름 상한 0.7)', judge: judgeOn, confidence: { ...confidence, poorAgreeCap: { ...one, name: 0.7 } } },
    { key: 'C-half', label: 'C 가중치 절반', judge: judgeOn, confidence: { ...confidence, qualityWeights: scale(0.5) } },
    { key: 'C-double', label: 'C 가중치 2배', judge: judgeOn, confidence: { ...confidence, qualityWeights: scale(2) } },
  ];
}

interface Inputs {
  manifest: z.infer<typeof splitManifestSchema>;
  pngHash: Map<string, string>;
  quality: Map<string, QualityInput>;
  qualityConfig: ReturnType<typeof loadQualityConfig>;
}

function key(docId: string, level: number): string {
  return `${docId}|L${level}`;
}

async function loadInputs(): Promise<Inputs> {
  const manifest = splitManifestSchema.parse(await readJson(values.manifest));
  const render = renderManifestSchema.parse(await readJson('packages/eval/out/render/manifest.json'));
  const pngHash = new Map(render.files.map((file) => [key(file.docId, file.params.level), file.pngSha256]));
  const qualityConfig = loadQualityConfig('config/quality.json');
  const saved = qualitySamplesSchema.parse(await readJson(await latestQualityFile()));
  if (saved.datasetVersion !== manifest.version) throw new Error(`품질 지표 평가셋 ${saved.datasetVersion} != ${manifest.version}`);
  assertTuningInput(saved.samples, manifest);
  const quality = new Map(
    saved.samples.map((sample) => {
      const { score, grade } = assessQuality(sample.metrics, qualityConfig);
      return [key(sample.docId, sample.level), { score, grade, known: true } satisfies QualityInput];
    }),
  );
  return { manifest, pngHash, quality, qualityConfig };
}

function qualityOf(inputs: Inputs, docId: string, level: number): QualityInput {
  const found = inputs.quality.get(key(docId, level));
  if (found === undefined) throw new Error(`품질 지표 없음 ${docId} L${level}`);
  return found;
}

function fileHashOf(inputs: Inputs, docId: string, level: number): string {
  const found = inputs.pngHash.get(key(docId, level));
  if (found === undefined) throw new Error(`렌더 파일 없음 ${docId} L${level}`);
  return found;
}

// 실모델: 저장된 두 회차와 판정, 판정 대상인데 판정이 없는 필드는 판정 없음
async function realClaims(inputs: Inputs): Promise<{ claims: RecomputeClaim[]; stored: EvalCase[]; rules: RuleConfig; judged: number }> {
  const stored = parseEvalCases(await readJson(values.real));
  assertTuningInput(stored, inputs.manifest);
  const trials = z.object({ trials: z.array(judgeTrialSchema) }).parse(await readJson(values.judge)).trials;
  assertTuningInput(trials, inputs.manifest);
  const rules = reportMetaSchema.parse(await readJson(values.real.replace(/\.cases\.json$/, '.json'))).meta.rules;
  const order = uploadOrder(stored.map((c) => c.label));
  const claims = stored.map((c): RecomputeClaim => ({
    setId: c.setId,
    level: c.level,
    label: c.label,
    order: order.get(c.setId) ?? 0,
    documents: c.documents.map((doc): RecomputeDocument => ({
      docId: doc.docId,
      predictedType: doc.predictedType,
      fileHash: fileHashOf(inputs, doc.docId, c.level),
      runs: (doc.runs ?? []).map((run) => (run.ok ? run.fields : null)),
      judgments: trials
        .filter((trial) => trial.docId === doc.docId && trial.level === c.level)
        .map((trial): FieldJudgment => ({ field: trial.field, ok: trial.ok, value: trial.value ?? null, attempts: trial.attempts })),
      quality: qualityOf(inputs, doc.docId, c.level),
      injected: [],
    })),
  }));
  return { claims, stored, rules, judged: trials.length };
}

const mockInput = (fileHash: string) => ({ fileHash, bytes: Buffer.alloc(0), mimeType: 'image/png' });

// 모의: 파이프라인과 같은 순서로 모의 제공자를 불러 두 회차와 판정을 재연
async function mockClaims(inputs: Inputs): Promise<RecomputeClaim[]> {
  const devIds = inputs.manifest.sets.filter((set) => set.split === 'dev').map((set) => set.setId);
  const labels = await Promise.all(devIds.map(async (id) => claimSetLabelSchema.parse(await readJson(`packages/eval/out/labels/${id}.json`))));
  assertTuningInput(labels, inputs.manifest);
  // eval-run과 같은 픽스처 인덱스: 렌더 PNG 해시 -> 정답 라벨
  const fixtures: MockFixtureIndex = {};
  for (const level of [1, 2, 3]) {
    for (const label of labels) {
      for (const doc of label.documents) fixtures[fileHashOf(inputs, doc.docId, level)] = { setId: label.setId, docId: doc.docId, level, fields: doc.fields };
    }
  }
  const injection = { ...injectionProfile('realistic', 42), judgeErrorRate: Number(values['judge-error-rate']) };
  const provider = new MockLlmProvider(fixtures, injection);
  const order = uploadOrder(labels);
  const claims: RecomputeClaim[] = [];
  for (const level of [1, 2, 3]) {
    for (const label of labels) {
      const documents: RecomputeDocument[] = [];
      for (const doc of label.documents) {
        const fileHash = fileHashOf(inputs, doc.docId, level);
        const input = mockInput(fileHash);
        const classified = await callValidated((context) => provider.classify(input, context), documentTypeSchema);
        const type: DocumentType | null = classified.ok ? classified.value : null;
        const runs: (ExtractedDocument | null)[] = [];
        const judgments: FieldJudgment[] = [];
        if (type !== null) {
          for (const runNo of [1, 2]) {
            const output = await callValidated((context) => provider.extract(input, type, runNo, context), documentSchemas[type]);
            runs.push(output.ok ? output.value : null);
          }
          const [run1 = null, run2 = null] = runs;
          for (const field of selectJudgeTargets(type, run1, run2)) {
            const candidates = [run1, run2].map((run) => (run as Record<string, unknown> | null)?.[field] ?? null);
            const output = await callValidated((context) => provider.judgeField(input, type, field, { ...context, documentId: null, candidates }), judgeOutputSchema(type, field));
            judgments.push({ field, ok: output.ok, value: output.ok ? (output.value.value ?? null) : null, attempts: output.attempts });
          }
        }
        documents.push({ docId: doc.docId, predictedType: type, fileHash, runs, judgments, quality: qualityOf(inputs, doc.docId, level), injected: planInjections(injection, fileHash, level) });
      }
      claims.push({ setId: label.setId, level, label, order: order.get(label.setId) ?? 0, documents });
    }
  }
  return claims;
}

// 재계산 분기와 저장된 실행 결과 대조
function compareWithStored(recomputed: readonly EvalCase[], stored: readonly EvalCase[]): { claims: number; routeMismatch: string[]; reasonMismatch: string[]; fieldMismatch: string[] } {
  const index = new Map(stored.map((c) => [`${c.setId}|${c.level}`, c]));
  const routeMismatch: string[] = [];
  const reasonMismatch: string[] = [];
  const fieldMismatch: string[] = [];
  for (const c of recomputed) {
    const original = index.get(`${c.setId}|${c.level}`);
    if (original === undefined) {
      routeMismatch.push(`${c.setId} L${c.level} 저장 결과 없음`);
      continue;
    }
    if (original.route !== c.route) routeMismatch.push(`${c.setId} L${c.level} ${original.route} -> ${c.route}`);
    for (const doc of c.documents) {
      const before = original.documents.find((d) => d.docId === doc.docId);
      if ([...(before?.reasons ?? [])].sort().join(',') !== [...doc.reasons].sort().join(',')) {
        reasonMismatch.push(`${c.setId} L${c.level} ${doc.docId} [${before?.reasons.join(',') ?? ''}] -> [${doc.reasons.join(',')}]`);
      }
      if (!sameValue(before?.fields ?? null, doc.fields)) fieldMismatch.push(`${c.setId} L${c.level} ${doc.docId}`);
    }
  }
  return { claims: recomputed.length, routeMismatch, reasonMismatch, fieldMismatch };
}

function consistencyBody(label: string, result: ReturnType<typeof compareWithStored>): string {
  const lines = [
    `- ${label}: claim ${result.claims}건 중 분기 불일치 ${result.routeMismatch.length}건, 문서 사유 불일치 ${result.reasonMismatch.length}건, 채택 값 불일치 ${result.fieldMismatch.length}건`,
  ];
  for (const item of [...result.routeMismatch, ...result.reasonMismatch, ...result.fieldMismatch].slice(0, 10)) lines.push(`  - ${item}`);
  return lines.join('\n');
}

function sweep(prepared: readonly PreparedClaim[], signal: SignalConfig): CurveSeries {
  const thresholds = [...thresholdGrid(0.02), ...COMPARE_AT, ...confidenceBreakpoints(prepared).map((value) => Math.min(1, Math.round((value + 1e-6) * 1e6) / 1e6))];
  return { key: signal.key, label: signal.label, points: sweepThresholds(thresholds, (t) => routeAt(prepared, t)) };
}

function pct(rate: number | null): string {
  return rate === null ? '해당 없음' : `${(rate * 100).toFixed(1)}%`;
}

// 구성별 단계 지표 (임계값 0.8)
function levelTable(prepared: Map<string, PreparedClaim[]>, signals: readonly SignalConfig[], threshold: number): string {
  const lines = ['| 구성 | 단계 | 정상 자동 처리율 | 자동 승인 오류율 | 정상 오탐률 |', '| --- | --- | --- | --- | --- |'];
  for (const signal of signals) {
    const metrics = computeMetrics(routeAt(prepared.get(signal.key) ?? [], threshold));
    for (const level of metrics.byLevel) {
      lines.push(`| ${signal.label} | L${level.level} | ${level.claims.autoProcessingNormal.display} | ${level.claims.autoApproveError.display} | ${level.claims.falsePositive.display} |`);
    }
  }
  return lines.join('\n');
}

// 자동 승인 오류 claim 목록 (임계값 0.8)
function errorList(prepared: Map<string, PreparedClaim[]>, signals: readonly SignalConfig[], threshold: number): string {
  const lines = ['| 구성 | claim | 종류 | 틀린 필드 |', '| --- | --- | --- | --- |'];
  for (const signal of signals) {
    const { autoApproveErrors } = computeMetrics(routeAt(prepared.get(signal.key) ?? [], threshold));
    for (const error of autoApproveErrors) {
      const fields = error.misreads.map((f) => `${f.docId.split('-').pop() ?? ''}.${f.field} ${JSON.stringify(f.expected)} -> ${JSON.stringify(f.actual)}`).join('; ');
      lines.push(`| ${signal.label} | ${error.setId} L${error.level} | ${error.kinds.join(', ')} | ${fields} |`);
    }
  }
  return lines.length === 2 ? '자동 승인 오류 없음' : lines.join('\n');
}

// 문서 단위 보조 지표: 사유 없이 통과한 문서 중 핵심 필드 오독이 있는 문서 (claim은 다른 서류 때문에 검수로 갈 수 있음)
function documentPassBody(prepared: Map<string, PreparedClaim[]>, signals: readonly SignalConfig[], thresholds: readonly number[]): string {
  const lines = ['| 구성 | 임계값 | 통과 문서 | 핵심 오독 통과 문서 | 해당 문서 |', '| --- | --- | --- | --- | --- |'];
  for (const signal of signals) {
    for (const threshold of thresholds) {
      let passed = 0;
      const misread: string[] = [];
      for (const claim of routeAt(prepared.get(signal.key) ?? [], threshold)) {
        for (const doc of claim.documents) {
          if (doc.reasons.length > 0) continue;
          passed += 1;
          const truth = claim.label.documents.find((d) => d.docId === doc.docId)?.fields;
          if (truth === undefined) continue;
          const core = compareFields(truth, doc.fields).filter((match) => !match.ok && match.weight === 'CORE');
          if (core.length > 0) misread.push(`${claim.setId} L${claim.level} ${doc.docId.split('-').slice(2).join('-')}.${core.map((m) => m.field).join(',')}`);
        }
      }
      lines.push(`| ${signal.label} | ${threshold.toFixed(2)} | ${passed} | ${misread.length} | ${misread.join('; ') || '-'} |`);
    }
  }
  return lines.join('\n');
}

// 이름 필드를 같은 오답으로 읽은 사례 추적
function probeTrace(prepared: Map<string, PreparedClaim[]>, signals: readonly SignalConfig[], setId: string, level: number, threshold: number): string {
  const lines = ['| 구성 | 문서 | 이름 필드 | 채택 값 | 정답 | 근거 | 필드 신뢰도 | 품질 등급 (점수) | 문서 신뢰도 | 문서 사유 |', '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |'];
  const routes: string[] = [];
  for (const signal of signals) {
    const claim = (prepared.get(signal.key) ?? []).find((c) => c.setId === setId && c.level === level);
    if (claim === undefined) return `${setId} L${level} 없음`;
    const routed = routeAt([claim], threshold)[0];
    routes.push(`${signal.label}: ${routed?.route ?? '-'}`);
    for (const doc of claim.documents) {
      const truth = claim.label.documents.find((d) => d.docId === doc.docId)?.fields as Record<string, unknown> | undefined;
      const reasons = routed?.documents.find((d) => d.docId === doc.docId)?.reasons.join(',') || '-';
      for (const [field, detail] of Object.entries(doc.resolved?.fieldDetails ?? {})) {
        if (detail.group !== 'name') continue;
        const value = (doc.resolved?.fields as Record<string, unknown> | null)?.[field];
        const q = doc.resolved?.quality;
        lines.push(
          `| ${signal.key} | ${doc.docId.split('-').slice(2).join('-')} | ${field} | ${String(value)} | ${String(truth?.[field])} | ${detail.source} | ${detail.confidence.toFixed(3)} | ${q?.grade ?? '-'} (${q?.score.toFixed(3) ?? '-'}) | ${doc.resolved?.documentConfidence.toFixed(3) ?? '-'} | ${reasons} |`,
        );
      }
    }
  }
  return [`임계값 ${threshold}에서 claim 분기: ${routes.join(', ')}`, '', ...lines].join('\n');
}

// 형식 검사 적중: 회차 값과 채택 값 기준
function formatCheckBody(claims: readonly RecomputeClaim[], confidence: ConfidenceConfig): string {
  let values = 0;
  let wrong = 0;
  let wrongCaught = 0;
  let rightFlagged = 0;
  const examples: string[] = [];
  for (const claim of claims) {
    for (const doc of claim.documents) {
      const truth = claim.label.documents.find((d) => d.docId === doc.docId)?.fields;
      if (doc.predictedType === null || truth === undefined || truth.type !== doc.predictedType) continue;
      for (const [index, run] of doc.runs.entries()) {
        if (run === null) continue;
        for (const format of confidence.formats.filter((f) => f.type === doc.predictedType)) {
          values += 1;
          const actual = (run as Record<string, unknown>)[format.field];
          const expected = (truth as Record<string, unknown>)[format.field];
          const flagged = findFormatViolations(doc.predictedType, run, [format]).length > 0;
          if (sameValue(actual, expected)) rightFlagged += flagged ? 1 : 0;
          else {
            wrong += 1;
            wrongCaught += flagged ? 1 : 0;
            examples.push(`${claim.setId} L${claim.level} ${index + 1}회차 ${String(actual)} (정답 ${String(expected)}) ${flagged ? '위반' : '통과'}`);
          }
        }
      }
    }
  }
  return [`- 형식 대상 회차 값 ${values}개, 오답 ${wrong}개 중 검사 적중 ${wrongCaught}개, 정답 ${values - wrong}개 중 오탐 ${rightFlagged}개`, ...examples.map((e) => `  - ${e}`)].join('\n');
}

// 필드군 x 품질 등급별 근거, 일치 중 오답률과 채택 중 오답률
function evidenceBody(prepared: readonly PreparedClaim[], confidence: ConfidenceConfig): string {
  const table = new Map<string, { n: number; wrong: number }>();
  for (const claim of prepared) {
    for (const doc of claim.documents) {
      const truth = claim.label.documents.find((d) => d.docId === doc.docId)?.fields as Record<string, unknown> | undefined;
      if (doc.resolved === null || truth === undefined) continue;
      for (const [field, detail] of Object.entries(doc.resolved.fieldDetails)) {
        if (detail.source !== 'agree' && detail.source !== 'adopted') continue;
        const k = `${detail.source}|${fieldGroupOf(field, confidence)}|${doc.resolved.quality.grade}`;
        const entry = table.get(k) ?? { n: 0, wrong: 0 };
        entry.n += 1;
        if (!sameValue((doc.resolved.fields as Record<string, unknown> | null)?.[field], truth[field])) entry.wrong += 1;
        table.set(k, entry);
      }
    }
  }
  const lines = ['| 근거 | 필드군 | 양호 | 보통 | 불량 |', '| --- | --- | --- | --- | --- |'];
  for (const source of ['adopted', 'agree']) {
    for (const group of ['name', 'items', 'account', 'numeric']) {
      const cells = ['good', 'fair', 'poor'].map((grade) => {
        const entry = table.get(`${source}|${group}|${grade}`);
        return entry === undefined ? '-' : `${entry.wrong}/${entry.n}${entry.n > 0 ? ` (${pct(entry.wrong / entry.n)})` : ''}`;
      });
      lines.push(`| ${source === 'adopted' ? '판정 채택' : '두 회차 일치'} | ${group} | ${cells.join(' | ')} |`);
    }
  }
  return lines.join('\n');
}

async function writeOutputs(name: string, report: CurveReport, plotKeys: readonly string[], yMax: number): Promise<void> {
  const markdown = renderCurveMarkdown(report);
  const svg = renderCurveSvg(
    report.series.filter((series) => plotKeys.includes(series.key)),
    { title: report.meta.title, yMax, markThresholds: [0.8, 0.9], targets: { minAutoNormal: report.rule.minAutoNormal, maxError: report.rule.maxError } },
  );
  const json = `${JSON.stringify(report, null, 1)}\n`;
  // 문서용 JSON은 격자와 비교 임계값의 점만, 전체 점은 out/curve 원자료에 둠
  const shown = new Set([...thresholdGrid(0.02), ...COMPARE_AT]);
  const docsJson = `${JSON.stringify({ ...report, series: report.series.map((series) => ({ ...series, points: series.points.filter((point) => shown.has(point.threshold)) })) }, null, 1)}\n`;
  const outBase = join(EVAL_OUT, 'curve', `${report.meta.generatedAt.replace(/[:.]/g, '-')}-${name}`);
  await (await import('node:fs/promises')).mkdir(join(EVAL_OUT, 'curve'), { recursive: true });
  const png = await sharp(Buffer.from(svg)).png().toBuffer();
  for (const [base, label] of [[outBase, '원자료'], ...(values.docs ? [[join(DOCS_EVAL, name), '문서']] : [])] as const) {
    await writeFile(`${base}.json`, label === '문서' ? docsJson : json);
    await writeFile(`${base}.md`, markdown);
    await writeFile(`${base}.png`, png);
    console.log(`${label} 저장 ${base}.{json,md,png}`);
  }
  console.log(markdown.split('\n## 곡선')[0]);
}

async function main(): Promise<void> {
  const inputs = await loadInputs();
  const confidence = loadConfidenceConfig('config/confidence.json');
  const signals = signalConfigs(confidence);
  const generatedAt = new Date().toISOString();
  const commit = gitCommit();
  const rule = DEFAULT_CANDIDATE_RULE;
  const levelSignals = signals.filter((s) => ['A', 'B', 'C'].includes(s.key));

  // 실모델
  const real = await realClaims(inputs);
  const realPrepared = new Map(signals.map((signal) => [signal.key, prepareClaims(real.claims, signal, real.rules)]));
  const realCheck = compareWithStored(routeAt(realPrepared.get('A') ?? [], 0.8), real.stored);
  const realReport: CurveReport = {
    meta: {
      title: '신뢰도 임계값 곡선 (실모델 개발용 50세트, 저장 결과 재계산)',
      generatedAt,
      gitCommit: commit,
      inputs: [
        `실모델 원자료 ${values.real} (claim ${real.stored.length}, 개발용, 추출 claude-haiku-5-5 extract-v1)`,
        `판정 ${values.judge} (claude-opus-5-5 judge-v1, ${real.judged}필드, 판정 대상인데 판정이 없는 필드는 판정 없음 0.5로 보수 처리)`,
        `품질 ${inputs.qualityConfig.version} (개발용 렌더 PNG 측정값), 신뢰도 ${confidence.version}, 규칙 기한 ${real.rules.claimDeadlineYears}년, 한도 ${real.rules.autoApproveLimit}원`,
        `평가셋 ${inputs.manifest.version} 개발용만 (assertTuningInput), 모델 API 호출 없음 (네트워크 차단)`,
      ],
      notes: [
        '표본이 작습니다. 정상 claim 69건, 자동 승인 약 50~60건이라 오류 0건이어도 95% 상한은 약 5%이며, 임계값 사이의 차이 대부분은 1~2 claim 차이입니다.',
        '가중치와 경계는 같은 개발용 50세트로 정했으므로 이 곡선은 낙관적일 수 있습니다. 확인은 홀드아웃에서 합니다.',
        '판정은 저장된 39필드만 쓰고 다시 호출하지 않았습니다.',
      ],
    },
    rule,
    tableThresholds: TABLE_THRESHOLDS,
    compareAt: COMPARE_AT,
    series: signals.map((signal) => sweep(realPrepared.get(signal.key) ?? [], signal)),
    sections: [
      { title: '정합성 확인 (구성 A, 임계값 0.8, 저장된 실행과 대조)', body: consistencyBody('실모델', realCheck) },
      { title: '단계별 (임계값 0.8)', body: levelTable(realPrepared, levelSignals, 0.8) },
      { title: '자동 승인 오류 claim (임계값 0.8)', body: errorList(realPrepared, signals, 0.8) },
      { title: '문서 단위 보조 지표 (사유 없이 통과한 문서의 핵심 필드 오독)', body: documentPassBody(realPrepared, signals, COMPARE_AT) },
      { title: `${REVIEW_PROBE} L3 추적 (네 서류 이름을 같은 오답으로 읽은 경우)`, body: probeTrace(realPrepared, levelSignals, REVIEW_PROBE, 3, 0.8) },
      { title: '계좌번호 형식 검사 적중 (회차 값 기준)', body: formatCheckBody(real.claims, confidence) },
      { title: '필드군 x 품질 등급 근거 (구성 C, 오답/건수)', body: evidenceBody(realPrepared.get('C') ?? [], confidence) },
    ],
  };
  for (const series of realReport.series) console.log(`${series.label} 후보 ${candidateIntervals(series.points, rule).length}구간, t=0.8 정상 자동 ${pointAt(series.points, 0.8)?.autoNormal.display ?? '-'}`);
  await writeOutputs('curve-real', realReport, ['A', 'B', 'C'], 0.15);

  if (values['skip-mock']) return;

  // 모의 재연
  const mock = await mockClaims(inputs);
  const mockPrepared = new Map(signals.map((signal) => [signal.key, prepareClaims(mock, signal, { claimDeadlineYears: 3, autoApproveLimit: 1_000_000 })]));
  const mockNone = existsSync(resolve(REPO_ROOT, values['mock-none'])) ? parseEvalCases(await readJson(values['mock-none'])) : [];
  const mockJudge = existsSync(resolve(REPO_ROOT, values['mock-judge'])) ? parseEvalCases(await readJson(values['mock-judge'])) : [];
  const mockReport: CurveReport = {
    meta: {
      title: '신뢰도 임계값 곡선 (모의 개발용 168세트, realistic 주입 재연, 참고용)',
      generatedAt,
      gitCommit: commit,
      inputs: [
        `개발용 168세트 x L1~L3 = claim ${mock.length}, 모의 제공자를 주입 시드 42, realistic 프로필로 재연 (eval:run 주입 있음과 같은 결정)`,
        `모의 판정 오답 비율 ${values['judge-error-rate']} (가정값), 품질은 같은 렌더 PNG의 개발용 측정값`,
      ],
      notes: [
        '모의 곡선은 주입 비율과 판정 오답 비율 가정에 따라 달라지므로 참고용입니다. 신호 효과의 근거는 실모델 곡선만 씁니다(SPEC 7.3).',
        '모의 주입 비율은 단계별로 다르지만 같은 단계 안에서는 이미지 품질 점수와 독립입니다. 그래서 품질 신호가 단계 안에서 오독 문서를 골라내는 효과는 모의로 확인할 수 없습니다.',
      ],
    },
    rule,
    tableThresholds: TABLE_THRESHOLDS,
    compareAt: COMPARE_AT,
    series: signals.map((signal) => sweep(mockPrepared.get(signal.key) ?? [], signal)),
    sections: [
      {
        title: '재연 정합성 확인 (임계값 0.8, 저장된 모의 실행과 대조)',
        body: [consistencyBody('구성 A와 판정 끔 실행', compareWithStored(routeAt(mockPrepared.get('A') ?? [], 0.8), mockNone)), consistencyBody('구성 B와 판정 켬 실행', compareWithStored(routeAt(mockPrepared.get('B') ?? [], 0.8), mockJudge))].join('\n'),
      },
      { title: '단계별 (임계값 0.8)', body: levelTable(mockPrepared, levelSignals, 0.8) },
      { title: '문서 단위 보조 지표 (사유 없이 통과한 문서의 핵심 필드 오독)', body: documentPassBody(mockPrepared, levelSignals, COMPARE_AT) },
      { title: '자동 승인 오류 claim (임계값 0.8)', body: errorList(mockPrepared, signals.filter((s) => ['A', 'B', 'C'].includes(s.key)), 0.8) },
    ],
  };
  await writeOutputs('curve-mock', mockReport, ['A', 'B', 'C'], 0.15);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
