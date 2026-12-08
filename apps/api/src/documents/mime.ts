// 업로드 허용 형식, 클라이언트가 보낸 Content-Type 대신 파일 시그니처로 판별

export const ALLOWED_MIME_TYPES = ['image/png', 'image/jpeg', 'application/pdf'] as const;
export type AllowedMimeType = (typeof ALLOWED_MIME_TYPES)[number];

const SIGNATURES: readonly { mime: AllowedMimeType; bytes: readonly number[] }[] = [
  { mime: 'image/png', bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
  { mime: 'image/jpeg', bytes: [0xff, 0xd8, 0xff] },
  { mime: 'application/pdf', bytes: [0x25, 0x50, 0x44, 0x46, 0x2d] },
];

// 허용 형식이 아니면 null
export function sniffMimeType(data: Uint8Array): AllowedMimeType | null {
  const match = SIGNATURES.find(({ bytes }) => bytes.every((byte, index) => data[index] === byte));
  return match?.mime ?? null;
}
