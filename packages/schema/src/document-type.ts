import { z } from 'zod';

// SPEC 3절 문서 유형, Prisma DocumentType enum과 같은 값
export const DOCUMENT_TYPES = ['CLAIM_FORM', 'ITEMIZED_BILL', 'RECEIPT', 'BANK_COPY'] as const;

export const documentTypeSchema = z.enum(DOCUMENT_TYPES);

export type DocumentType = z.infer<typeof documentTypeSchema>;
