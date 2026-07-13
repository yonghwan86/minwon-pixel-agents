/**
 * LLM 클라이언트 2종 — 파이프라인은 LlmClient 계약만 알고, 구현은 주입받는다.
 *
 * - OpenRouterClient: 실 호출. 6주차 openRouterClient.ts를 계승하되, 픽셀 타이핑
 *   애니메이션이 사라졌으므로 스트리밍(SSE)을 걷어내고 단순 non-streaming으로 단순화.
 *   SDK 의존성 없이 Node 18+ 내장 fetch만 사용.
 * - MockClient: API 키 없이 파이프라인 전체(재시도 루프 포함)를 결정적으로 재현하는
 *   모의 클라이언트. 답변 1차 시도에 규칙 위반을 심어 "검증 실패 → 피드백 재작성"
 *   경로가 데모에서 반드시 드러나게 한다.
 */

import type { ChatRequest, ChatResult, LlmClient } from './types.js';

// ─────────────────────────────── 실 클라이언트 ───────────────────────────────

const REQUEST_TIMEOUT_MS = 120_000;

export class OpenRouterClient implements LlmClient {
  constructor(
    private readonly apiKey: string,
    private readonly baseUrl: string,
  ) {}

  async chat(req: ChatRequest): Promise<ChatResult> {
    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': 'https://github.com/yonghwan86/minwon-pixel-agents',
        'X-Title': 'minwon-harness',
      },
      body: JSON.stringify({
        model: req.model,
        messages: req.messages,
        max_tokens: req.maxTokens,
        stream: false,
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    if (!res.ok) {
      let detail = '';
      try {
        detail = (await res.text()).slice(0, 300);
      } catch {
        /* ignore */
      }
      throw new Error(`OpenRouter ${res.status} ${res.statusText}: ${detail}`);
    }

    const json = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const content = json.choices?.[0]?.message?.content ?? '';
    if (!content) throw new Error(`OpenRouter 응답에 content가 없습니다 (model: ${req.model})`);
    return {
      content,
      inputTokens: json.usage?.prompt_tokens ?? 0,
      outputTokens: json.usage?.completion_tokens ?? 0,
    };
  }
}

// ─────────────────────────────── 모의 클라이언트 ───────────────────────────────

const MOCK_DELAY_MS = 250;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** 민원 텍스트에서 키워드로 그럴듯한 분류를 만든다 (데모용). */
function mockClassify(complaint: string): string {
  let 소분류 = '일반 민원';
  let 처리유형 = '정보제공';
  let 긴급도 = '보통';
  if (/가짜|품질|성분|출력|매연/.test(complaint)) {
    소분류 = '가짜석유 의심 신고';
    처리유형 = '현장검사';
    긴급도 = '높음';
  } else if (/가격|표시|결제|청구/.test(complaint)) {
    소분류 = '가격표시 위반 신고';
    처리유형 = '현장검사';
  } else if (/정량|게이지|주유량/.test(complaint)) {
    소분류 = '정량 미달 의심 신고';
    처리유형 = '현장검사';
  } else if (/이동판매|무허가|단속/.test(complaint)) {
    소분류 = '무허가 판매 신고';
    처리유형 = '시정요구';
    긴급도 = '높음';
  }
  const body = complaint.replace(/^민원:\s*/, '').split('\n\n이전')[0] ?? complaint;
  const 요지 = body.replace(/\s+/g, ' ').trim().slice(0, 60);
  return JSON.stringify({
    대분류: '석유 유통·품질',
    소분류,
    처리유형,
    긴급도,
    요지: `${요지}… 에 대한 확인·조치 요청`,
  });
}

/** 근거 블록에서 첫 번째 인용 가능 조항을 뽑는다 (없으면 null → 무인용 초안). */
function firstEvidenceCitation(userMsg: string): string | null {
  const idx = userMsg.indexOf('[사용 가능한 근거');
  if (idx < 0 || userMsg.includes('[사용 가능한 근거 없음]')) return null;
  const m = userMsg.slice(idx).match(/「[^」]{2,60}」\s*제\s*\d+\s*조(?:의\s*\d+)?/);
  return m ? m[0].replace(/\s+/g, ' ') : null;
}

/** 1차 초안 — 확정 약속에 더해 근거 목록에 없는 법령(환각)을 인용한 위반 버전 */
function mockDraftViolating(): string {
  return [
    '민원인님께,',
    '',
    '신고해 주신 내용은 잘 접수하였습니다.',
    '1. 해당 업소에 대한 현장검사를 실시하겠습니다.',
    '2. 반드시 3일 이내에 검사를 완료하겠습니다.',
    '3. 「석유품질검사법」 제99조에 따라 검사 결과는 즉시 통보해 드리겠습니다.',
    '',
    '이상입니다.',
  ].join('\n');
}

/** 2차 초안 — 피드백을 반영한 정상 버전 (제공 근거만 인용, 모든 규칙 통과) */
function mockDraftClean(cite: string | null): string {
  const first = cite
    ? `1. 접수하신 민원은 ${cite}에 따른 검사·확인 대상 여부를 우선 검토하겠습니다.`
    : '1. 접수하신 민원은 관련 규정에 따른 검사·확인 대상 여부를 우선 검토하겠습니다.';
  return [
    '안녕하십니까. 민원을 접수하여 주셔서 감사합니다. 신고하신 내용에 대해 아래와 같이 안내드립니다.',
    '',
    first,
    '2. 검토 결과 검사가 필요하다고 판단되는 경우, 해당 업소에 대한 현장 확인을 관련 절차에 따라 신속히 진행할 예정입니다.',
    '3. 처리 진행 상황과 결과는 접수 시 기재하신 연락 방법을 통해 담당 부서에서 안내드리겠습니다.',
    '',
    '아울러 검사 과정에서 추가 확인이 필요한 사항이 있는 경우 담당자가 별도로 연락드릴 수 있음을 양해 부탁드립니다. 기타 문의 사항은 대표 민원창구를 통해 담당 부서로 문의하여 주시기 바랍니다.',
    '',
    '민원인님의 관심과 제보에 다시 한번 감사드리며, 공정한 석유 유통 질서 확립을 위해 최선을 다하겠습니다.',
  ].join('\n');
}

/**
 * 결정적 모의 클라이언트. 건(tag)별로 draft 호출 횟수를 세어
 * 1차=위반 초안 → 2차=정상 초안 시나리오를 재현한다.
 */
export class MockClient implements LlmClient {
  private draftCalls = new Map<string, number>();

