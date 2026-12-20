import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';

// 오프라인 도구 전용 네트워크 차단, 다른 import보다 먼저 불러 모델 API 호출을 코드로 막음 (SPEC 6.7)

export class NetworkBlockedError extends Error {}

function blocked(name: string): () => never {
  return () => {
    throw new NetworkBlockedError(`오프라인 도구에서 네트워크 호출 차단: ${name}`);
  };
}

delete process.env.ANTHROPIC_API_KEY;
process.env.MOCK_LLM = 'true';
globalThis.fetch = blocked('fetch');
Object.assign(http, { request: blocked('http.request'), get: blocked('http.get') });
Object.assign(https, { request: blocked('https.request'), get: blocked('https.get') });
Object.assign(net, { connect: blocked('net.connect'), createConnection: blocked('net.createConnection') });
Object.assign(tls, { connect: blocked('tls.connect') });
