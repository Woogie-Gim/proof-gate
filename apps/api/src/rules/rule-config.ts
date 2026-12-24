import type { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env';
import type { RuleCheck, RuleConfig } from './rule-types';

// 파이프라인과 검수 재판정이 함께 쓰는 규칙 설정과 저장 형식

export function ruleConfigFrom(config: ConfigService<Env, true>): RuleConfig {
  return {
    claimDeadlineYears: config.get('RULE_CLAIM_DEADLINE_YEARS', { infer: true }),
    autoApproveLimit: config.get('RULE_AUTO_APPROVE_LIMIT_KRW', { infer: true }),
  };
}

// validations 행의 passed와 detail
export function validationData(check: RuleCheck) {
  return { passed: check.passed, detail: { applicable: check.applicable, code: check.code, evidence: check.evidence, ...check.detail } };
}
