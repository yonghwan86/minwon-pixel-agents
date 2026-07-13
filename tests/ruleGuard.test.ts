import assert from 'node:assert/strict';
import { test } from 'node:test';

import { maskPII, runRuleGuard } from '../src/ruleGuard.js';
import type { EvidenceItem } from '../src/types.js';

const E29: EvidenceItem = {
  id: 'E-01',
  법령: '석유 및 석유대체연료 사업법',
  조항: '제29조',
  제목: '가짜석유제품 제조 등의 금지',
  요지: '가짜석유제품의 제조·판매 등 금지',
  keywords: ['가짜석유'],
};

/** 필수요소·분량을 전부 충족하는 무결점 베이스 초안 */
function cleanDraft(extra = ''): string {
  return [
    '안녕하십니까. 민원을 접수하여 주셔서 감사합니다.',
    '1. 접수하신 민원은 관련 규정에 따른 검사 대상 여부를 우선 검토하겠습니다.',
    '2. 검토 결과에 따라 필요한 절차를 관련 규정에 따라 신속히 진행할 예정입니다.',
    extra,
    '기타 문의 사항은 담당 부서로 연락 주시기 바랍니다. 다시 한번 감사드리며, 공정한 유통 질서 확립을 위해 최선을 다하겠습니다. 추가로 확인이 필요한 사항이 있는 경우 담당자가 안내드리겠습니다.',
  ].join('\n');
}

test('무결점 초안은 위반 0건', () => {
  assert.equal(runRuleGuard(cleanDraft(), []).length, 0);
});

test('확정적 기한 약속을 잡아낸다', () => {
  const v = runRuleGuard(cleanDraft('3. 5일 이내에 처리를 완료하겠습니다.'), []);
  assert.ok(v.some((x) => x.rule === '확정적 기한 약속 금지'));
});

test('반드시/즉시 단정 표현을 잡아낸다', () => {
  const v = runRuleGuard(cleanDraft('3. 반드시 조치해 드리겠습니다.'), []);
  assert.ok(v.some((x) => x.rule === '단정적 이행 약속 금지'));
});

test('답변 본문의 미마스킹 전화번호를 잡아낸다', () => {
  const v = runRuleGuard(cleanDraft('3. 010-1234-5678 로 연락드리겠습니다.'), []);
  assert.ok(v.some((x) => x.rule === '개인정보 노출 금지'));
});

test('인사·문의처가 빠지면 필수요소 위반', () => {
  const bare = '1. 검토하겠습니다.\n2. 처리하겠습니다.\n' + '내용 채우기 '.repeat(30);
  const rules = runRuleGuard(bare, []).map((x) => x.rule);
  assert.ok(rules.includes('인사·감사 표현 필수'));
  assert.ok(rules.includes('문의처 안내 필수'));
});

test('200자 미만은 분량 미달 위반', () => {
  const v = runRuleGuard('감사합니다.\n1. 검토\n2. 문의 안내', []);
  assert.ok(v.some((x) => x.rule === '최소 분량 미달'));
});

test('인용 역검증: 근거 목록에 있는 조항 인용은 통과', () => {
  const v = runRuleGuard(
    cleanDraft('3. 「석유 및 석유대체연료 사업법」 제29조에 따른 검토 대상입니다.'),
    [E29],
  );
  assert.equal(v.filter((x) => x.rule === '근거 목록 외 법령 인용 금지').length, 0);
});

test('인용 역검증: 목록에 없는 법령 인용(환각)을 잡아낸다', () => {
  const v = runRuleGuard(cleanDraft('3. 「석유품질검사법」 제99조에 따라 안내드립니다.'), [E29]);
  assert.ok(v.some((x) => x.rule === '근거 목록 외 법령 인용 금지'));
});

test('인용 역검증: 근거 없음 모드에서는 모든 법령 인용이 위반', () => {
  const v = runRuleGuard(
    cleanDraft('3. 「석유 및 석유대체연료 사업법」 제29조에 따라 안내드립니다.'),
    [],
  );
  assert.ok(v.some((x) => x.rule === '근거 목록 외 법령 인용 금지'));
});

test('maskPII: 전화번호·주민번호·이메일을 마스킹하고 항목을 보고한다', () => {
  const { masked, items } = maskPII('연락처 010-1234-5678, 주민 900101-1234567, a@b.co');
  assert.ok(!/010-1234-5678/.test(masked));
  assert.ok(!/900101-1234567/.test(masked));
  assert.ok(!/a@b\.co/.test(masked));
  assert.equal(items.length, 3);
});
