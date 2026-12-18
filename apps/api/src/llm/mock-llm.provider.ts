import { documentSchemas, type DocumentType } from '@proofgate/schema';
import { classifyWithInjection, extractWithInjection, type InjectionConfig } from './error-injection';
import type { CallContext, LlmInput, LlmProvider } from './llm.types';
import type { MockFixture, MockFixtureIndex } from './mock-fixtures';

// MOCK_LLM=true 제공자, 파일 해시로 정답 라벨을 찾아 돌려주고 설정 비율만큼 오류 주입
export class MockLlmProvider implements LlmProvider {
  readonly model = 'mock';
  readonly promptVersions = { classify: 'mock-v1', extract: 'mock-v1' };
  // 재업로드 시 모델 호출이 없었는지 확인하기 위한 누적 호출 수
  callCount = 0;

  constructor(
    private readonly fixtures: MockFixtureIndex,
    private readonly injection: InjectionConfig,
  ) {}

  classify(input: LlmInput, _context: CallContext): Promise<unknown> {
    return this.respond(() => {
      const fixture = this.fixtureFor(input.fileHash);
      return classifyWithInjection(this.injection, input.fileHash, fixture.fields.type, fixture.level);
    });
  }

  // 실제 유형과 다른 유형을 요청받으면 그 스키마의 필드를 모두 null로 반환
  extract(input: LlmInput, type: DocumentType, runNo: number, context: CallContext): Promise<unknown> {
    return this.respond(() => {
      const fixture = this.fixtureFor(input.fileHash);
      if (fixture.fields.type !== type) {
        const keys = Object.keys(documentSchemas[type].shape).filter((key) => key !== 'type');
        return { type, ...Object.fromEntries(keys.map((key) => [key, null])) };
      }
      return extractWithInjection(this.injection, input.fileHash, fixture.fields, runNo, context.attempt, fixture.level);
    });
  }

  // 호출 수를 세고 동기 예외도 거부된 Promise로 전달
  private respond(produce: () => unknown): Promise<unknown> {
    this.callCount++;
    return new Promise((resolve) => resolve(produce()));
  }

  private fixtureFor(fileHash: string): MockFixture {
    const fixture = this.fixtures[fileHash];
    if (fixture === undefined) {
      throw new Error(`모의 픽스처에 없는 파일: ${fileHash}`);
    }
    return fixture;
  }
}
