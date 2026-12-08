import { describe, expect, it } from 'vitest';
import { decideRoute, type RouteInput } from './decide-route';

const clean: RouteInput = { violations: [], schemaInvalid: false, hasNullField: false, documentConfidence: 1, threshold: 0.8 };

describe('decideRoute', () => {
  it('위반 없고 신뢰도가 임계값 이상이면 자동 승인', () => {
    expect(decideRoute(clean)).toEqual({ route: 'AUTO_APPROVED', reasons: [] });
  });

  it('규칙 위반이면 검수 큐, 사유는 규칙 ID', () => {
    expect(decideRoute({ ...clean, violations: ['R-01'] })).toEqual({ route: 'NEEDS_REVIEW', reasons: ['R-01'] });
  });

  it('임계값 경계: 같으면 자동 승인, 미만이면 검수 큐', () => {
    expect(decideRoute({ ...clean, documentConfidence: 0.8 }).route).toBe('AUTO_APPROVED');
    expect(decideRoute({ ...clean, documentConfidence: 0.79 })).toEqual({ route: 'NEEDS_REVIEW', reasons: ['LOW_CONFIDENCE'] });
  });

  it('null 필드와 스키마 위반은 사유를 모두 붙임', () => {
    expect(decideRoute({ ...clean, schemaInvalid: true, hasNullField: true, documentConfidence: 0 })).toEqual({
      route: 'NEEDS_REVIEW',
      reasons: ['SCHEMA_INVALID', 'NULL_FIELD', 'LOW_CONFIDENCE'],
    });
  });

  it('위반과 낮은 신뢰도가 함께면 두 사유 모두', () => {
    expect(decideRoute({ ...clean, violations: ['R-01'], documentConfidence: 0.5 }).reasons).toEqual(['R-01', 'LOW_CONFIDENCE']);
  });
});
