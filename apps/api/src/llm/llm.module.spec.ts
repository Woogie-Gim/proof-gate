import type { ConfigService } from '@nestjs/config';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Env, envSchema } from '../config/env';
import type { PrismaService } from '../prisma/prisma.service';
import { ClaudeLlmProvider } from './claude-llm.provider';
import { createProvider } from './llm.module';
import { MockLlmProvider } from './mock-llm.provider';

const required = {
  DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
  REDIS_URL: 'redis://localhost:6379',
  S3_ENDPOINT: 'http://localhost:18333',
  S3_ACCESS_KEY: 'a',
  S3_SECRET_KEY: 's',
  S3_BUCKET: 'b',
  ANTHROPIC_API_KEY: 'test-key',
};

function providerWith(raw: Record<string, string>, create = vi.fn()) {
  const env = envSchema.parse({ ...required, ...raw });
  const config = { get: (key: keyof Env) => env[key] } as unknown as ConfigService<Env, true>;
  return { provider: createProvider(config, { llmCall: { create } } as unknown as PrismaService), create };
}

afterEach(() => vi.unstubAllGlobals());

describe('createProvider', () => {
  it.each<Record<string, string>>([{}, { MOCK_LLM: 'true' }])('API 키가 있어도 MOCK_LLM이 false가 아니면 모의 제공자 %j', (raw) => {
    expect(providerWith(raw).provider).toBeInstanceOf(MockLlmProvider);
  });

  it('MOCK_LLM=false일 때만 Claude 제공자', () => {
    expect(providerWith({ MOCK_LLM: 'false' }).provider).toBeInstanceOf(ClaudeLlmProvider);
  });

  it('모의 제공자는 판정까지 네트워크와 llm_calls 기록을 쓰지 않음', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const { provider, create } = providerWith({ MOCK_LLM: 'true', JUDGE_ENABLED: 'true' });
    const input = { fileHash: 'none', bytes: Buffer.alloc(0), mimeType: 'image/png' };
    const context = { attempt: 1, documentId: 'doc-1' };
    await Promise.allSettled([
      provider.classify(input, context),
      provider.extract(input, 'RECEIPT', 1, context),
      provider.judgeField(input, 'RECEIPT', 'hospital', { ...context, candidates: ['가', '나'] }),
    ]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });
});
