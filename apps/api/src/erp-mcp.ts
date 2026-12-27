import { config } from 'dotenv';
import { z } from 'zod';
import { EntryStore } from './erp-mcp/entry-store';
import { createErpHttpServer } from './erp-mcp/server';

// 모의 ERP MCP 서버 진입점, API와 워커와 다른 프로세스 (SPEC 7.12)

config({ path: ['../../.env', '.env'], quiet: true });

const env = z
  .object({
    // 인증이 없으므로 기본은 로컬에서만 접근
    ERP_MCP_HOST: z.string().min(1).default('127.0.0.1'),
    ERP_MCP_PORT: z.coerce.number().int().positive().default(3200),
    // 전기 내역 SQLite 파일(apps/api 기준)
    ERP_DB_PATH: z.string().min(1).default('data/erp.db'),
  })
  .parse(process.env);

const store = new EntryStore(env.ERP_DB_PATH);
const server = createErpHttpServer(store, (event) => console.log(JSON.stringify({ at: new Date().toISOString(), ...event })));

server.listen(env.ERP_MCP_PORT, env.ERP_MCP_HOST, () => {
  console.log(`모의 ERP MCP 서버 http://${env.ERP_MCP_HOST}:${env.ERP_MCP_PORT}/mcp`);
});

// 처리 중인 요청을 마친 뒤 저장소를 닫음
function shutdown(): void {
  server.close(() => {
    store.close();
    process.exit(0);
  });
  server.closeIdleConnections();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
