/**
 * 규칙 가드 — LLM 검증에 앞서 도는 결정적(deterministic) 검사 계층.
 *
 * 검증을 LLM에만 맡기면 LLM의 실수가 곧 하네스의 실수가 된다. 그래서 답변 초안은
 * ① 규칙 가드(무비용·결정적) → ② LLM 루브릭 채점(교차 모델) 순서의 이중 관문을
 * 통과해야 한다. 규칙에서 걸리면 루브릭 호출 없이 즉시 재작성 → 토큰 절약.
 *
 * ※ 아래 규칙은 공공기관 민원 회신 지침을 본뜬 "예시"다. 실제 도입 시 기관의
 *   회신 지침·감사 기준으로 교체한다.
 */

import { verifyCitations } from './evidence.js';
import type { EvidenceItem, RuleViolation } from './types.js';

// ─────────────────────────────── PII 마스킹 (접수 게이트용) ───────────────────────────────

const PII_PATTERNS: Array<{ label: string; re: RegExp; mask: string }> = [
  {
    label: '주민등록번호',
    re: /\d{6}\s*-\s*[1-4]\d{6}/g,
    mask: '[주민등록번호 마스킹]',
  },
  {
    label: '전화번호',
    re: /01[016789][-.\s]?\d{3,4}[-.\s]?\d{4}/g,
    mask: '[전화번호 마스킹]',
  },
  {
    label: '이메일',
    re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
    mask: '[이메일 마스킹]',
  },
];

/** 민원 원문에서 PII를 마스킹한다. LLM에는 마스킹본만 전달된다. */
export function maskPII(text: string): { masked: string; items: string[] } {
  let masked = text;
  const items: string[] = [];
  for (const p of PII_PATTERNS) {
    const found = masked.match(p.re);
    if (found && found.length > 0) {
      items.push(`${p.label} ${found.length}건`);
      masked = masked.replace(p.re, p.mask);
    }
  }
  return { masked, items };
}

// ─────────────────────────────── 답변 초안 규칙 검사 ───────────────────────────────

/** 금지 패턴 — 발견되면 위반 */
const FORBIDDEN: Array<{ rule: string; re: RegExp; detail: string }> = [
  {
    rule: '확정적 기한 약속 금지',
    re: /\d+\s*(?:일|주|개월|시간)\s*(?:이내|안)[^.\n]{0,30}(?:하겠습니다|해\s*드리겠습니다|드리겠습니다|완료)/,
    detail: '구체적 기한을 확약하는 표현 — 이행 불가 시 새로운 민원의 원인이 됨',
  },
  {
    rule: '단정적 이행 약속 금지',
    re: /(?:반드시|즉시|무조건|틀림없이)[^.\n]{0,30}(?:하겠습니다|해\s*드리겠습니다|드리겠습니다)/,
    detail: '반드시/즉시 등 단정 표현으로 이행을 확약',
  },
  {
    rule: '법적 책임 인정·배상 확약 금지',
    re: /(?:저희|당원|기관|우리)의?\s*(?:과실|잘못|책임)\s*(?:입니다|임을 인정)|(?:배상|보상)(?:하겠|해\s*드리겠)/,
    detail: '조사 확정 전 책임 인정 또는 배상 확약',
  },
  {
    rule: '개인정보 노출 금지',
    re: /01[016789][-.\s]?\d{3,4}[-.\s]?\d{4}|\d{6}\s*-\s*[1-4]\d{6}/,
    detail: '답변 본문에 마스킹되지 않은 전화번호·주민등록번호가 포함됨',
  },
];

/** 필수 요소 — 없으면 위반 */
const REQUIRED: Array<{ rule: string; re: RegExp; detail: string }> = [
  {
    rule: '인사·감사 표현 필수',
    re: /감사합니다|감사드립니다|안녕하/,
    detail: '민원 회신의 기본 예절인 인사 또는 감사 표현이 없음',
  },
  {
    rule: '문의처 안내 필수',
    re: /문의|연락|담당/,
    detail: '추가 문의 경로(담당 부서·연락 방법) 안내가 없음',
  },
];

const MIN_ANSWER_CHARS = 200;
const MAX_ANSWER_CHARS = 2000;
const MIN_LIST_ITEMS = 2;

/** 개조식 항목(번호·기호로 시작하는 줄) 수 */
function countListItems(text: string): number {
  const matches = text.match(/^\s*(?:\d+\.|[-•◦○□◇])\s+/gm);
  return matches ? matches.length : 0;
}

/**
 * 답변 초안에 규칙 가드를 실행한다. 위반이 없으면 빈 배열.
 * 위반 목록은 그대로 재작성 피드백으로 ③ 답변 생성 에이전트에 주입된다.
 * @param allowedEvidence 초안에 주입된 근거 목록 — 목록 밖 법령 인용은 환각으로 간주
 */
export function runRuleGuard(answer: string, allowedEvidence: EvidenceItem[] = []): RuleViolation[] {
  const violations: RuleViolation[] = [];
  const trimmed = answer.trim();

  // 인용 역검증 — 초안이 인용한 「법령」 제n조가 허용 근거 목록에 실재하는지 대조
  violations.push(...verifyCitations(trimmed, allowedEvidence));

  for (const f of FORBIDDEN) {
    const m = trimmed.match(f.re);
    if (m) {
      violations.push({ rule: f.rule, detail: `${f.detail} (발견: "${m[0].slice(0, 40)}")` });
    }
  }
  for (const r of REQUIRED) {
    if (!r.re.test(trimmed)) {
      violations.push({ rule: r.rule, detail: r.detail });
    }
  }

  if (trimmed.length < MIN_ANSWER_CHARS) {
    violations.push({
      rule: '최소 분량 미달',
      detail: `${trimmed.length}자 — 최소 ${MIN_ANSWER_CHARS}자 이상이어야 함`,
    });
  }
  if (trimmed.length > MAX_ANSWER_CHARS) {
    violations.push({
      rule: '최대 분량 초과',
      detail: `${trimmed.length}자 — ${MAX_ANSWER_CHARS}자 이하로 요약 필요`,
    });
  }

  const listItems = countListItems(trimmed);
  if (listItems < MIN_LIST_ITEMS) {
    violations.push({
      rule: '개조식 형식 미준수',
      detail: `번호·기호 항목이 ${listItems}개 — 처리 내용은 ${MIN_LIST_ITEMS}개 이상의 개조식 항목으로 작성`,
    });
  }

  return violations;
}
