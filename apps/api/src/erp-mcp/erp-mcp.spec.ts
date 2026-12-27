import { mkdtempSync, rmSync } from 'node:fs';
import { request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { PostEntryInput } from '@proofgate/schema';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ErpClient } from '../posting/erp-client';
import { EntryStore } from './entry-store';
import { createErpHttpServer, type ErpLog } from './server';

const ENTRY: PostEntryInput = {
  idempotencyKey: 'claim:019b0000-0000-7000-8000-000000000001',
  claimId: '019b0000-0000-7000-8000-000000000001',
  claimDate: '2026-10-07',
  amount: 48_123,
  accountHolder: '홍길순',
  maskedAccountNumber: '110-****-***123',
};

describe('모의 ERP MCP 서버', () => {
  let store: EntryStore;
  let server: Server;
  let port: number;
  let erp: ErpClient;
  let logs: Parameters<ErpLog>[0][];

  beforeEach(async () => {
    store = new EntryStore(':memory:');
    logs = [];
    server = createErpHttpServer(store, (event) => logs.push(event));
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    port = (server.address() as AddressInfo).port;
    erp = new ErpClient(`http://127.0.0.1:${port}/mcp`);
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    store.close();
  });

  async function rawCall(args: Record<string, unknown>): Promise<string> {
    const client = new Client({ name: 'test', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
    try {
      const result = await client.callTool({ name: 'erp.post_entry', arguments: args });
      return result.isError === true ? 'TOOL_ERROR' : 'OK';
    } catch {
      return 'PROTOCOL_ERROR';
    } finally {
      await client.close();
    }
  }

  it('전기하고 멱등 키로 조회한다', async () => {
    const result = await erp.postEntry(ENTRY);
    expect(result.duplicate).toBe(false);
    expect(await erp.getEntry(ENTRY.idempotencyKey)).toEqual({ ...ENTRY, entryId: result.entryId, postedAt: result.postedAt });
    expect(await erp.getEntry('claim:없음')).toBeNull();
  });

  it('같은 키를 순서대로 또는 동시에 보내도 전기는 1건이다', async () => {
    const results = await Promise.all(Array.from({ length: 10 }, () => erp.postEntry(ENTRY)));
    results.push(await erp.postEntry(ENTRY));
    expect(store.count()).toBe(1);
    expect(new Set(results.map((result) => result.entryId)).size).toBe(1);
    expect(results.filter((result) => !result.duplicate)).toHaveLength(1);
  });

  it('같은 키의 다른 내용과 같은 청구의 다른 키는 충돌로 거부한다', async () => {
    await erp.postEntry(ENTRY);
    await expect(erp.postEntry({ ...ENTRY, amount: 1 })).rejects.toMatchObject({ code: 'ERP_CONFLICT', retryable: false });
    await expect(erp.postEntry({ ...ENTRY, idempotencyKey: 'other' })).rejects.toMatchObject({ code: 'ERP_CONFLICT' });
    expect(store.count()).toBe(1);
  });

  it('마스킹하지 않은 계좌번호와 정의하지 않은 항목은 서버와 클라이언트가 모두 거부한다', async () => {
    const unmasked = { ...ENTRY, maskedAccountNumber: '110-1234-567123' };
    expect(await rawCall(unmasked)).not.toBe('OK');
    expect(await rawCall({ ...ENTRY, patientName: '홍길순' })).not.toBe('OK');
    await expect(erp.postEntry(unmasked)).rejects.toMatchObject({ code: 'ERP_INVALID_INPUT', retryable: false });
    expect(store.count()).toBe(0);
  });

  it('로그에는 ID와 결과만 남긴다', async () => {
    await erp.postEntry(ENTRY);
    await erp.postEntry(ENTRY);
    await erp.postEntry({ ...ENTRY, amount: 1 }).catch(() => undefined);
    expect(logs.map((log) => log.outcome)).toEqual(['POSTED', 'DUPLICATE', 'IDEMPOTENCY_CONFLICT']);
    expect(JSON.stringify(logs)).not.toMatch(/홍길순|48123|110-/);
  });

  it('localhost가 아닌 Host는 403', async () => {
    const status = await new Promise((done, fail) => {
      request({ port, host: '127.0.0.1', path: '/health', headers: { host: 'evil.example' } }, (res) => {
        res.resume();
        done(res.statusCode);
      }).on('error', fail).end();
    });
    expect(status).toBe(403);
  });

  it('저장소를 다시 열어도 멱등 키가 남는다', () => {
    const dir = mkdtempSync(join(tmpdir(), 'erp-'));
    try {
      const first = new EntryStore(join(dir, 'erp.db'));
      const { entryId } = first.post(ENTRY);
      first.close();
      const reopened = new EntryStore(join(dir, 'erp.db'));
      expect(reopened.post(ENTRY)).toMatchObject({ entryId, duplicate: true });
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

describe('ERP 장애', () => {
  it('연결할 수 없으면 재시도할 수 있는 ERP_UNAVAILABLE', async () => {
    await expect(new ErpClient('http://127.0.0.1:1/mcp').postEntry(ENTRY)).rejects.toMatchObject({ message: 'ERP_UNAVAILABLE', retryable: true });
  });
});
