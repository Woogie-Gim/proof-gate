import type { ConfigService } from '@nestjs/config';
import { describe, expect, it } from 'vitest';
import { createS3Client } from '../storage/storage.module';
import { type Env, validateEnv } from './env';

const base = {
  DATABASE_URL: 'postgresql://proofgate:proofgate@localhost:5432/proofgate',
  REDIS_URL: 'redis://localhost:6379',
  S3_ENDPOINT: 'http://localhost:18333',
  S3_ACCESS_KEY: 'local-access-key',
  S3_SECRET_KEY: 'local-secret-key',
  S3_BUCKET: 'proofgate',
};

describe('validateEnv S3 설정', () => {
  it('S3_REGION과 S3_FORCE_PATH_STYLE 기본값 적용', () => {
    const env = validateEnv(base);

    expect(env.S3_REGION).toBe('us-east-1');
    expect(env.S3_FORCE_PATH_STYLE).toBe(true);
  });

  it('S3_FORCE_PATH_STYLE 문자열 false를 boolean false로 변환', () => {
    expect(validateEnv({ ...base, S3_FORCE_PATH_STYLE: 'false' }).S3_FORCE_PATH_STYLE).toBe(false);
  });

  it('S3_ENDPOINT가 URL이 아니면 기동 중단', () => {
    expect(() => validateEnv({ ...base, S3_ENDPOINT: 'localhost:18333' })).toThrow('S3_ENDPOINT');
  });
});

describe('createS3Client', () => {
  it('env의 엔드포인트, 리전, path style 반영', async () => {
    const env = validateEnv(base);
    const config = { get: (key: keyof Env) => env[key] } as unknown as ConfigService<Env, true>;

    const client = createS3Client(config);

    expect(client.config.forcePathStyle).toBe(true);
    await expect(client.config.region()).resolves.toBe('us-east-1');
    const endpoint = await client.config.endpoint?.();
    expect(endpoint?.hostname).toBe('localhost');
    expect(endpoint?.port).toBe(18333);
    client.destroy();
  });
});

describe('validateEnv 판정 설정', () => {
  it('판정은 기본으로 켜고 채택 신뢰도 0.9, 모의 오답 비율 0.1, 주입 프로필은 없음', () => {
    const env = validateEnv(base);
    expect(env).toMatchObject({ JUDGE_ENABLED: true, JUDGE_ADOPTED_CONFIDENCE: 0.9, MOCK_JUDGE_ERROR_RATE: 0.1 });
    expect(env.MOCK_INJECTION_PROFILE).toBeUndefined();
    expect(validateEnv({ ...base, MOCK_INJECTION_PROFILE: '' }).MOCK_INJECTION_PROFILE).toBeUndefined();
  });

  it('문자열 값을 변환하고 범위를 벗어나면 기동 중단', () => {
    expect(validateEnv({ ...base, JUDGE_ENABLED: 'false', MOCK_INJECTION_PROFILE: 'realistic' })).toMatchObject({ JUDGE_ENABLED: false, MOCK_INJECTION_PROFILE: 'realistic' });
    expect(() => validateEnv({ ...base, JUDGE_ADOPTED_CONFIDENCE: '1.5' })).toThrow('JUDGE_ADOPTED_CONFIDENCE');
    expect(() => validateEnv({ ...base, MOCK_INJECTION_PROFILE: 'heavy' })).toThrow('MOCK_INJECTION_PROFILE');
  });
});
