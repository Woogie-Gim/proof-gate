import { createParamDecorator, type ExecutionContext, SetMetadata, UnauthorizedException } from '@nestjs/common';
import type { UserRole } from '../generated/prisma/enums';

// 경로별 접근 선언, 선언이 없는 경로는 AccessGuard가 막음 (SPEC 7.11)

export type AccessRule = 'public' | readonly UserRole[];
export const ACCESS_RULE = 'access_rule';

export const Public = () => SetMetadata<string, AccessRule>(ACCESS_RULE, 'public');
export const Roles = (...roles: UserRole[]) => SetMetadata<string, AccessRule>(ACCESS_RULE, roles);

export interface AuthUser {
  id: string;
  name: string;
  role: UserRole;
}

// 가드와 데코레이터가 쓰는 요청 일부
export interface AuthRequest {
  headers: { authorization?: string };
  user?: AuthUser;
}

// 가드가 확인한 로그인 사용자
export const CurrentUser = createParamDecorator((_data: unknown, context: ExecutionContext): AuthUser => {
  const { user } = context.switchToHttp().getRequest<AuthRequest>();
  if (user === undefined) {
    throw new UnauthorizedException('로그인 필요');
  }
  return user;
});
