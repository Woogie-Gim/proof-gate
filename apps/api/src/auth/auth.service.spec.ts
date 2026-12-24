import { UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { describe, expect, it } from 'vitest';
import type { PrismaService } from '../prisma/prisma.service';
import { AuthService } from './auth.service';
import { hashPassword, verifyPassword } from './password';

const PASSWORD = 'correct-horse-battery';

describe('비밀번호 해시', () => {
  it('같은 비밀번호도 해시가 다르고 맞는 비밀번호만 통과한다', async () => {
    const [a, b] = await Promise.all([hashPassword(PASSWORD), hashPassword(PASSWORD)]);
    expect(a).not.toBe(b);
    expect(a).not.toContain(PASSWORD);
    await expect(verifyPassword(PASSWORD, a)).resolves.toBe(true);
    await expect(verifyPassword('wrong', a)).resolves.toBe(false);
  });

  it('형식이 틀린 저장값은 항상 불일치', async () => {
    for (const stored of ['', 'disabled', 'scrypt$1$1$1$YQ==$YQ==']) {
      await expect(verifyPassword(PASSWORD, stored)).resolves.toBe(false);
    }
  });
});

describe('AuthService.login', () => {
  it('성공하면 id만 담은 토큰을 주고, 없는 계정과 틀린 비밀번호는 같은 401', async () => {
    const account = { id: '019b0000-0000-7000-8000-000000000002', loginId: 'reviewer', name: '검수자', role: 'REVIEWER', passwordHash: await hashPassword(PASSWORD) };
    const prisma = { user: { findUnique: ({ where }: { where: { loginId: string } }) => Promise.resolve(where.loginId === 'reviewer' ? account : null) } } as unknown as PrismaService;
    const jwt = new JwtService({ secret: 's'.repeat(48) });
    const service = new AuthService(prisma, jwt);

    const result = await service.login({ loginId: 'reviewer', password: PASSWORD });
    expect(result.user).toEqual({ id: account.id, name: '검수자', role: 'REVIEWER' });
    expect(Object.keys(await jwt.verifyAsync<Record<string, unknown>>(result.accessToken)).sort()).toEqual(['iat', 'sub']);

    const errors = await Promise.all(
      [{ loginId: 'reviewer', password: 'wrong' }, { loginId: 'nobody', password: PASSWORD }].map((input) => service.login(input).catch((error: unknown) => error)),
    );
    for (const error of errors) expect(error).toBeInstanceOf(UnauthorizedException);
    expect((errors[0] as Error).message).toBe((errors[1] as Error).message);
  });
});
