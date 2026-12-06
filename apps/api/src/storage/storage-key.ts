import { createHash } from 'node:crypto';

// ARCHITECTURE 4.1 저장 키 규칙, 원본 sha256 기반 내용 주소 키

export const STORAGE_KINDS = ['originals', 'masked'] as const;
export type StorageKind = (typeof STORAGE_KINDS)[number];

const SHA256_HEX = /^[0-9a-f]{64}$/;

// 바이트의 sha256 소문자 16진수, documents.file_hash와 같은 형식
export function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

// {kind}/{해시 앞 2자리}/{해시}, 형식이 다른 해시는 경로 주입 방지를 위해 거부
export function storageKey(kind: StorageKind, fileHash: string): string {
  if (!SHA256_HEX.test(fileHash)) {
    throw new Error('fileHash는 sha256 소문자 16진수 64자여야 함');
  }
  return `${kind}/${fileHash.slice(0, 2)}/${fileHash}`;
}
