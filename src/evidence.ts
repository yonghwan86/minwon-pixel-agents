/**
 * 근거 계층 (v1.1) — 법령 조항 지식베이스의 결정적 선별과 인용 역검증.
 *
 * 설계 원칙: 근거를 "찾는" 일과 "검증하는" 일에는 LLM을 쓰지 않는다.
 *
 * - 선별: 민원 텍스트의 키워드 매칭(코드)으로 관련 법령 조항을 골라 ③ 답변 생성
 *   프롬프트에 주입한다. 같은 입력이면 항상 같은 근거가 선택된다.
 * - 역검증: 초안이 인용한 「법령명」 제n조가 주입된 근거 목록에 실재하는지 규칙
 *   가드가 대조한다. 목록 밖 인용 = LLM이 지어낸 법령(환각)으로 간주해 재작성.
 *
 * 지식베이스(knowledge/*.json)의 조문은 국가법령정보센터 기준으로 확인한 것만 담는다.
 */

import * as fs from 'node:fs';

import type { EvidenceItem, RuleViolation } from './types.js';

/** 지식베이스 JSON을 읽는다. 파일이 없거나 형식이 깨지면 빈 배열(근거 없음 모드). */
export function loadEvidenceBase(path: string): EvidenceItem[] {
  try {
    const raw = JSON.parse(fs.readFileSync(path, 'utf-8')) as {
      entries?: Array<Partial<EvidenceItem>>;
    };
    if (!Array.isArray(raw.entries)) return [];
    return raw.entries
      .filter(
        (e): e is EvidenceItem =>
          typeof e.id === 'string' &&
          typeof e.법령 === 'string' &&
          typeof e.조항 === 'string' &&
          typeof e.제목 === 'string' &&
          typeof e.요지 === 'string' &&
          Array.isArray(e.keywords),
      )
      .map((e) => ({ ...e, keywords: e.keywords.map(String) }));
  } catch {
    return [];
  }
}

/**
 * 민원 텍스트와 keywords의 일치 수로 점수를 매겨 상위 근거를 고른다.
 * 일치 0건인 항목은 제외 — 억지 근거 주입보다 "근거 없음 모드"가 안전하다.
 */
export function selectEvidence(
  base: EvidenceItem[],
  complaintText: string,
  maxItems = 3,
): EvidenceItem[] {
  const scored = base
    .map((e) => ({
      e,
      score: e.keywords.reduce((s, kw) => (kw && complaintText.includes(kw) ? s + 1 : s), 0),
    }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score || a.e.id.localeCompare(b.e.id));
  return scored.slice(0, maxItems).map(({ e }) => e);
}

/** 텍스트에서 「법령명」 제n조(의m) 형식의 인용을 추출한다 (항·호는 조 단위로 정규화). */
export function extractCitations(text: string): Array<{ 법령: string; 조항: string }> {
  const re = /「([^」]{2,60})」\s*제\s*(\d+)\s*조(의\s*(\d+))?/g;
  const found: Array<{ 법령: string; 조항: string }> = [];
  for (const m of text.matchAll(re)) {
    const 조항 = m[4] ? `제${m[2]}조의${m[4]}` : `제${m[2]}조`;
    found.push({ 법령: (m[1] ?? '').trim(), 조항 });
  }
  return found;
}

/**
 * 초안 속 법령 인용을 허용 근거 목록과 대조한다.
 * 목록에 없는 인용(법령명 또는 조항 불일치)마다 위반 1건을 반환한다.
 */
export function verifyCitations(answer: string, allowed: EvidenceItem[]): RuleViolation[] {
  const citations = extractCitations(answer);
  const violations: RuleViolation[] = [];
  for (const c of citations) {
    const ok = allowed.some((e) => e.법령 === c.법령 && e.조항 === c.조항);
    if (!ok) {
      violations.push({
        rule: '근거 목록 외 법령 인용 금지',
        detail:
          allowed.length === 0
            ? `「${c.법령}」 ${c.조항} — 이 민원에는 제공된 근거가 없으므로 법령 인용 없이 작성해야 함`
            : `「${c.법령}」 ${c.조항} — 제공된 근거 목록에 없는 조항 (환각 위험, 목록 내 조항만 인용 가능)`,
      });
    }
  }
  return violations;
}

/** 프롬프트 주입용 근거 블록 텍스트 */
export function formatEvidenceBlock(evidence: EvidenceItem[]): string {
  if (evidence.length === 0) {
    return '[사용 가능한 근거 없음] 법령·조항을 인용하지 말고 일반 절차 안내로만 작성하세요.';
  }
  const lines = evidence.map(
    (e) => `- 「${e.법령}」 ${e.조항}(${e.제목}): ${e.요지}`,
  );
  return (
    '[사용 가능한 근거 — 아래 목록의 법령·조항만 인용할 수 있으며, 목록에 없는 법령·조항 인용은 금지]\n' +
    lines.join('\n')
  );
}
