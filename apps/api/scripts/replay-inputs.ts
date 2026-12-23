import './no-network';
import { execSync } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { assertTuningInput, type ClaimSetLabel, claimSetLabelSchema, compareFields, type EvalCase, parseEvalCases, splitManifestSchema } from '@proofgate/eval';
import { documentSchemas, type DocumentType, documentTypeSchema, type ExtractedDocument } from '@proofgate/schema';
import { z } from 'zod';
import type { ConfidenceConfig } from '../src/confidence/confidence-config';
import { type ConfidencePreset, confidencePreset } from '../src/confidence/confidence-presets';
import type { QualityInput } from '../src/confidence/continuous-confidence';
import { type FieldJudgment, selectJudgeTargets } from '../src/confidence/judge-signal';
import type { RecomputeClaim, RecomputeDocument, SignalConfig } from '../src/confidence/recompute-claims';
import { injectionProfile, planInjections } from '../src/llm/error-injection';
import { callValidated } from '../src/llm/llm-call';
import type { MockFixtureIndex } from '../src/llm/mock-fixtures';
import { MockLlmProvider } from '../src/llm/mock-llm.provider';
import { judgeOutputSchema } from '../src/llm/prompts/judge.v1';
import { assessQuality, loadQualityConfig } from '../src/quality/quality-score';
import type { RuleConfig } from '../src/rules/rule-types';

// 저장된 결과를 다시 계산하는 도구(curve, report:replay)의 공용 입력 로더, 개발용 분할만 허용 (SPEC 6.7)

export const REPO_ROOT = resolve(__dirname, '../../..');
export const EVAL_OUT = join(REPO_ROOT, 'packages/eval/out');

// 저장소 루트 기준 경로, quality가 없으면 가장 최근 측정값
export interface ReplaySource {
  manifest: string;
  real: string;
  judge: string;
  quality?: string | undefined;
}

export const DEFAULT_SOURCE = {
  manifest: 'packages/eval/datasets/seed42-n240-4b91f2e3.json',
  real: 'packages/eval/out/eval/2026-12-18T09-01-08-543Z-real-dev-real.cases.json',
  judge: 'packages/eval/out/judge/2026-12-18T09-28-51-529Z-judge-real.json',
} as const satisfies ReplaySource;
export const DEFAULT_JUDGE_ERROR_RATE = 0.1;
export const MOCK_RULES: RuleConfig = { claimDeadlineYears: 3, autoApproveLimit: 1_000_000 };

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

export async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(resolve(REPO_ROOT, path), 'utf8'));
}

export function gitCommit(): string {
  const head = execSync('git rev-parse --short HEAD', { cwd: REPO_ROOT }).toString().trim();
  const dirty = execSync('git status --porcelain --untracked-files=no -- . ":!docs/eval"', { cwd: REPO_ROOT }).toString().trim();
  return dirty === '' ? head : `${head} (커밋 안 된 변경 있음)`;
}

// 지정한 파일이 없으면 가장 최근의 개발용 품질 측정값
async function qualityFile(source: ReplaySource): Promise<string> {
  if (source.quality !== undefined) return source.quality;
  const dir = join(EVAL_OUT, 'quality');
  const files = (await readdir(dir)).filter((name) => name.endsWith('-quality-dev.json')).sort();
  const last = files.at(-1);
  if (last === undefined) throw new Error('품질 지표 원자료 없음, pnpm --filter api quality:measure 먼저 실행');
  return relative(REPO_ROOT, join(dir, last)).replaceAll('\\', '/');
}

// 업로드 순서: 단계마다 R-03 외 세트 먼저, 이어서 R-03 세트, 각각 세트 ID 순 (eval-run과 같음)
function uploadOrder(labels: readonly ClaimSetLabel[]): Map<string, number> {
  const sorted = [...labels].sort((a, b) => Number(a.scenario === 'R-03') - Number(b.scenario === 'R-03') || a.setId.localeCompare(b.setId));
  return new Map(sorted.map((label, index) => [label.setId, index]));
}

export function signalConfigs(confidence: ConfidenceConfig): SignalConfig[] {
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

export interface Inputs {
  manifest: z.infer<typeof splitManifestSchema>;
  pngHash: Map<string, string>;
  quality: Map<string, QualityInput>;
  qualityConfig: ReturnType<typeof loadQualityConfig>;
  // 품질 지표 원자료, 저장소 루트 기준 경로
  qualityPath: string;
}

function key(docId: string, level: number): string {
  return `${docId}|L${level}`;
}

export async function loadInputs(source: ReplaySource): Promise<Inputs> {
  const manifest = splitManifestSchema.parse(await readJson(source.manifest));
  const render = renderManifestSchema.parse(await readJson('packages/eval/out/render/manifest.json'));
  const pngHash = new Map(render.files.map((file) => [key(file.docId, file.params.level), file.pngSha256]));
  const qualityConfig = loadQualityConfig('config/quality.json');
  const qualityPath = await qualityFile(source);
  const saved = qualitySamplesSchema.parse(await readJson(qualityPath));
  if (saved.datasetVersion !== manifest.version) throw new Error(`품질 지표 평가셋 ${saved.datasetVersion} != ${manifest.version}`);
  assertTuningInput(saved.samples, manifest);
  const quality = new Map(
    saved.samples.map((sample) => {
      const { score, grade } = assessQuality(sample.metrics, qualityConfig);
      return [key(sample.docId, sample.level), { score, grade, known: true } satisfies QualityInput];
    }),
  );
  return { manifest, pngHash, quality, qualityConfig, qualityPath };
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
export async function realClaims(inputs: Inputs, source: ReplaySource): Promise<{ claims: RecomputeClaim[]; stored: EvalCase[]; rules: RuleConfig; judged: number }> {
  const stored = parseEvalCases(await readJson(source.real));
  assertTuningInput(stored, inputs.manifest);
  const trials = z.object({ trials: z.array(judgeTrialSchema) }).parse(await readJson(source.judge)).trials;
  assertTuningInput(trials, inputs.manifest);
  const rules = reportMetaSchema.parse(await readJson(source.real.replace(/\.cases\.json$/, '.json'))).meta.rules;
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
export async function mockClaims(inputs: Inputs, judgeErrorRate: number): Promise<RecomputeClaim[]> {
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
  const injection = { ...injectionProfile('realistic', 42), judgeErrorRate: judgeErrorRate };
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

// 사유 없이 통과한 문서 수와 그중 핵심 필드 오독이 있는 문서 목록
export function documentPass(cases: readonly EvalCase[]): { passed: number; misread: string[] } {
  let passed = 0;
  const misread: string[] = [];
  for (const claim of cases) {
    for (const doc of claim.documents) {
      if (doc.reasons.length > 0) continue;
      passed += 1;
      const truth = claim.label.documents.find((d) => d.docId === doc.docId)?.fields;
      if (truth === undefined) continue;
      const core = compareFields(truth, doc.fields).filter((match) => !match.ok && match.weight === 'CORE');
      if (core.length > 0) misread.push(`${claim.setId} L${claim.level} ${doc.docId.split('-').slice(2).join('-')}.${core.map((m) => m.field).join(',')}`);
    }
  }
  return { passed, misread };
}
