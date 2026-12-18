import { readFileSync } from 'node:fs';
import { extractedDocumentSchema } from '@proofgate/schema';
import { z } from 'zod';

// 파일 sha256 -> 정답 라벨, 모의 제공자가 이미지를 읽는 대신 사용
export const mockFixtureSchema = z.object({
  setId: z.string().min(1),
  docId: z.string().min(1),
  // 렌더 열화 단계, 단계별 주입 비율에 사용 (SPEC 7.3)
  level: z.int().min(1).max(3).optional(),
  fields: extractedDocumentSchema,
});

export const mockFixtureIndexSchema = z.record(z.string().regex(/^[0-9a-f]{64}$/), mockFixtureSchema);

export type MockFixture = z.infer<typeof mockFixtureSchema>;
export type MockFixtureIndex = z.infer<typeof mockFixtureIndexSchema>;

// 경로가 없으면 빈 인덱스, 형식이 틀리면 기동 시점에 실패
export function loadMockFixtures(path: string | undefined): MockFixtureIndex {
  if (path === undefined) {
    return {};
  }
  const raw: unknown = JSON.parse(readFileSync(path, 'utf8'));
  return mockFixtureIndexSchema.parse(raw);
}
