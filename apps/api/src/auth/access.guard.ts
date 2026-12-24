import { type CanActivate, type ExecutionContext, ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { z } from 'zod';
import { PrismaService } from '../prisma/prisma.service';
import { ACCESS_RULE, type AccessRule, type AuthRequest, type AuthUser } from './access';

const tokenPayloadSchema = z.object({ sub: z.uuid() });

// 전역 가드, 토큰 확인 후 DB의 현재 역할로 접근 판정
@Injectable()
export class AccessGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly jwt: JwtService,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const rule = this.reflector.getAllAndOverride<AccessRule | undefined>(ACCESS_RULE, [context.getHandler(), context.getClass()]);
    if (rule === 'public') {
      return true;
    }
    const request = context.switchToHttp().getRequest<AuthRequest>();
    const user = await this.authenticate(request.headers.authorization);
    // 권한 선언이 없는 경로도 거부
    if (rule === undefined || !rule.includes(user.role)) {
      throw new ForbiddenException('접근 권한 없음');
    }
    request.user = user;
    return true;
  }

  private async authenticate(header: string | undefined): Promise<AuthUser> {
    const token = /^Bearer (\S+)$/i.exec(header ?? '')?.[1];
    const userId = token === undefined ? null : await this.userIdOf(token);
    const user = userId === null ? null : await this.prisma.user.findUnique({ where: { id: userId }, select: { id: true, name: true, role: true } });
    if (user === null) {
      throw new UnauthorizedException('로그인 필요');
    }
    return user;
  }

  // 서명, 만료, 내용이 틀린 토큰은 모두 null
  private async userIdOf(token: string): Promise<string | null> {
    try {
      const payload: unknown = await this.jwt.verifyAsync<Record<string, unknown>>(token, { algorithms: ['HS256'] });
      return tokenPayloadSchema.parse(payload).sub;
    } catch {
      return null;
    }
  }
}
