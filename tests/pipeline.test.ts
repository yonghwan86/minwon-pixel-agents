import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DEFAULT_MODELS, DEFAULT_RUBRIC_THRESHOLD, type HarnessConfig } from '../src/config.js';
import { loadEvidenceBase } from '../src/evidence.js';
import { MockClient } from '../src/llmClient.js';
import { runPipeline } from '../src/pipeline.js';

const silent = (): void => {};

function makeConfig(): HarnessConfig {
  return {
    models: DEFAULT_MODELS,
    maxRetries: 1,
    rubricThreshold: DEFAULT_RUBRIC_THRESHOLD,
    outDir: 'out',
    mock: true,
    concurrency: 1,
    org: '한국석유관리원',
    evidenceBase: loadEvidenceBase('knowledge/petro-regulations.json'),
    knowledgePath: 'knowledge/petro-regulations.json',
    apiKey: '',
    baseUrl: '',
  };
}

const COMPLAINT =
  '주유소에서 경유를 주유한 뒤 차량 출력이 떨어지고 매연이 심합니다. ' +
  '가짜석유 판매가 의심되니 품질검사를 요청합니다. 연락처는 010-1234-5678 입니다.';

test('통합: 위반 초안 → 피드백 재작성 → 완료, 검증 이력이 감사로그에 남는다', async () => {
  const runlog = await runPipeline('it-01', COMPLAINT, new MockClient(), makeConfig(), silent);

  assert.equal(runlog.finalState, '완료');
  assert.equal(runlog.input.maskedItems.length, 1); // 전화번호 마스킹
  assert.ok(runlog.classification);

  // 근거 선별: 가짜석유·품질 키워드 → 제29조 포함
  assert.ok(runlog.evidence && runlog.evidence.some((e) => e.조항 === '제29조'));

  // 검증 이력: 1차 규칙가드 불합격(환각 인용 포함) → 2차 규칙가드·루브릭 합격
  const guard = runlog.verdicts.filter((v) => v.gate === 'ruleGuard');
  assert.equal(guard[0]?.pass, false);
  assert.match(guard[0]?.feedback ?? '', /근거 목록 외 법령 인용 금지/);
  assert.equal(guard[1]?.pass, true);
  assert.equal(runlog.verdicts.at(-1)?.gate, 'rubric');
  assert.equal(runlog.verdicts.at(-1)?.pass, true);

  // 최종 초안의 법령 인용은 반드시 허용 근거 목록 안의 조항이다 (역검증 통과 증명)
  const cited = runlog.answer?.match(/제\d+조(?:의\d+)?/)?.[0];
  assert.ok(cited && runlog.evidence?.some((e) => e.조항 === cited));
  assert.ok(runlog.totals.inputTokens > 0);
});

test('통합: 20자 미만 입력은 LLM 호출 없이 반려된다', async () => {
  const runlog = await runPipeline('it-02', 'ㅁㄴㅇㄹ', new MockClient(), makeConfig(), silent);
  assert.equal(runlog.finalState, '반려');
  assert.equal(runlog.totals.inputTokens, 0);
  assert.equal(runlog.stages.filter((s) => s.model).length, 0);
});

test('통합: 재시도 0회에서는 위반 초안이 그대로 검토필요로 인계된다', async () => {
  const config = { ...makeConfig(), maxRetries: 0 };
  const runlog = await runPipeline('it-03', COMPLAINT, new MockClient(), config, silent);
  assert.equal(runlog.finalState, '검토필요');
  assert.ok(runlog.answer); // 마지막 초안 첨부
});
