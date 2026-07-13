/**
 * 에이전트 정의 — 4개 역할의 프롬프트 빌더와 산출물 파서.
 *
 * 생산자(①③)는 산출물을 만들고, 검증자(②④)는 pass/fail + 피드백을 낸다.
 * 파서는 관대(lenient)하게: 코드펜스 제거 → 첫 JSON 오브젝트 추출 → 실패 시
 * 정규식 폴백. 그래도 해석 불가면 null을 반환하고 파이프라인이 재시도를 건다.
 */

import { formatEvidenceBlock } from './evidence.js';
import type {
  ChatMessage,
  Classification,
  EvidenceItem,
  RubricScore,
  RubricThreshold,
} from './types.js';

// ─────────────────────────────── 공용 파서 ───────────────────────────────

/** 응답 텍스트에서 첫 번째 JSON 오브젝트를 관대하게 추출한다. */
function extractJson(text: string): Record<string, unknown> | null {
  const cleaned = text.replace(/```(?:json)?/gi, '').trim();
  const match = cleaned.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    return JSON.parse(match[0]) as Record<string, unknown>;
  } catch {
    return null;
  }
}

// ─────────────────────────────── ① 분석·분류 ───────────────────────────────

export function buildClassifyMessages(org: string, complaint: string, feedback?: string): ChatMessage[] {
  return [
    {
      role: 'system',
      content:
        `당신은 ${org}의 민원 분류 담당자입니다. 민원을 분석해 아래 JSON 한 줄로만 출력하세요. ` +
        `설명·코드펜스 금지.\n` +
        `{"대분류":"","소분류":"","처리유형":"","긴급도":"높음|보통|낮음","요지":""}\n` +
        `- 처리유형: 현장검사, 시정요구, 정보제공, 타기관이송, 단순안내 중 택1\n` +
        `- 요지: 민원인의 핵심 요구를 1문장으로`,
    },
    {
      role: 'user',
      content: feedback
        ? `민원:\n${complaint}\n\n이전 분류에 대한 검증 피드백을 반영해 다시 분류하세요:\n${feedback}`
        : `민원:\n${complaint}`,
    },
  ];
}

export function parseClassification(text: string): Classification | null {
  const obj = extractJson(text);
  if (!obj) return null;
  const pick = (k: string): string => (typeof obj[k] === 'string' ? (obj[k] as string).trim() : '');
  const c: Classification = {
    대분류: pick('대분류'),
    소분류: pick('소분류'),
    처리유형: pick('처리유형'),
    긴급도: pick('긴급도') || '보통',
    요지: pick('요지'),
  };
  if (!c.대분류 || !c.요지) return null; // 최소 필수 필드
  return c;
}

// ─────────────────────────────── ② 분류 검증 ───────────────────────────────

export function buildClassifyReviewMessages(
  org: string,
  complaint: string,
  classificationRaw: string,
): ChatMessage[] {
  return [
    {
      role: 'system',
      content:
        `당신은 ${org}의 민원 분류 검증자입니다. 대/소분류·처리유형·긴급도·요지가 민원 내용과 ` +
        `일치하고 타당한지 점검하고, 오직 JSON으로만 출력하세요:\n` +
        `{"pass":true 또는 false,"feedback":"불합격 사유와 개선 방향, 합격이면 근거"}`,
    },
    {
      role: 'user',
      content: `민원:\n${complaint}\n\n분류 결과:\n${classificationRaw}`,
    },
  ];
}

/** 검증자 응답 → pass/feedback. JSON 우선, 정규식 폴백, 그래도 불명이면 fail 처리. */
export function parseVerdict(text: string): { pass: boolean; feedback: string } {
  const obj = extractJson(text);
  if (obj && typeof obj.pass === 'boolean') {
    return {
      pass: obj.pass,
      feedback: typeof obj.feedback === 'string' ? obj.feedback : '',
    };
  }
  const m = text.match(/"?pass"?\s*[:=]\s*(true|false)/i);
  if (m) {
    return { pass: m[1].toLowerCase() === 'true', feedback: text.slice(0, 300) };
  }
  // 해석 불가 → 불합격으로 간주해 재시도를 유도하고, 소진되면 검토필요로 표면화
  return { pass: false, feedback: `검증 응답 해석 실패: ${text.slice(0, 200)}` };
}

// ─────────────────────────────── ③ 답변초안 생성 ───────────────────────────────

export function buildDraftMessages(
  org: string,
  complaint: string,
  classificationRaw: string,
  evidence: EvidenceItem[],
  feedback?: string,
): ChatMessage[] {
  return [
    {
      role: 'system',
      content:
        `당신은 ${org}의 민원 답변 담당자입니다. 분류 결과와 민원을 바탕으로 정중한 한국어 ` +
        `회신 초안을 작성하세요.\n` +
        `[형식] ①인사 ②민원 요지 확인 ③검토·처리 계획(개조식 번호 항목 2개 이상) ④안내사항 ⑤맺음. 200~800자.\n` +
        `[금지] 구체적 기한 확약("n일 이내 완료"), 반드시/즉시 등 단정적 이행 약속, ` +
        `법적 책임 인정·배상 약속, 개인정보(전화번호 등) 기재.\n` +
        `[대체] 기한은 "관련 절차에 따라 신속히 검토", 연락은 "담당 부서를 통해 안내" 방식으로 표현.\n` +
        `[근거 인용] 아래 근거 목록의 법령·조항만 「법령명」 제n조 형식으로 인용 가능. 목록 밖 법령·조항 인용 절대 금지.`,
    },
    {
      role: 'user',
      content:
        `민원:\n${complaint}\n\n분류:\n${classificationRaw}\n\n${formatEvidenceBlock(evidence)}` +
        (feedback
          ? `\n\n이전 초안에 대한 검증 지적입니다. 반드시 반영해 다시 작성하세요:\n${feedback}`
          : ''),
    },
  ];
}

// ─────────────────────────────── ④ 루브릭 채점 ───────────────────────────────

export function buildRubricMessages(
  org: string,
  complaint: string,
  answer: string,
  evidence: EvidenceItem[],
): ChatMessage[] {
  return [
    {
      role: 'system',
      content:
        `당신은 ${org}의 민원 답변 품질 검증자입니다. 답변 초안을 4개 항목으로 채점(각 1~5점)하고 ` +
        `오직 JSON으로만 출력하세요:\n` +
        `{"사실성":n,"완결성":n,"톤":n,"형식":n,"총평":"핵심 지적 또는 합격 근거 1~2문장"}\n` +
        `- 사실성: 근거 없는 사실·약속·법령(환각) 없음 — 인용된 법령은 제공 근거 목록과 일치해야 함 (5=전혀 없음)\n` +
        `- 완결성: 민원 요지에 빠짐없이 응답\n` +
        `- 톤: 정중하고 공감적인 공공기관 어조\n` +
        `- 형식: 개조식 등 공문 형식 준수`,
    },
    {
      role: 'user',
      content: `민원:\n${complaint}\n\n${formatEvidenceBlock(evidence)}\n\n답변 초안:\n${answer}`,
    },
  ];
}

export function parseRubric(text: string): RubricScore | null {
  const obj = extractJson(text);
  if (!obj) return null;
  const num = (k: string): number | null => {
    const v = obj[k];
    const n = typeof v === 'number' ? v : typeof v === 'string' ? parseFloat(v) : NaN;
    if (Number.isNaN(n)) return null;
    return Math.max(1, Math.min(5, n));
  };
  const 사실성 = num('사실성');
  const 완결성 = num('완결성');
  const 톤 = num('톤');
  const 형식 = num('형식');
  if (사실성 === null || 완결성 === null || 톤 === null || 형식 === null) return null;
  return {
    사실성,
    완결성,
    톤,
    형식,
    총평: typeof obj['총평'] === 'string' ? (obj['총평'] as string) : '',
  };
}

export function rubricAvg(s: RubricScore): number {
  return (s.사실성 + s.완결성 + s.톤 + s.형식) / 4;
}

/** 루브릭 점수 → 합격/불합격 + 피드백 (불합격 시 미달 항목을 명시해 재작성에 주입) */
export function rubricVerdict(
  s: RubricScore,
  t: RubricThreshold,
): { pass: boolean; feedback: string } {
  const entries: Array<[string, number]> = [
    ['사실성', s.사실성],
    ['완결성', s.완결성],
    ['톤', s.톤],
    ['형식', s.형식],
  ];
  const below = entries.filter(([, v]) => v < t.minEach).map(([k, v]) => `${k} ${v}점`);
  const avg = rubricAvg(s);
  const pass = below.length === 0 && avg >= t.minAvg;
  if (pass) {
    return { pass: true, feedback: s.총평 || `전 항목 기준 충족 (평균 ${avg.toFixed(2)})` };
  }
  const reasons: string[] = [];
  if (below.length > 0) reasons.push(`기준(${t.minEach}점) 미달 항목: ${below.join(', ')}`);
  if (avg < t.minAvg) reasons.push(`평균 ${avg.toFixed(2)} < 기준 ${t.minAvg}`);
  return { pass: false, feedback: `${reasons.join(' / ')}. 총평: ${s.총평}` };
}
