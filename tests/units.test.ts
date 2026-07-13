import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  extractCitations,
  loadEvidenceBase,
  selectEvidence,
  verifyCitations,
} from '../src/evidence.js';
import {
  parseClassification,
  parseRubric,
  parseVerdict,
  rubricVerdict,
} from '../src/stages.js';

// ─────────────────────────────── 근거 계층 ───────────────────────────────

const BASE = loadEvidenceBase('knowledge/petro-regulations.json');

test('지식베이스 로드: 5개 조항이 스키마에 맞게 로드된다', () => {
  assert.equal(BASE.length, 5);
  assert.ok(BASE.every((e) => e.조항.startsWith('제') && e.keywords.length > 0));
});

test('지식베이스 로드: 파일이 없으면 빈 배열(근거 없음 모드)', () => {
  assert.deepEqual(loadEvidenceBase('knowledge/없는파일.json'), []);
});

test('근거 선별: 가짜석유·품질검사 민원 → 제25조와 제29조가 함께 선택된다', () => {
  const picked = selectEvidence(BASE, '주유 후 출력이 떨어져 가짜석유가 의심되어 품질검사를 요청합니다');
  const 조항들 = picked.map((e) => e.조항);
  assert.ok(조항들.includes('제25조') && 조항들.includes('제29조'));
});

test('근거 선별: 가격표시 민원 → 제38조의2가 선두로 선택된다', () => {
  const picked = selectEvidence(BASE, '가격표시판에는 리터당 1,598원인데 실제 결제는 더 비싸게 청구되었습니다');
  assert.equal(picked[0]?.조항, '제38조의2');
});

test('근거 선별: 키워드 무관 민원 → 억지 주입 없이 빈 배열', () => {
  assert.deepEqual(selectEvidence(BASE, '민원 처리 절차가 궁금합니다'), []);
});

test('근거 선별: 같은 입력이면 항상 같은 결과 (결정적)', () => {
  const t = '가격표시판과 실제 결제 금액이 다릅니다';
  assert.deepEqual(selectEvidence(BASE, t), selectEvidence(BASE, t));
});

test('인용 추출: 제n조의m 형식을 조 단위로 정규화한다', () => {
  const c = extractCitations('「석유 및 석유대체연료 사업법」 제38조의2 및 「같은 법」 제 39 조 참조');
  assert.deepEqual(c[0], { 법령: '석유 및 석유대체연료 사업법', 조항: '제38조의2' });
  assert.equal(c[1]?.조항, '제39조');
});

test('인용 검증: 법령명이 같아도 조항이 다르면 위반', () => {
  const allowed = BASE.filter((e) => e.조항 === '제29조');
  const v = verifyCitations('「석유 및 석유대체연료 사업법」 제77조에 따라', allowed);
  assert.equal(v.length, 1);
});

// ─────────────────────────────── 관대한 파서 ───────────────────────────────

test('분류 파서: 코드펜스로 감싼 JSON도 해석한다', () => {
  const c = parseClassification('```json\n{"대분류":"품질","소분류":"a","처리유형":"현장검사","긴급도":"높음","요지":"r"}\n```');
  assert.equal(c?.대분류, '품질');
});

test('분류 파서: 필수 필드(대분류·요지) 누락 시 null', () => {
  assert.equal(parseClassification('{"소분류":"a"}'), null);
});

test('검증 파서: JSON 실패 시 정규식 폴백, 그마저 없으면 fail 처리', () => {
  assert.equal(parseVerdict('결과: pass: true 입니다').pass, true);
  assert.equal(parseVerdict('알 수 없는 응답').pass, false);
});

test('루브릭 파서: 문자열 점수를 숫자로, 범위를 1~5로 보정한다', () => {
  const r = parseRubric('{"사실성":"4","완결성":9,"톤":0,"형식":3,"총평":"ok"}');
  assert.equal(r?.사실성, 4);
  assert.equal(r?.완결성, 5);
  assert.equal(r?.톤, 1);
});

test('루브릭 판정: 항목 미달이면 평균이 높아도 불합격 + 사유 명시', () => {
  const v = rubricVerdict(
    { 사실성: 2, 완결성: 5, 톤: 5, 형식: 5, 총평: '' },
    { minEach: 3, minAvg: 3.5 },
  );
  assert.equal(v.pass, false);
  assert.match(v.feedback, /사실성 2점/);
});
