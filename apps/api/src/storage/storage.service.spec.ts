import {
  GetObjectCommand,
  HeadObjectCommand,
  NotFound,
  PutObjectCommand,
  S3ServiceException,
  type S3Client,
} from '@aws-sdk/client-s3';
import type { ConfigService } from '@nestjs/config';
import { describe, expect, it, vi } from 'vitest';
import type { Env } from '../config/env';
import { StorageService } from './storage.service';

// S3 없이 동작하도록 S3Client.send를 대역으로 대체하고 전달된 명령을 검사
function setup(send: (command: unknown) => Promise<unknown>) {
  const client = { send: vi.fn(send) };
  const config = { get: () => 'test-bucket' } as unknown as ConfigService<Env, true>;
  const service = new StorageService(client as unknown as S3Client, config);
  return { service, send: client.send };
}

function s3Error(name: string, httpStatusCode: number) {
  return new S3ServiceException({ name, $fault: 'client', $metadata: { httpStatusCode } });
}

describe('StorageService', () => {
  it('put은 버킷, 키, 본문, 콘텐츠 타입으로 PutObject 호출', async () => {
    const { service, send } = setup(() => Promise.resolve({}));
    const body = Buffer.from('pdf');

    await service.put('originals/ab/abc', body, 'application/pdf');

    const command = send.mock.calls[0]?.[0];
    expect(command).toBeInstanceOf(PutObjectCommand);
    expect((command as PutObjectCommand).input).toEqual({
      Bucket: 'test-bucket',
      Key: 'originals/ab/abc',
      Body: body,
      ContentType: 'application/pdf',
    });
  });

  it('get은 GetObject 본문을 Buffer로 반환', async () => {
    const { service, send } = setup(() =>
      Promise.resolve({ Body: { transformToByteArray: () => Promise.resolve(new Uint8Array([1, 2, 3])) } }),
    );

    const result = await service.get('originals/ab/abc');

    expect(send.mock.calls[0]?.[0]).toBeInstanceOf(GetObjectCommand);
    expect(Buffer.isBuffer(result)).toBe(true);
    expect([...result]).toEqual([1, 2, 3]);
  });

  it('get은 본문이 없으면 예외', async () => {
    const { service } = setup(() => Promise.resolve({}));

    await expect(service.get('originals/ab/abc')).rejects.toThrow('빈 객체 본문');
  });

  it('exists는 HeadObject 성공 시 true', async () => {
    const { service, send } = setup(() => Promise.resolve({}));

    await expect(service.exists('masked/ab/abc')).resolves.toBe(true);
    const command = send.mock.calls[0]?.[0];
    expect(command).toBeInstanceOf(HeadObjectCommand);
    expect((command as HeadObjectCommand).input).toEqual({ Bucket: 'test-bucket', Key: 'masked/ab/abc' });
  });

  it('exists는 404 NotFound면 false', async () => {
    const notFound = new NotFound({ message: 'NotFound', $metadata: { httpStatusCode: 404 } });
    const { service } = setup(() => Promise.reject(notFound));

    await expect(service.exists('masked/ab/abc')).resolves.toBe(false);
  });

  it('exists는 403과 네트워크 오류를 없는 객체로 오인하지 않고 전파', async () => {
    const forbidden = setup(() => Promise.reject(s3Error('Forbidden', 403)));
    await expect(forbidden.service.exists('masked/ab/abc')).rejects.toBeInstanceOf(S3ServiceException);

    const network = setup(() => Promise.reject(new Error('ECONNREFUSED')));
    await expect(network.service.exists('masked/ab/abc')).rejects.toThrow('ECONNREFUSED');
  });
});
