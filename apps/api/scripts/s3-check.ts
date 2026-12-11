import { createHash, randomBytes } from 'node:crypto';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { config } from 'dotenv';

// S3 버킷 접근과 업로드, 다운로드 왕복 확인 스크립트, 검증용 객체는 마지막에 삭제

config({ path: ['../../.env', '.env'], quiet: true });

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} 필요`);
  }
  return value;
}

// S3_ENDPOINT가 없으면 docker compose 기본 호스트 포트로 로컬 엔드포인트 구성
const endpoint = process.env.S3_ENDPOINT || `http://localhost:${process.env.S3_HOST_PORT || '18333'}`;
console.log(`엔드포인트 ${endpoint}${process.env.S3_ENDPOINT ? '' : ' (S3_ENDPOINT 없음, 기본값 사용)'}`);
const bucket = required('S3_BUCKET');

const client = new S3Client({
  endpoint,
  region: process.env.S3_REGION ?? 'us-east-1',
  forcePathStyle: process.env.S3_FORCE_PATH_STYLE !== 'false',
  credentials: {
    accessKeyId: required('S3_ACCESS_KEY'),
    secretAccessKey: required('S3_SECRET_KEY'),
  },
});

const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

async function main() {
  await client.send(new HeadBucketCommand({ Bucket: bucket }));
  console.log(`통과  HeadBucket ${endpoint}/${bucket}`);

  const body = randomBytes(1024);
  const key = `s3-check/${sha256(body)}`;

  try {
    await client.send(
      new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: 'application/octet-stream' }),
    );
    console.log(`통과  PutObject ${key}`);

    const object = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    if (!object.Body) {
      throw new Error('실패  GetObject 본문 없음');
    }
    const downloaded = await object.Body.transformToByteArray();
    if (sha256(downloaded) !== sha256(body)) {
      throw new Error('실패  업로드와 다운로드 해시 불일치');
    }
    console.log(`통과  GetObject ${downloaded.byteLength} bytes, sha256 일치`);
  } finally {
    await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    console.log(`정리  DeleteObject ${key}`);
  }
}

main()
  .catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => client.destroy());
