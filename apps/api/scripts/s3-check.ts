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

const endpoint = required('S3_ENDPOINT');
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
