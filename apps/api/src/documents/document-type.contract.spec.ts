import { DOCUMENT_TYPES, documentSchemas, type DocumentType as SchemaDocumentType } from '@proofgate/schema';
import { describe, expect, it } from 'vitest';
import { DocumentType as PrismaDocumentType } from '../generated/prisma/enums';

// 두 유니언이 서로 포함 관계일 때만 true
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

// DB enum과 추출 스키마 유형이 어긋나면 typecheck 단계에서 실패
const sameAtCompileTime: Same<PrismaDocumentType, SchemaDocumentType> = true;

describe('DocumentType 계약 (Prisma와 @proofgate/schema)', () => {
  it('컴파일 시점 타입 일치', () => {
    expect(sameAtCompileTime).toBe(true);
  });

  it('런타임 값 목록 일치', () => {
    expect([...DOCUMENT_TYPES].sort()).toEqual(Object.values(PrismaDocumentType).sort());
  });

  it('DB 유형마다 추출 스키마 존재', () => {
    for (const type of Object.values(PrismaDocumentType)) {
      expect(documentSchemas[type].shape.type.value).toBe(type);
    }
  });
});
