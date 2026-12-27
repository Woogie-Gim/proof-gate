import { createServer, type Server } from 'node:http';
import { localhostHostValidation, localhostOriginValidation, toNodeHandler } from '@modelcontextprotocol/node';
import { type CallToolResult, createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import {
  ERP_GET_ENTRY,
  ERP_POST_ENTRY,
  type ErpErrorCode,
  getEntryInputSchema,
  getEntryResultSchema,
  postEntryInputSchema,
  postEntryResultSchema,
} from '@proofgate/schema';
import { EntryConflictError, type EntryStore } from './entry-store';

// 전기 요청보다 충분히 큰 본문 상한
const MAX_BODY_BYTES = 64 * 1024;

// ID와 결과만 기록, 이름과 금액과 계좌번호는 넘기지 않음
export type ErpLog = (event: { tool: string; claimId?: string; entryId?: string; outcome: string }) => void;

function success(output: Record<string, unknown>): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(output) }], structuredContent: output };
}

function failure(code: ErpErrorCode): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify({ code }) }], isError: true };
}

// 모의 ERP 도구 등록, 입력은 SDK가 Zod 스키마로 검증한 뒤 전달
export function createErpMcpServer(store: EntryStore, log: ErpLog): McpServer {
  const server = new McpServer({ name: 'proofgate-mock-erp', version: '1.0.0' });

  server.registerTool(
    ERP_POST_ENTRY,
    {
      description: '승인된 청구 1건을 전기, 같은 멱등 키는 기존 전기를 돌려줌',
      inputSchema: postEntryInputSchema,
      outputSchema: postEntryResultSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    (input) => {
      const { claimId } = input;
      try {
        const result = store.post(input);
        log({ tool: ERP_POST_ENTRY, claimId, entryId: result.entryId, outcome: result.duplicate ? 'DUPLICATE' : 'POSTED' });
        return success(result);
      } catch (error) {
        const code = error instanceof EntryConflictError ? 'IDEMPOTENCY_CONFLICT' : 'INTERNAL';
        log({ tool: ERP_POST_ENTRY, claimId, outcome: code });
        return failure(code);
      }
    },
  );

  server.registerTool(
    ERP_GET_ENTRY,
    {
      description: '멱등 키로 전기 내역 조회',
      inputSchema: getEntryInputSchema,
      outputSchema: getEntryResultSchema,
      annotations: { readOnlyHint: true },
    },
    ({ idempotencyKey }) => {
      try {
        return success({ entry: store.find(idempotencyKey) });
      } catch {
        log({ tool: ERP_GET_ENTRY, outcome: 'INTERNAL' });
        return failure('INTERNAL');
      }
    },
  );

  return server;
}

// /mcp는 요청마다 새 서버를 쓰는 상태 없는 Streamable HTTP, /health는 기동 확인
export function createErpHttpServer(store: EntryStore, log: ErpLog): Server {
  const handler = toNodeHandler(createMcpHandler(() => createErpMcpServer(store, log), { maxRequestBodySize: MAX_BODY_BYTES }));
  const validHost = localhostHostValidation();
  const validOrigin = localhostOriginValidation();

  return createServer((req, res) => {
    // 거부하면 검증 함수가 403으로 응답
    if (!validHost(req, res) || !validOrigin(req, res)) return;
    const path = (req.url ?? '').split('?')[0];
    if (path === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"ok"}');
      return;
    }
    if (path !== '/mcp') {
      res.writeHead(404).end();
      return;
    }
    void handler(req, res);
  });
}
