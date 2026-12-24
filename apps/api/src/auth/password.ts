import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

// 비밀번호 scrypt 해시, 저장 형식은 scrypt$N$r$p$salt$hash (salt와 hash는 base64)

const PARAMS = { N: 32_768, r: 8, p: 1 };
const KEY_LENGTH = 32;
const SALT_LENGTH = 16;
// N 32768, r 8은 32MiB를 쓰므로 Node 기본 한도보다 크게 지정
const MAX_MEMORY = 64 * 1024 * 1024;

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password.normalize('NFKC'), salt, KEY_LENGTH, { ...PARAMS, maxmem: MAX_MEMORY }, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

const PREFIX = `scrypt$${PARAMS.N}$${PARAMS.r}$${PARAMS.p}`;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_LENGTH);
  const key = await derive(password, salt);
  return `${PREFIX}$${salt.toString('base64')}$${key.toString('base64')}`;
}

// 저장 형식이나 매개변수가 다르면 불일치로 처리
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  const [salt, hash] = parts.slice(4);
  if (parts.length !== 6 || parts.slice(0, 4).join('$') !== PREFIX || !salt || !hash) {
    return false;
  }
  const expected = Buffer.from(hash, 'base64');
  const actual = await derive(password, Buffer.from(salt, 'base64'));
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
