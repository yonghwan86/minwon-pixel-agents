/**
 * minwon-harness 설계도 — 입력 → 처리 → 검증 → 출력의 모든 데이터 계약.
 *
 * 이 파일만 읽으면 하네스가 무엇을 받아(ComplaintInput), 무엇을 만들고(Classification,
 * answer), 무엇으로 검증하고(Verdict, RuleViolation, RubricScore), 무엇을 남기는지
 * (RunLog)가 전부 드러난다. 파이프라인 구현은 이 계약을 채우는 일만 한다.
 */

// ─────────────────────────────── 입력 ───────────────────────────────

/** 접수 게이트를 통과한 민원 1건. 파이프라인은 원문(raw)이 아닌 masked만 사용한다. */
export interface ComplaintInput {
  /** 단건: 'single' 또는 파일명, 배치: JSONL의 id */
  id: string;
  /** 접수 원문 (감사로그 보존용) */
  raw: string;
  /** PII(전화번호·주민등록번호·이메일) 마스킹 후 텍스트 — LLM에는 이것만 전달 */
  masked: string;
  /** 마스킹된 항목 요약 (예: "전화번호 1건") */
  maskedItems: string[];
  /** 접수 시각 (ISO 8601) */
  receivedAt: string;
}

// ─────────────────────────────── 처리 ───────────────────────────────

/** ① 분석·분류 에이전트의 구조화 산출물 */
export interface Classification {
  대분류: string;
  소분류: string;
  처리유형: string;
  긴급도: string;
  요지: string;
}

/** LLM 에이전트 역할 4종 — 생산자 2(classify, draft) + 검증자 2(classifyReview, rubric) */
export type AgentRole = 'classify' | 'classifyReview' | 'draft' | 'rubric';

/** 법령 지식베이스의 근거 1건 — 결정적 선별기(evidence.ts)가 초안에 주입한다. */
export interface EvidenceItem {
  id: string;
  법령: string;
  /** 조 단위 표기 (예: "제29조", "제38조의2") */
  조항: string;
  제목: string;
  요지: string;
  /** 민원 텍스트 매칭용 키워드 */
  keywords: string[];
}

/** 역할별 모델 배정. 검증자는 생산자와 다른 계열(provider)이어야 교차검증이 성립한다. */
export interface RoleModels {
  classify: string;
  classifyReview: string;
  draft: string;
  rubric: string;
}

// ─────────────────────────────── 검증 ───────────────────────────────

/** 검증 관문 1회의 판정 결과. 재시도 이력이 verdicts 배열에 그대로 쌓인다. */
export interface Verdict {
  /** 어느 관문에서 나온 판정인가 */
  gate: 'classifyReview' | 'ruleGuard' | 'rubric';
  /** 판정 근원 — rule: 결정적 규칙 엔진, llm: 검증 에이전트 */
  source: 'rule' | 'llm';
  attempt: number;
  pass: boolean;
  feedback: string;
}

/** 규칙 가드 위반 1건 */
export interface RuleViolation {
  rule: string;
  detail: string;
}

/** ④ 루브릭 채점 결과 (각 1~5점) */
export interface RubricScore {
  사실성: number;
  완결성: number;
  톤: number;
  형식: number;
  총평: string;
}

/** 루브릭 합격 기준 */
export interface RubricThreshold {
  /** 모든 항목이 이 점수 이상 */
  minEach: number;
  /** 4개 항목 평균이 이 점수 이상 */
  minAvg: number;
}

// ─────────────────────────────── 실행 기록 ───────────────────────────────

export type StageId =
  | 'intake'
  | 'classify'
  | 'classifyReview'
  | 'evidence'
  | 'draft'
  | 'ruleGuard'
  | 'rubric'
  | 'output';

/** 한 단계 1회 실행의 계측 기록 */
export interface StageRun {
  stage: StageId;
  attempt: number;
  model?: string;
  durationMs: number;
  inputTokens?: number;
  outputTokens?: number;
  note?: string;
}

/**
 * 최종 상태
 * - 완료:     모든 검증 통과 → 자동 초안 확정
 * - 검토필요: 재시도 소진 후에도 검증 미통과 → 사람 검토 플래그 (마지막 초안 첨부)
 * - 반려:     접수 게이트 탈락 (LLM 호출 전 종료)
 * - 오류:     API 오류 등 예외
 */
export type FinalState = '완료' | '검토필요' | '반려' | '오류';

/** 민원 1건 처리의 전체 감사로그 — runlog.json으로 저장된다. */
export interface RunLog {
  harness: 'minwon-harness';
  version: string;
  startedAt: string;
  endedAt: string;
  input: ComplaintInput;
  config: {
    models: RoleModels;
    maxRetries: number;
    rubricThreshold: RubricThreshold;
    mock: boolean;
    org: string;
  };
  /** 단계별 실행 계측 (호출 순서대로) */
  stages: StageRun[];
  /** 검증 관문 판정 이력 (재시도 포함 전체) */
  verdicts: Verdict[];
  classification?: Classification;
  /** 분류 에이전트의 원문 응답 (파싱 실패 진단용) */
  classificationRaw?: string;
  /** 결정적 선별기가 초안에 주입한 법령 근거 (인용 역검증의 허용 목록) */
  evidence?: EvidenceItem[];
  /** 최종(마지막) 답변 초안 */
  answer?: string;
  rubric?: RubricScore;
  finalState: FinalState;
  finalReason: string;
  totals: {
    inputTokens: number;
    outputTokens: number;
    estCostUsd: number;
    durationMs: number;
  };
  error?: string;
}

// ─────────────────────────────── LLM 클라이언트 계약 ───────────────────────────────

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ChatRequest {
  agent: AgentRole;
  model: string;
  messages: ChatMessage[];
  maxTokens: number;
  /** 배치 처리 시 민원 id — MockClient가 건별 시나리오를 구분하는 데 사용 */
  tag?: string;
}

export interface ChatResult {
  content: string;
  inputTokens: number;
  outputTokens: number;
}

/** 파이프라인이 의존하는 유일한 외부 계약. 실 클라이언트/모의 클라이언트가 이를 구현한다. */
export interface LlmClient {
  chat(req: ChatRequest): Promise<ChatResult>;
}
