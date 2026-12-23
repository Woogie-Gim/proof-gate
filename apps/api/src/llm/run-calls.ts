// 평가 실행 하나의 모델 호출 집계 범위 (SPEC 6.6)

export interface RecordedCall {
  // 평가 스크립트가 파이프라인 밖에서 부른 호출은 null
  documentId: string | null;
}

// 이 실행이 올린 문서의 호출과 같은 시간에 기록된 다른 호출로 나눔
export function splitRunCalls<T extends RecordedCall>(calls: readonly T[], documentIds: ReadonlySet<string>): { own: T[]; others: T[] } {
  const isOwn = (call: T) => call.documentId !== null && documentIds.has(call.documentId);
  return { own: calls.filter(isOwn), others: calls.filter((call) => !isOwn(call)) };
}

// 모의 제공자는 llm_calls를 남기지 않으므로 기록이 있으면 실제 API 호출
export function assertNoRealCalls(calls: readonly RecordedCall[]): void {
  if (calls.length > 0) throw new Error(`모의 실행 문서에 실제 모델 호출 ${calls.length}건이 기록됨, MOCK_LLM=false 워커가 같은 큐를 쓰는지 확인`);
}
