import { randomBytes } from 'node:crypto';
import { Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { z } from 'zod';
import { PrismaService } from '../prisma/prisma.service';
import type { AuthUser } from './access';
import { hashPassword, verifyPassword } from './password';

export const loginSchema = z.object({
  loginId: z.string().trim().min(1).max(100),
  password: z.string().min(1).max(200),
});

export interface LoginResponse {
  accessToken: string;
  user: AuthUser;
}

@Injectable()
export class AuthService {
  // 없는 계정일 때 비교할 해시, 응답 시간으로 계정 유무가 드러나지 않게 함
  private readonly decoyHash = hashPassword(randomBytes(16).toString('hex'));

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
  ) {}

  async login(input: z.infer<typeof loginSchema>): Promise<LoginResponse> {
    const account = await this.prisma.user.findUnique({ where: { loginId: input.loginId } });
    const matched = await verifyPassword(input.password, account?.passwordHash ?? (await this.decoyHash));
    if (account === null || !matched) {
      throw new UnauthorizedException('계정 또는 비밀번호가 올바르지 않음');
    }
    return {
      accessToken: await this.jwt.signAsync({ sub: account.id }),
      user: { id: account.id, name: account.name, role: account.role },
    };
  }
}
