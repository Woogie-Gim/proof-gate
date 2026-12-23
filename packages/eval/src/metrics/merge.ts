import { describeConfidence, type ReportMeta } from './report.js';
import type { EvalCase } from './types.js';

// 이어 실행 병합 (SPEC 6.6), 이전 실행의 claim 원자료와 새 claim을 하나로 합침

export class MergeConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MergeConflictError';
  }
}

const caseKey = (evalCase: Pick<EvalCase, 'setId' | 'level'>) => `${evalCase.setId}:L${evalCase.level}`;

// 같은 세트와 단계가 두 번 들어가면 지표가 부풀므로 오류, 순서는 세트 ID와 단계 순
export function mergeCases(previous: readonly EvalCase[], next: readonly EvalCase[]): EvalCase[] {
  const seen = new Set(previous.map(caseKey));
  const duplicates = next.filter((evalCase) => seen.has(caseKey(evalCase))).map(caseKey);
  if (duplicates.length > 0) {
    throw new MergeConflictError(`이전 실행과 겹치는 claim: ${duplicates.join(', ')}`);
  }
  return [...previous, ...next].sort((a, b) => a.setId.localeCompare(b.setId) || a.level - b.level);
}

// 단계마다 이전 실행에 claim이 없는 세트, 세트 순서는 입력 순서 유지
export function pendingSetsByLevel(previous: readonly EvalCase[], setIds: readonly string[], levels: readonly number[]): Map<number, string[]> {
  const done = new Set(previous.map(caseKey));
  return new Map(levels.map((level) => [level, setIds.filter((setId) => !done.has(caseKey({ setId, level })))]));
}

// 두 실행이 같은 조건인지, 다르면 그 차이 목록
export function resumeMismatches(
  previous: Pick<ReportMeta, 'mode' | 'dataset' | 'model' | 'confidence'>,
  current: Pick<ReportMeta, 'mode' | 'dataset' | 'model' | 'confidence'>,
): string[] {
  const checks: [string, unknown, unknown][] = [
    ['모드', previous.mode, current.mode],
    ['평가셋 버전', previous.dataset.version, current.dataset.version],
    ['분할', previous.dataset.split, current.dataset.split],
    ['모델 ID', previous.model.id, current.model.id],
    ['분류 프롬프트', previous.model.promptVersions.classify, current.model.promptVersions.classify],
    ['추출 프롬프트', previous.model.promptVersions.extract, current.model.promptVersions.extract],
    // 판정 끔 실행과 판정 켬 실행, 다른 구성의 claim을 섞지 않음
    ['신뢰도 구성', describeConfidence(previous.confidence), describeConfidence(current.confidence)],
  ];
  return checks.filter(([, a, b]) => a !== b).map(([name, a, b]) => `${name} ${String(a)} != ${String(b)}`);
}
