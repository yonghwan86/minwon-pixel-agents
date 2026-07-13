/**
 * 파이프라인 오케스트레이터 — 하네스의 본체.
 *
 *   [입력]  접수 게이트: 길이 검사 + PII 마스킹 (탈락 → 반려, LLM 호출 없음)
 *   [처리]  ① 분석·분류(JSON) ──▶ ③ 답변초안 생성(개조식)
 *   [검증]  ② 분류 교차검증(LLM)      규칙 가드(결정적) ─▶ ④ 루브릭 채점(LLM)
 *           └ 불합격 → 피드백 주입 재시도 ┘ (각 루프 최대 maxRetries+1회)
 *   [출력]  RunLog 반환 → answer.md + runlog.json 저장 (output.ts)
 *
 * 패턴: Pipeline + Producer-Reviewer. 생산자와 검증자는 다른 계열 모델(교차검증),
 * 답변 검증은 규칙(무비용) → 루브릭(LLM) 순서의 이중 관문.
 */

import { estimateCostUsd, INTAKE, VERSION, type HarnessConfig } from './config.js';
import { MAX_TOKENS } from './config.js';
import { selectEvidence } from './evidence.js';
import { c, fmtDur, type Logger } from './log.js';
import { maskPII, runRuleGuard } from './ruleGuard.js';
import {
  buildClassifyMessages,
  buildClassifyReviewMessages,
  buildDraftMessages,
  buildRubricMessages,
  parseClassification,
  parseRubric,
  parseVerdict,
  rubricAvg,
  rubricVerdict,
} from './stages.js';
import type {
  AgentRole,
  ChatMessage,
  ComplaintInput,
  LlmClient,
  RunLog,
  StageId,
} from './types.js';

const PASS = c.green('PASS');
const FAIL = c.red('FAIL');

