/**
 * 출력 계층 — 파이프라인의 RunLog를 사람용/기계용 산출물로 저장한다.
 *
 * - answer.md  : 담당자가 바로 검토·수정할 수 있는 답변서 (상태·분류·점수 헤더 포함)
 * - runlog.json: 단계별 입출력·모델·토큰·검증 이력 전체 감사로그 (기계 판독용)
 * - 배치 모드  : 건별 폴더 + summary.md / summary.json 집계
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import { formatCostUsd } from './config.js';
import { rubricAvg } from './stages.js';
import type { RunLog } from './types.js';

function timestampSlug(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function sanitize(id: string): string {
  return id.replace(/[^\w.가-힣-]+/g, '_').slice(0, 40) || 'minwon';
}

function stateBadge(runlog: RunLog): string {
  switch (runlog.finalState) {
    case '완료':
      return '✅ 완료 (자동 초안)';
    case '검토필요':
      return '⚠️ 검토필요 (담당자 확인)';
    case '반려':
      return '⛔ 반려 (접수 게이트)';
    default:
      return '❌ 오류';
  }
}

function buildAnswerMd(runlog: RunLog): string {
  const cls = runlog.classification;
  const lines: string[] = [];
  lines.push('# 민원 답변 초안');
  lines.push('');
  lines.push(`- **민원 ID**: ${runlog.input.id}`);
  lines.push(`- **최종 상태**: ${stateBadge(runlog)}`);
  lines.push(`- **판정 사유**: ${runlog.finalReason}`);
  if (cls) {
    lines.push(`- **분류**: ${cls.대분류} > ${cls.소분류} (처리유형: ${cls.처리유형} · 긴급도: ${cls.긴급도})`);
  }
  if (runlog.rubric) {
    const r = runlog.rubric;
    lines.push(
      `- **루브릭**: 사실성 ${r.사실성} · 완결성 ${r.완결성} · 톤 ${r.톤} · 형식 ${r.형식} (평균 ${rubricAvg(r).toFixed(2)})`,
    );
  }
  if (runlog.input.maskedItems.length > 0) {
    lines.push(`- **PII 마스킹**: ${runlog.input.maskedItems.join(', ')}`);
  }
  lines.push(
    `- **생성**: ${runlog.harness} v${runlog.version} · ${runlog.startedAt} · draft=${runlog.config.models.draft}${runlog.config.mock ? ' · (모의 모드)' : ''}`,
  );
  lines.push('');

  if (cls?.요지) {
    lines.push('## 민원 요지');
    lines.push('');
    lines.push(`> ${cls.요지}`);
    lines.push('');
  }

  if (runlog.evidence && runlog.evidence.length > 0) {
    lines.push('## 적용 근거');
    lines.push('');
    for (const e of runlog.evidence) {
      lines.push(`- 「${e.법령}」 ${e.조항}(${e.제목}) — ${e.요지}`);
    }
    lines.push('');
  }

  if (runlog.answer) {
    lines.push('## 답변 본문');
    lines.push('');
    lines.push(runlog.answer);
    lines.push('');
  }

  const failed = runlog.verdicts.filter((v) => !v.pass);
  if (runlog.finalState !== '완료' && failed.length > 0) {
    lines.push('## 검증 미통과 이력 (담당자 참고)');
    lines.push('');
    for (const v of failed) {
      lines.push(`- [시도 ${v.attempt}] ${v.gate} (${v.source}): ${v.feedback.split('\n').join(' / ')}`);
    }
    lines.push('');
  }

  lines.push('---');
  lines.push('');
  lines.push('※ 본 문서는 AI가 생성한 **초안**입니다. 담당자 검토·수정 후 회신하시기 바랍니다.');
  lines.push('');
  return lines.join('\n');
}

export interface WrittenPaths {
  dir: string;
  answerPath: string;
  runlogPath: string;
}

/** 민원 1건의 산출물을 저장하고 경로를 반환한다. */
export function writeRunOutputs(runlog: RunLog, outBase: string, subDir?: string): WrittenPaths {
  const dir = subDir
    ? path.join(outBase, subDir, sanitize(runlog.input.id))
    : path.join(outBase, `${timestampSlug()}-${sanitize(runlog.input.id)}`);
  fs.mkdirSync(dir, { recursive: true });

  const answerPath = path.join(dir, 'answer.md');
  const runlogPath = path.join(dir, 'runlog.json');
  fs.writeFileSync(answerPath, buildAnswerMd(runlog), 'utf-8');
  fs.writeFileSync(runlogPath, JSON.stringify(runlog, null, 2), 'utf-8');
  return { dir, answerPath, runlogPath };
}

/** 배치 요약을 저장한다 (summary.md + summary.json). */
export function writeBatchSummary(
  results: RunLog[],
  outBase: string,
  batchDirName: string,
): { summaryMdPath: string; summaryJsonPath: string } {
  const dir = path.join(outBase, batchDirName);
  fs.mkdirSync(dir, { recursive: true });

  const count = (s: RunLog['finalState']) => results.filter((r) => r.finalState === s).length;
  const totalIn = results.reduce((s, r) => s + r.totals.inputTokens, 0);
  const totalOut = results.reduce((s, r) => s + r.totals.outputTokens, 0);
  const totalCost = results.reduce((s, r) => s + r.totals.estCostUsd, 0);

  const md: string[] = [];
  md.push('# 배치 처리 요약');
  md.push('');
  md.push(
    `총 ${results.length}건 — 완료 ${count('완료')} · 검토필요 ${count('검토필요')} · 반려 ${count('반려')} · 오류 ${count('오류')}`,
  );
  md.push('');
  md.push(`토큰 합계: in ${totalIn.toLocaleString()} / out ${totalOut.toLocaleString()} · 예상 비용 ${formatCostUsd(totalCost)}`);
  md.push('');
  md.push('| ID | 상태 | 분류 | 루브릭 평균 | 시도(답변) | 토큰(in/out) | 사유 |');
  md.push('|---|---|---|---|---|---|---|');
  for (const r of results) {
    const cls = r.classification ? `${r.classification.대분류}>${r.classification.소분류}` : '—';
    const avg = r.rubric ? rubricAvg(r.rubric).toFixed(2) : '—';
    const draftTries = r.stages.filter((s) => s.stage === 'draft').length || '—';
    md.push(
      `| ${r.input.id} | ${r.finalState} | ${cls} | ${avg} | ${draftTries} | ${r.totals.inputTokens}/${r.totals.outputTokens} | ${r.finalReason.slice(0, 40)} |`,
    );
  }
  md.push('');

  const summaryMdPath = path.join(dir, 'summary.md');
  const summaryJsonPath = path.join(dir, 'summary.json');
  fs.writeFileSync(summaryMdPath, md.join('\n'), 'utf-8');
  fs.writeFileSync(
    summaryJsonPath,
    JSON.stringify(
      {
        total: results.length,
        완료: count('완료'),
        검토필요: count('검토필요'),
        반려: count('반려'),
        오류: count('오류'),
        totals: { inputTokens: totalIn, outputTokens: totalOut, estCostUsd: totalCost },
        items: results.map((r) => ({
          id: r.input.id,
          finalState: r.finalState,
          finalReason: r.finalReason,
          classification: r.classification ?? null,
          rubric: r.rubric ?? null,
        })),
      },
      null,
      2,
    ),
    'utf-8',
  );
  return { summaryMdPath, summaryJsonPath };
}
