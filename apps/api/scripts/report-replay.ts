import './no-network';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { clopperPearsonUpper, computeMetrics, type EvalMetrics, scriptArgs } from '@proofgate/eval';
import { loadConfidenceConfig } from '../src/confidence/confidence-config';
import { prepareClaims, type RecomputeClaim, routeAt, type SignalConfig } from '../src/confidence/recompute-claims';
import type { RuleConfig } from '../src/rules/rule-types';
import { DEFAULT_JUDGE_ERROR_RATE, DEFAULT_SOURCE, documentPass, gitCommit, loadInputs, MOCK_RULES, mockClaims, realClaims, REPO_ROOT, signalConfigs } from './replay-inputs';

// 평가 리포트 v1의 구성별 수치를 저장된 결과에서 다시 집계 (docs/eval/report-v1.md 출처 S3), 모델 API와 DB를 쓰지 않음
// 예: pnpm --filter api report:replay

const THRESHOLD = 0.8;
const PRESETS = ['A', 'B', 'C'];

const { values } = parseArgs({
  args: scriptArgs(),
  options: { out: { type: 'string', default: 'docs/eval/report-v1-replay.json' } },
});

function summaryOf({ fields, claims }: Pick<EvalMetrics['overall'], 'fields' | 'claims'>) {
  return {
    fieldAccuracy: fields.accuracy.display,
    nullRate: fields.nullRate.display,
    autoProcessingNormal: claims.autoProcessingNormal.display,
    autoProcessingAll: claims.autoProcessing.display,
    errorDetection: claims.errorDetection.display,
    autoApproveError: claims.autoApproveError.display,
    falsePositive: claims.falsePositive.display,
    errorUpper95: clopperPearsonUpper(claims.autoApproveError.numerator, claims.autoApproveError.denominator),
  };
}

function configSummary(claims: readonly RecomputeClaim[], signal: SignalConfig, rules: RuleConfig) {
  const cases = routeAt(prepareClaims(claims, signal, rules), THRESHOLD);
  const metrics = computeMetrics(cases);
  const { passed, misread } = documentPass(cases);
  return {
    overall: summaryOf(metrics.overall),
    byLevel: Object.fromEntries(metrics.byLevel.map((level) => [`L${level.level}`, summaryOf(level)])),
    fieldAccuracyByDocumentType: Object.fromEntries(metrics.byDocumentType.map((d) => [d.type, d.accuracy.display])),
    reasonMatchedByRule: Object.fromEntries(metrics.byRule.map((r) => [r.ruleId, r.reasonMatched.display])),
    passedDocuments: passed,
    misreadPassedDocuments: misread,
    normalClaimsInReview: cases
      .filter((c) => c.label.scenario === 'NORMAL' && c.route === 'NEEDS_REVIEW')
      .map((c) => `${c.setId} L${c.level} ${[...new Set(c.documents.flatMap((doc) => doc.reasons))].sort().join(',')}`),
  };
}

async function main(): Promise<void> {
  const inputs = await loadInputs(DEFAULT_SOURCE);
  const confidence = loadConfidenceConfig('config/confidence.json');
  const signals = signalConfigs(confidence).filter((signal) => PRESETS.includes(signal.key));
  const real = await realClaims(inputs, DEFAULT_SOURCE);
  const mock = await mockClaims(inputs, DEFAULT_JUDGE_ERROR_RATE);
  const configsOf = (claims: readonly RecomputeClaim[], rules: RuleConfig) => Object.fromEntries(signals.map((signal) => [signal.key, configSummary(claims, signal, rules)]));
  const setCount = (claims: readonly RecomputeClaim[]) => new Set(claims.map((claim) => claim.setId)).size;
  const documentCount = real.claims.reduce((sum, claim) => sum + claim.documents.length, 0);

  const report = {
    description: '저장된 결과의 오프라인 재생 집계, 임계값 0.80. curve 도구와 같은 입력과 함수(prepareClaims, routeAt, computeMetrics)를 쓰며 모델 API와 DB 호출 없음',
    gitCommit: gitCommit(),
    datasetVersion: inputs.manifest.version,
    split: 'dev',
    threshold: THRESHOLD,
    confidenceVersion: confidence.version,
    real: {
      basis: `실모델 개발용 ${setCount(real.claims)}세트, claim ${real.claims.length}, 문서 ${documentCount}, 판정 ${real.judged}필드`,
      inputs: [DEFAULT_SOURCE.real, DEFAULT_SOURCE.judge, inputs.qualityPath],
      configs: configsOf(real.claims, real.rules),
    },
    mock: {
      basis: `모의 개발용 ${setCount(mock)}세트, claim ${mock.length}, realistic 주입 시드 42, 판정 오답 비율 가정 ${DEFAULT_JUDGE_ERROR_RATE}`,
      configs: configsOf(mock, MOCK_RULES),
    },
  };
  const path = resolve(REPO_ROOT, values.out);
  await writeFile(path, `${JSON.stringify(report, null, 1)}\n`);
  for (const basis of ['real', 'mock'] as const) {
    console.table(Object.fromEntries(Object.entries(report[basis].configs).map(([key, config]) => [`${basis} ${key}`, config.overall])));
  }
  console.log(`저장 ${path}`);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