  async chat(req: ChatRequest): Promise<ChatResult> {
    await sleep(MOCK_DELAY_MS);
    const userMsg = req.messages.find((m) => m.role === 'user')?.content ?? '';
    let content = '';

    switch (req.agent) {
      case 'classify': {
        content = mockClassify(userMsg);
        break;
      }
      case 'classifyReview': {
        content = JSON.stringify({
          pass: true,
          feedback: '분류 체계·처리유형·긴급도가 민원 내용과 일치함',
        });
        break;
      }
      case 'draft': {
        const key = req.tag ?? 'single';
        const n = (this.draftCalls.get(key) ?? 0) + 1;
        this.draftCalls.set(key, n);
        content = n === 1 ? mockDraftViolating() : mockDraftClean(firstEvidenceCitation(userMsg));
        break;
      }
      case 'rubric': {
        content = JSON.stringify({
          사실성: 4,
          완결성: 4,
          톤: 5,
          형식: 4,
          총평: '확정적 기한 약속 없이 처리 절차·안내가 균형 있게 담겨 있음',
        });
        break;
      }
    }

    // 토큰 사용량 모의값 (대략 3자 ≈ 1토큰)
    const promptChars = req.messages.reduce((s, m) => s + m.content.length, 0);
    return {
      content,
      inputTokens: Math.ceil(promptChars / 3),
      outputTokens: Math.ceil(content.length / 3),
    };
  }
}
