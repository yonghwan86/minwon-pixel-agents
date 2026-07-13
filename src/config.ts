/**
 * 하네스 설정 — 역할별 모델 배정, 재시도, 루브릭 임계값, 단가표.
 *
 * 기본 모델 4종은 6주차(minwon-pixel-agents)의 배정을 계승한다:
 * 검증자(②④)는 생산자(①③)와 다른 계열(provider) 모델로 교차검증한다.
 * 같은 모델은 같은 실수를 잡지 못하기 때문이다.
 */

import type { EvidenceItem, RoleModels, RubricThreshold } from './types.js';

export const VERSION = '1.1.0';

/** 역할별 기본 모델 (CLI/환경변수로 변경 가능) */
export const DEFAULT_MODELS: RoleModels = {
  classify: 'mistralai/mistral-small-3.2-24b-instruct', // ① 대량 단계 → 저렴 + JSON 안정
  classifyReview: 'google/gemma-4-31b-it', //              ② 분류와 다른 계열 교차검증
  draft: 'qwen/qwen3.5-plus-02-15', //                     ③ 한국어 공문 품질
  rubric: 'nvidia/nemotron-3-super-120b-a12b', //          ④ 생성과 다른 대형 모델로 엄격 채점
};

/** 역할별 최대 출력 토큰 (비용 상한) */
export const MAX_TOKENS: Record<keyof RoleModels, number> = {
  classify: 300,
  classifyReview: 250,
  draft: 800,
  rubric: 350,
};

/** 루브릭 합격 기준: 모든 항목 3점 이상 그리고 평균 3.5점 이상 */
export const DEFAULT_RUBRIC_THRESHOLD: RubricThreshold = { minEach: 3, minAvg: 3.5 };

/** 접수 게이트 — 이 범위를 벗어나면 LLM 호출 없이 반려 */
export const INTAKE = { minChars: 20, maxChars: 4000 };

export const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';

/** 실행 설정 (CLI에서 조립) */
export interface HarnessConfig {
  models: RoleModels;
  /** 생성-검증 루프 재시도 횟수 0~3 (총 시도 = retries + 1) */
  maxRetries: number;
  rubricThreshold: RubricThreshold;
  outDir: string;
  mock: boolean;
  /** 배치 동시 처리 건수 */
  concurrency: number;
  /** 답변서·프롬프트에 들어가는 기관명 */
  org: string;
  /** 로드된 법령 지식베이스 (빈 배열이면 근거 없음 모드) */
  evidenceBase: EvidenceItem[];
  /** 지식베이스 파일 경로 (로그 표기용) */
  knowledgePath: string;
  apiKey: string;
  baseUrl: string;
}

export function clampRetries(n: number): number {
  if (Number.isNaN(n)) return 1;
  return Math.max(0, Math.min(3, Math.floor(n)));
}

/** 모델 계열(provider prefix) — 교차검증 점검에 사용 */
export function familyOf(model: string): string {
  return model.split('/')[0] ?? model;
}

/** 생산자-검증자가 같은 계열이면 경고 문구를 반환 (실행은 막지 않음) */
export function crossCheckWarnings(models: RoleModels): string[] {
  const warnings: string[] = [];
  if (familyOf(models.classify) === familyOf(models.classifyReview)) {
    warnings.push(
      `분류(${models.classify})와 분류검증(${models.classifyReview})이 같은 계열입니다 — 교차검증 효과가 떨어집니다.`,
    );
  }
  if (familyOf(models.draft) === familyOf(models.rubric)) {
    warnings.push(
      `답변생성(${models.draft})과 루브릭채점(${models.rubric})이 같은 계열입니다 — 교차검증 효과가 떨어집니다.`,
    );
  }
  return warnings;
}

// ─────────────────────────────── 비용 추정 ───────────────────────────────

interface Price {
  in: number; // USD / 1M input tokens
  out: number; // USD / 1M output tokens
}

/** OpenRouter 단가표 (6주차 pricing.ts 계승). 미등재 모델은 비용 "—" 처리. */
const MODEL_PRICING: Record<string, Price> = {
  'nvidia/nemotron-3-super-120b-a12b': { in: 0.1, out: 0.5 },
  'google/gemma-4-31b-it': { in: 0.12, out: 0.36 },
  'microsoft/phi-4': { in: 0.068, out: 0.138 },
  'meta-llama/llama-4-maverick': { in: 0.15, out: 0.6 },
  'mistralai/mistral-small-3.2-24b-instruct': { in: 0.075, out: 0.2 },
  'qwen/qwen3.5-plus-02-15': { in: 0.26, out: 1.56 },
  'google/gemini-2.5-flash': { in: 0.3, out: 2.5 },
};

export function estimateCostUsd(model: string, inputTokens: number, outputTokens: number): number {
  const p = MODEL_PRICING[model];
  if (!p) return 0;
  return (inputTokens / 1_000_000) * p.in + (outputTokens / 1_000_000) * p.out;
}

export function formatCostUsd(usd: number): string {
  if (usd === 0) return '$0';
  if (usd < 0.0001) return '<$0.0001';
  return `$${usd.toFixed(4)}`;
}
