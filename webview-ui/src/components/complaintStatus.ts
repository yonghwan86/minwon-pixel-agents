/** Shared labels + status helpers for the complaint pipeline (modal + side panel). */

import type { ComplaintPipelineState } from '../../../core/src/messages.js';
import { estimateCostUsd } from '../pricing.js';

export const STAGE_LABEL: Record<string, string> = {
  idle: '대기',
  classify: '① 분석·분류',
  classifyVerify: '② 분류 검증',
  answer: '③ 답변 생성',
  answerVerify: '④ 답변 검증',
  done: '완료',
};

export const STEP_NUM: Record<string, string> = {
  classify: '①',
  classifyVerify: '②',
  answer: '③',
  answerVerify: '④',
};

export function roleStatusLabel(status: string | undefined): string {
  switch (status) {
    case 'active':
      return '진행중…';
    case 'pass':
      return '통과';
    case 'fail':
      return '불합격';
    case 'done':
      return '완료';
    case 'error':
      return '오류';
    default:
      return '대기';
  }
}

export function roleStatusClass(status: string | undefined): string {
  switch (status) {
    case 'active':
      return 'border-accent text-accent-bright';
    case 'pass':
    case 'done':
      return 'border-border text-accent-bright';
    case 'fail':
    case 'error':
      return 'border-border text-warning';
    default:
      return 'border-border text-text-muted';
  }
}

/** Big status banner text + class for the current pipeline state. */
export function getBanner(state: ComplaintPipelineState): { text: string; className: string } {
  const done = state.stage === 'done';
  const isComplete = state.finalState === '완료';
  if (done) {
    if (isComplete) {
      return {
        text: '✅ 완료 — 최종 답변이 확정되었습니다',
        className: 'border-accent text-accent-bright',
      };
    }
    if (state.finalState === '오류') {
      return {
        text: '❌ 오류 — 처리 중 문제가 발생했습니다',
        className: 'border-border text-warning',
      };
    }
    return {
      text: '⚠️ 검토필요 — 검증을 통과하지 못해 사람 확인이 필요합니다',
      className: 'border-border text-text',
    };
  }
  if (state.running) {
    return {
      text: `⏳ 처리 중 — ${STAGE_LABEL[state.stage] ?? state.stage} · 시도 ${state.attempt ?? 1}`,
      className: 'border-accent text-accent-bright',
    };
  }
  return { text: '대기 중 — “처리 시작”을 누르세요', className: 'border-border text-text-muted' };
}

/** Sum the estimated USD cost across all roles. null if every role is unpriced/zero. */
export function complaintTotalCost(state: ComplaintPipelineState): number | null {
  let total = 0;
  let any = false;
  for (const r of state.roles ?? []) {
    const c = estimateCostUsd(r.model, r.inputTokens ?? 0, r.outputTokens ?? 0);
    if (c !== null) {
      total += c;
      any = true;
    }
  }
  return any ? total : null;
}
