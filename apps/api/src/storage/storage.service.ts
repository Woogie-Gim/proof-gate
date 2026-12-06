import {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3';
import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env';
import { S3_CLIENT } from './storage.constants';

// S3 호환 스토리지 접근, 버킷은 S3_BUCKET 하나만 사용
@Injectable()
export class StorageService {
  private readonly bucket: string;

  constructor(
    @Inject(S3_CLIENT) private readonly client: S3Client,
    config: ConfigService<Env, true>,
  ) {
    this.bucket = config.get('S3_BUCKET', { infer: true });
  }

  // 같은 키는 덮어씀, 내용 주소 키와 함께 쓰면 재실행해도 결과 동일
  async put(key: string, body: Uint8Array, contentType: string): Promise<void> {
    await this.client.send(
      new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: contentType }),
    );
  }

  // 객체 전체를 메모리로 읽음, 키가 없으면 SDK의 NoSuchKey 예외 전파
  async get(key: string): Promise<Buffer> {
    const output = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    if (!output.Body) {
      throw new Error(`빈 객체 본문: ${key}`);
    }
    return Buffer.from(await output.Body.transformToByteArray());
  }

  // 404만 false, 권한과 네트워크 오류는 없는 객체로 오인하지 않도록 전파
  async exists(key: string): Promise<boolean> {
    try {
      await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return true;
    } catch (error) {
      if (error instanceof S3ServiceException && error.$metadata.httpStatusCode === 404) {
        return false;
      }
      throw error;
    }
  }
}
