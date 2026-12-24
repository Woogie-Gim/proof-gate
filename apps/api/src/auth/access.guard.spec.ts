import { Controller, Get, type INestApplication, Module, Post } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD, NestFactory } from '@nestjs/core';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../config/env';
import { validateEnv } from '../config/env';
import type { UserRole } from '../generated/prisma/enums';
import { PrismaService } from '../prisma/prisma.service';
import { type AuthUser, CurrentUser, Public, Roles } from './access';
import { AccessGuard } from './access.guard';
import { jwtOptions } from './auth.module';

const SECRET = 's'.repeat(48);
const IDS: Record<UserRole, string> = {
  UPLOADER: '019b0000-0000-7000-8000-000000000001',
  REVIEWER: '019b0000-0000-7000-8000-000000000002',
  ADMIN: '019b0000-0000-7000-8000-000000000003',
};
const users = new Map<string, AuthUser>();

@Controller('t')
class ProbeController {
  @Public()
  @Get('open')
  open() {
    return { ok: true };
  }

  @Roles('REVIEWER')
  @Post('review')
  review(@CurrentUser() user: AuthUser) {
    return user;
  }

  @Get('undeclared')
  undeclared() {
    return { ok: true };
  }
}

@Module({
  imports: [JwtModule.register({ secret: SECRET, signOptions: { algorithm: 'HS256', expiresIn: 60 } })],
  controllers: [ProbeController],
  providers: [
    { provide: PrismaService, useValue: { user: { findUnique: ({ where }: { where: { id: string } }) => Promise.resolve(users.get(where.id) ?? null) } } },
    { provide: APP_GUARD, useClass: AccessGuard },
  ],
})
class ProbeModule {}

describe('AccessGuard', () => {
  let app: INestApplication;
  let base: string;
  let jwt: JwtService;

  beforeAll(async () => {
    app = await NestFactory.create(ProbeModule, { logger: false });
    await app.listen(0, '127.0.0.1');
    base = await app.getUrl();
    jwt = app.get(JwtService);
    for (const role of ['UPLOADER', 'REVIEWER', 'ADMIN'] as const) users.set(IDS[role], { id: IDS[role], name: role, role });
  });

  afterAll(() => app.close());

  const call = (path: string, token?: string, method = 'GET') =>
    fetch(`${base}/t/${path}`, { method, headers: token === undefined ? {} : { authorization: `Bearer ${token}` } });

  it('공개 경로는 토큰 없이 열린다', async () => {
    expect((await call('open')).status).toBe(200);
  });

  it('토큰이 없거나 서명이 다르거나 만료됐거나 없는 사용자면 401', async () => {
    const forged = await new JwtService({ secret: 'x'.repeat(48) }).signAsync({ sub: IDS.REVIEWER });
    const expired = await jwt.signAsync({ sub: IDS.REVIEWER }, { expiresIn: -10 });
    const unsigned = `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(JSON.stringify({ sub: IDS.REVIEWER })).toString('base64url')}.`;
    const unknown = await jwt.signAsync({ sub: '019b0000-0000-7000-8000-0000000000ff' });
    for (const token of [undefined, forged, expired, unsigned, unknown]) {
      expect((await call('review', token, 'POST')).status).toBe(401);
    }
  });

  it('역할이 맞지 않으면 403, 맞으면 사용자 정보를 넘긴다', async () => {
    for (const role of ['UPLOADER', 'ADMIN'] as const) {
      expect((await call('review', await jwt.signAsync({ sub: IDS[role] }), 'POST')).status).toBe(403);
    }
    const allowed = await call('review', await jwt.signAsync({ sub: IDS.REVIEWER }), 'POST');
    expect(allowed.status).toBe(201);
    expect(await allowed.json()).toEqual({ id: IDS.REVIEWER, name: 'REVIEWER', role: 'REVIEWER' });
  });

  it('역할을 바꾸면 이미 발급한 토큰에도 바로 반영된다', async () => {
    const token = await jwt.signAsync({ sub: IDS.REVIEWER });
    users.set(IDS.REVIEWER, { id: IDS.REVIEWER, name: 'REVIEWER', role: 'UPLOADER' });
    expect((await call('review', token, 'POST')).status).toBe(403);
    users.set(IDS.REVIEWER, { id: IDS.REVIEWER, name: 'REVIEWER', role: 'REVIEWER' });
  });

  it('권한 선언이 없는 경로는 로그인해도 403', async () => {
    expect((await call('undeclared', await jwt.signAsync({ sub: IDS.ADMIN }))).status).toBe(403);
  });
});

describe('jwtOptions', () => {
  const env = {
    DATABASE_URL: 'postgresql://a:b@localhost:5432/c', REDIS_URL: 'redis://localhost:6379', S3_ENDPOINT: 'http://localhost:18333',
    S3_ACCESS_KEY: 'a', S3_SECRET_KEY: 'b', S3_BUCKET: 'c',
  };
  const configOf = (raw: Record<string, string>) => {
    const parsed = validateEnv(raw);
    return { get: (key: keyof Env) => parsed[key] } as unknown as ConfigService<Env, true>;
  };

  it('서명 키가 비어 있으면 중단하고 32자 미만이면 환경변수 검증에서 거부', () => {
    expect(() => jwtOptions(configOf({ ...env, AUTH_JWT_SECRET: '' }))).toThrow('AUTH_JWT_SECRET');
    expect(() => configOf({ ...env, AUTH_JWT_SECRET: 'short' })).toThrow('AUTH_JWT_SECRET');
    expect(jwtOptions(configOf({ ...env, AUTH_JWT_SECRET: SECRET }))).toMatchObject({ secret: SECRET, signOptions: { expiresIn: 28_800 } });
  });
});
