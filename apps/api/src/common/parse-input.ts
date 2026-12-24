import { BadRequestException } from '@nestjs/common';
import { z } from 'zod';

// 요청 본문과 쿼리를 Zod로 검증, 실패하면 400
export function parseInput<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new BadRequestException(z.prettifyError(result.error));
  }
  return result.data;
}