export async function runPipeline(
  id: string,
  rawText: string,
  client: LlmClient,
  config: HarnessConfig,
  log: Logger,
): Promise<RunLog> {
  const startedAt = new Date().toISOString();
  const t0 = Date.now();

  // ── [입력] 접수 게이트 ──────────────────────────────────────────
  const trimmed = rawText.trim();
  const { masked, items } = maskPII(trimmed);
  const input: ComplaintInput = {
    id,
    raw: trimmed,
    masked,
    maskedItems: items,
    receivedAt: startedAt,
  };

  const runlog: RunLog = {
    harness: 'minwon-harness',
    version: VERSION,
    startedAt,
    endedAt: '',
    input,
    config: {
      models: config.models,
      maxRetries: config.maxRetries,
      rubricThreshold: config.rubricThreshold,
      mock: config.mock,
      org: config.org,
    },
    stages: [],
    verdicts: [],
    finalState: '오류',
    finalReason: '',
    totals: { inputTokens: 0, outputTokens: 0, estCostUsd: 0, durationMs: 0 },
  };

  const finish = (state: RunLog['finalState'], reason: string, error?: string): RunLog => {
    runlog.finalState = state;
    runlog.finalReason = reason;
    if (error) runlog.error = error;
    runlog.endedAt = new Date().toISOString();
    runlog.totals.durationMs = Date.now() - t0;
    return runlog;
  };

  const gateT0 = Date.now();
  if (trimmed.length < INTAKE.minChars) {
    runlog.stages.push({
      stage: 'intake',
      attempt: 1,
      durationMs: Date.now() - gateT0,
      note: `반려 — ${trimmed.length}자 (최소 ${INTAKE.minChars}자)`,
    });
    log(`[접수] ${FAIL} 입력 ${trimmed.length}자 — 최소 ${INTAKE.minChars}자 미만 → ${c.yellow('반려')}`);
    return finish('반려', `입력이 너무 짧음 (${trimmed.length}자 < ${INTAKE.minChars}자)`);
  }
  if (trimmed.length > INTAKE.maxChars) {
    runlog.stages.push({
      stage: 'intake',
      attempt: 1,
      durationMs: Date.now() - gateT0,
      note: `반려 — ${trimmed.length}자 (최대 ${INTAKE.maxChars}자)`,
    });
    log(`[접수] ${FAIL} 입력 ${trimmed.length}자 — 최대 ${INTAKE.maxChars}자 초과 → ${c.yellow('반려')}`);
    return finish('반려', `입력이 너무 김 (${trimmed.length}자 > ${INTAKE.maxChars}자)`);
  }
  runlog.stages.push({
    stage: 'intake',
    attempt: 1,
    durationMs: Date.now() - gateT0,
    note: items.length > 0 ? `PII 마스킹: ${items.join(', ')}` : 'PII 없음',
  });
  log(
    `[접수] ${PASS} ${trimmed.length}자` +
      (items.length > 0 ? ` · ${c.yellow(items.join(', ') + ' 마스킹')}` : ''),
  );

  // ── LLM 호출 공통 래퍼: 계측 + 토큰/비용 집계 ────────────────────
  const callAgent = async (
    agent: AgentRole,
    stage: StageId,
    attempt: number,
    messages: ChatMessage[],
  ): Promise<string> => {
    const model = config.models[agent];
    const t = Date.now();
    const res = await client.chat({ agent, model, messages, maxTokens: MAX_TOKENS[agent], tag: id });
    const durationMs = Date.now() - t;
    runlog.stages.push({
      stage,
      attempt,
      model,
      durationMs,
      inputTokens: res.inputTokens,
      outputTokens: res.outputTokens,
    });
    runlog.totals.inputTokens += res.inputTokens;
    runlog.totals.outputTokens += res.outputTokens;
    runlog.totals.estCostUsd += estimateCostUsd(model, res.inputTokens, res.outputTokens);
    return res.content.trim();
  };

  const maxAttempts = config.maxRetries + 1;

  try {
    // ── [처리·검증 1] ① 분석·분류 ↔ ② 분류 교차검증 루프 ──────────
    let classificationRaw = '';
    let classifyOk = false;
    let feedback = '';

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const retryNote = attempt > 1 ? c.dim(` (시도 ${attempt}, 피드백 반영)`) : '';
      const ct = Date.now();
      classificationRaw = await callAgent(
        'classify',
        'classify',
        attempt,
        buildClassifyMessages(config.org, input.masked, feedback || undefined),
      );
      log(`[① 분석·분류] ${c.cyan(config.models.classify)}${retryNote} → ${fmtDur(Date.now() - ct)}`);

      const parsed = parseClassification(classificationRaw);
      if (!parsed) {
        runlog.verdicts.push({
          gate: 'classifyReview',
          source: 'rule',
          attempt,
          pass: false,
          feedback: '분류 JSON 해석 실패 — 지정 형식으로만 출력 필요',
        });
        log(`[② 분류 검증] ${FAIL} ${c.dim('JSON 해석 실패 → 재분류')}`);
        feedback = '이전 응답이 지정된 JSON 형식이 아니었습니다. JSON 한 줄로만 다시 출력하세요.';
        continue;
      }
      runlog.classification = parsed;
      runlog.classificationRaw = classificationRaw;

      const rt = Date.now();
      const reviewText = await callAgent(
        'classifyReview',
        'classifyReview',
        attempt,
        buildClassifyReviewMessages(config.org, input.masked, classificationRaw),
      );
      const v = parseVerdict(reviewText);
      runlog.verdicts.push({
        gate: 'classifyReview',
        source: 'llm',
        attempt,
        pass: v.pass,
        feedback: v.feedback,
      });
      log(
        `[② 분류 검증] ${c.cyan(config.models.classifyReview)} → ${fmtDur(Date.now() - rt)} ${v.pass ? PASS : FAIL} ${c.dim(`"${v.feedback.slice(0, 60)}"`)}`,
      );
      if (v.pass) {
        classifyOk = true;
        break;
      }
      feedback = v.feedback;
    }

    if (!classifyOk) {
      log(`${c.yellow('→ 분류 미확정 — 답변 단계 진입하지 않고 검토필요 처리')}`);
      return finish('검토필요', `분류가 ${maxAttempts}회 시도에도 검증을 통과하지 못함`);
    }

    // ── [처리 1.5] 근거 선별 — 결정적 코드 (LLM 아님, 같은 입력이면 같은 근거) ──
    const et = Date.now();
    const evidence = selectEvidence(config.evidenceBase, input.masked);
    runlog.evidence = evidence;
    runlog.stages.push({
      stage: 'evidence',
      attempt: 1,
      durationMs: Date.now() - et,
      note:
        evidence.length > 0
          ? evidence.map((e) => `${e.조항} ${e.제목}`).join(', ')
          : '해당 근거 없음 — 법령 인용 금지 모드',
    });
    log(
      evidence.length > 0
        ? `[근거 선별] 규칙기반 → ${evidence.length}건: ${evidence.map((e) => c.cyan(`${e.조항} ${e.제목}`)).join(', ')}`
        : `[근거 선별] ${c.yellow('해당 근거 없음')} — 초안은 법령 인용 없이 작성`,
    );

    // ── [처리·검증 2] ③ 답변초안 ↔ 규칙 가드 + ④ 루브릭 채점 루프 ──
    let answerOk = false;
    let draftFeedback = '';

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const retryNote = attempt > 1 ? c.dim(` (시도 ${attempt}, 피드백 반영)`) : '';
      const dt = Date.now();
      const answer = await callAgent(
        'draft',
        'draft',
        attempt,
        buildDraftMessages(config.org, input.masked, classificationRaw, evidence, draftFeedback || undefined),
      );
      runlog.answer = answer;
      log(`[③ 답변 생성] ${c.cyan(config.models.draft)}${retryNote} → ${fmtDur(Date.now() - dt)} · ${answer.length}자`);

      // 이중 관문 1: 규칙 가드 (결정적, 무비용 — 위반 시 루브릭 호출 없이 재작성)
      const gt = Date.now();
      const violations = runRuleGuard(answer, evidence);
      runlog.stages.push({
        stage: 'ruleGuard',
        attempt,
        durationMs: Date.now() - gt,
        note: violations.length > 0 ? `${violations.length}건 위반` : '통과',
      });
      if (violations.length > 0) {
        const fb = violations.map((v) => `[${v.rule}] ${v.detail}`).join('\n');
        runlog.verdicts.push({ gate: 'ruleGuard', source: 'rule', attempt, pass: false, feedback: fb });
        log(`[검증-규칙] ${FAIL} ${violations.length}건 위반:`);
        for (const v of violations) log(`  ${c.red('✗')} ${v.rule} ${c.dim(`— ${v.detail}`)}`);
        draftFeedback = `규칙 위반 ${violations.length}건 — 아래 사항을 모두 수정하세요:\n${fb}`;
        continue;
      }
      runlog.verdicts.push({
        gate: 'ruleGuard',
        source: 'rule',
        attempt,
        pass: true,
        feedback: '금지표현·필수요소·형식 규칙 전부 통과',
      });
      log(`[검증-규칙] ${PASS} 금지표현·필수요소·형식 통과`);

      // 이중 관문 2: LLM 루브릭 채점 (교차 모델)
      const ut = Date.now();
      const rubricText = await callAgent(
        'rubric',
        'rubric',
        attempt,
        buildRubricMessages(config.org, input.masked, answer, evidence),
      );
      const score = parseRubric(rubricText);
      if (!score) {
        runlog.verdicts.push({
          gate: 'rubric',
          source: 'llm',
          attempt,
          pass: false,
          feedback: '루브릭 JSON 해석 실패',
        });
        log(`[④ 루브릭 채점] ${FAIL} ${c.dim('JSON 해석 실패 → 재작성')}`);
        draftFeedback = '품질 채점 응답을 해석하지 못했습니다. 더 명확한 형식으로 다시 작성하세요.';
        continue;
      }
      runlog.rubric = score;
      const rv = rubricVerdict(score, config.rubricThreshold);
      runlog.verdicts.push({ gate: 'rubric', source: 'llm', attempt, pass: rv.pass, feedback: rv.feedback });
      log(
        `[④ 루브릭 채점] ${c.cyan(config.models.rubric)} → ${fmtDur(Date.now() - ut)} ` +
          `사실성${score.사실성} 완결성${score.완결성} 톤${score.톤} 형식${score.형식} ` +
          `(평균 ${rubricAvg(score).toFixed(2)}) ${rv.pass ? PASS : FAIL}`,
      );
      if (rv.pass) {
        answerOk = true;
        break;
      }
      draftFeedback = rv.feedback;
    }

    if (answerOk) {
      return finish('완료', '분류·규칙·루브릭 검증 전부 통과');
    }
    return finish(
      '검토필요',
      `답변이 ${maxAttempts}회 시도에도 검증을 통과하지 못함 — 마지막 초안 첨부, 담당자 검토 필요`,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log(`[오류] ${c.red(message)}`);
    return finish('오류', 'LLM 호출 중 예외 발생', message);
  }
}
