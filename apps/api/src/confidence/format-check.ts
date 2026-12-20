import { documentTypeSchema, type DocumentType, type ExtractedDocument } from '@proofgate/schema';
import { z } from 'zod';

// 비교 상대가 없는 필드의 허용 형식 검사, 위반 필드는 신뢰도 0 (SPEC 7.5 형식 검사)

const patternSchema = z.string().refine(
  (pattern) => {
    try {
      new RegExp(pattern);
      return true;
    } catch {
      return false;
    }
  },
  { message: '정규식 컴파일 실패' },
);

// 문서 유형과 필드별 허용 정규식 목록, 하나라도 맞으면 통과
export const fieldFormatSchema = z.object({ type: documentTypeSchema, field: z.string().min(1), patterns: z.array(patternSchema).min(1) });
export type FieldFormat = z.infer<typeof fieldFormatSchema>;

export interface FormatViolation {
  field: string;
  value: unknown;
}

// null은 검사하지 않음(NULL_FIELD로 이미 0), 문자열이 아니면 위반
export function matchesFormat(value: unknown, patterns: readonly string[]): boolean {
  if (value === null) return true;
  if (typeof value !== 'string') return false;
  return patterns.some((pattern) => new RegExp(pattern).test(value));
}

export function checkFieldFormat(type: DocumentType, field: string, value: unknown, formats: readonly FieldFormat[]): boolean {
  return formats.filter((format) => format.type === type && format.field === field).every((format) => matchesFormat(value, format.patterns));
}

// 채택 값에서 형식을 벗어난 필드 목록
export function findFormatViolations(type: DocumentType, fields: ExtractedDocument | null, formats: readonly FieldFormat[]): FormatViolation[] {
  if (fields === null) return [];
  const values = fields as Record<string, unknown>;
  return formats
    .filter((format) => format.type === type && format.field in values)
    .filter((format) => !matchesFormat(values[format.field] ?? null, format.patterns))
    .map((format) => ({ field: format.field, value: values[format.field] }));
}
