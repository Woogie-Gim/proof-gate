import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { JwtModule, type JwtModuleOptions } from '@nestjs/jwt';
import type { Env } from '../config/env';
import { AccessGuard } from './access.guard';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';

// 서명 키가 없으면 API 기동 중단, 워커는 이 모듈을 쓰지 않아 키 없이 기동
export function jwtOptions(config: ConfigService<Env, true>): JwtModuleOptions {
  const secret = config.get('AUTH_JWT_SECRET', { infer: true });
  if (secret === undefined) {
    throw new Error('AUTH_JWT_SECRET 필요 (32자 이상, .env)');
  }
  return { secret, signOptions: { algorithm: 'HS256', expiresIn: config.get('AUTH_TOKEN_TTL_SECONDS', { infer: true }) } };
}

// 로그인과 전역 접근 가드, API 프로세스 전용
@Module({
  imports: [JwtModule.registerAsync({ useFactory: jwtOptions, inject: [ConfigService] })],
  controllers: [AuthController],
  providers: [AuthService, { provide: APP_GUARD, useClass: AccessGuard }],
})
export class AuthModule {}
