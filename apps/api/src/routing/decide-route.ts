// 규칙 위반, 스키마 위반, null, 신뢰도 임계값 기준 분기, SPEC 7.5

export type Route = 'AUTO_APPROVED' | 'NEEDS_REVIEW';
export type RouteReason = string;

export interface RouteInput {
  violations: readonly string[];
  schemaInvalid: boolean;
  hasNullField: boolean;
  documentConfidence: number;
  threshold: number;
}

export interface RouteDecision {
  route: Route;
  reasons: RouteReason[];
}

// 해당하는 사유를 모두 모으고 하나라도 있으면 검수 큐
export function decideRoute(input: RouteInput): RouteDecision {
  const reasons: RouteReason[] = [...input.violations];
  if (input.schemaInvalid) reasons.push('SCHEMA_INVALID');
  if (input.hasNullField) reasons.push('NULL_FIELD');
  if (input.documentConfidence < input.threshold) reasons.push('LOW_CONFIDENCE');
  return { route: reasons.length > 0 ? 'NEEDS_REVIEW' : 'AUTO_APPROVED', reasons };
}
