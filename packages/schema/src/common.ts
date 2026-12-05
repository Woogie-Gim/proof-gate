import { z } from 'zod';

// 원 단위 금액, 0 이상 안전 정수
export const wonSchema = z.int().nonnegative();

// ISO 8601 날짜(YYYY-MM-DD), 존재하지 않는 날짜 거부
export const isoDateSchema = z.iso.date();

// 이름과 기관명, 앞뒤 공백 제거 후 1자 이상
export const textSchema = z.string().trim().min(1);

// 모델이 읽지 못한 값은 null, 키 자체는 필수
export function readable<T extends z.ZodType>(schema: T) {
  return schema.nullable();
}

export type Won = z.infer<typeof wonSchema>;
export type IsoDate = z.infer<typeof isoDateSchema>;
