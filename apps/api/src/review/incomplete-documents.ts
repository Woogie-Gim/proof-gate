import { CORE_FIELDS, hasNull, valueOf } from '../confidence/field-confidence';
import type { RuleDocument } from '../rules/rule-types';

// 승인할 만큼 값을 알 수 없는 문서, 필수 값은 유형별 전 필드 (SPEC 3.1, 7.11)
export interface IncompleteDocument {
  documentId: string;
  reason: 'UNCLASSIFIED' | 'MISSING_FIELDS';
  // 빈 필드 이름, 항목 안의 값이 비면 items
  fields: string[];
}

export function incompleteDocumentsOf(documents: readonly RuleDocument[]): IncompleteDocument[] {
  return documents.flatMap(({ documentId, type, fields }): IncompleteDocument[] => {
    if (type === null) return [{ documentId, reason: 'UNCLASSIFIED', fields: [] }];
    const missing = CORE_FIELDS[type].filter((field) => hasNull(valueOf(fields, field)));
    return missing.length === 0 ? [] : [{ documentId, reason: 'MISSING_FIELDS', fields: missing }];
  });
}
