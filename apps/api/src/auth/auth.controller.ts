import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import { parseInput } from '../common/parse-input';
import { Public } from './access';
import { AuthService, type LoginResponse, loginSchema } from './auth.service';

@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Public()
  @Post('login')
  @HttpCode(200)
  login(@Body() body: unknown): Promise<LoginResponse> {
    return this.auth.login(parseInput(loginSchema, body));
  }
}
