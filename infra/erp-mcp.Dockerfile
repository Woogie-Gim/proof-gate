# 모의 ERP MCP 서버 이미지, 빌드 컨텍스트는 저장소 루트
FROM node:24-slim
WORKDIR /app
RUN corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
COPY packages/schema/package.json packages/schema/
COPY packages/eval/package.json packages/eval/
RUN pnpm install --frozen-lockfile --ignore-scripts --filter api...

# erp-mcp와 도구 계약만 복사, 다른 모듈을 참조하면 컴파일 실패
COPY packages/schema packages/schema
COPY apps/api/tsconfig.json apps/api/tsconfig.erp-mcp.json apps/api/
COPY apps/api/src/erp-mcp.ts apps/api/src/
COPY apps/api/src/erp-mcp apps/api/src/erp-mcp
RUN pnpm --filter @proofgate/schema build && pnpm --filter api exec tsc -p tsconfig.erp-mcp.json

RUN mkdir /data && chown node:node /data
USER node
WORKDIR /app/apps/api
CMD ["node", "dist/erp-mcp.js"]
