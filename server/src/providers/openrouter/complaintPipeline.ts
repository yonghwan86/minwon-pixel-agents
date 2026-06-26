/**
 * Complaint-processing pipeline (M3.5).
 *
 * A structured 4-role multi-agent workflow, separate from the free-agent engine:
 *   ① classify → ② classify-verify → ③ answer → ④ answer-verify
 * Verification stages return pass/fail + feedback; failures retry the matching
 * generation stage (feedback fed back in) up to `retries` times. Final state is
 * 완료 / 검토필요 / 오류.
 *
 * Each role is a fixed pixel character; the active stage's character animates
 * (typing) while the others idle, so the office literally shows work flowing
 * classify → verify → answer → verify. Model calls reuse streamChat.
 *
 * Integration boundary: like the engine, this only touches AgentStateStore.
 */

import type { ComplaintPipelineState, ComplaintVerdict } from '../../../../core/src/messages.js';
import type { AgentStateStore } from '../../agentStateStore.js';
import { makeApiAgentState } from './agentStateFactory.js';
import type { ChatMessage } from './openRouterClient.js';
import { streamChat } from './openRouterClient.js';

export interface ComplaintModelMap {
  classify?: string;
  classifyVerify?: string;
  answer?: string;
  answerVerify?: string;
}

export interface ComplaintController {
  start(opts: { retries?: number; complaint?: string; models?: ComplaintModelMap }): void;
  getStateMessage(): Record<string, unknown>;
}

type RoleId = 'classify' | 'classifyVerify' | 'answer' | 'answerVerify';

interface RoleDef {
  id: RoleId;
  label: string;
  defaultModel: string;
}

const ROLE_DEFS: RoleDef[] = [
  { id: 'classify', label: '분석·분류', defaultModel: 'mistralai/mistral-small-3.2-24b-instruct' },
  { id: 'classifyVerify', label: '분류 검증', defaultModel: 'google/gemma-4-31b-it' },
  { id: 'answer', label: '답변 생성', defaultModel: 'qwen/qwen3.5-plus-02-15' },
  { id: 'answerVerify', label: '답변 검증', defaultModel: 'nvidia/nemotron-3-super-120b-a12b' },
];

/** Built-in demo complaint (Korean). Replaceable via the start message later. */
const SAMPLE_COMPLAINT =
  '안녕하세요. 저는 행복동 123번지에 거주하는 주민입니다. ' +
  '집 앞 도로(행복로 15길)에 한 달 전부터 큰 포트홀이 생겨 차량 바퀴가 빠질 정도이고, ' +
  '밤에는 가로등도 꺼져 있어 보행자가 매우 위험합니다. 빠른 보수와 가로등 점검을 요청합니다. ' +
  '언제쯤 처리가 가능한지 답변 부탁드립니다.';

const CLASSIFY_MAX_TOKENS = 220;
const VERIFY_MAX_TOKENS = 180;
const ANSWER_MAX_TOKENS = 400;

function clampRetries(n: number | undefined): number {
  if (typeof n !== 'number' || Number.isNaN(n)) return 1;
  return Math.max(0, Math.min(3, Math.floor(n)));
}

/** Lenient parse of a verifier reply into pass + feedback. */
function parseVerdict(text: string): { pass: boolean; feedback: string } {
  // Try to extract a JSON object first.
  const match = text.match(/\{[\s\S]*\}/);
  if (match) {
    try {
      const obj = JSON.parse(match[0]) as { pass?: unknown; feedback?: unknown };
      if (typeof obj.pass === 'boolean') {
        return { pass: obj.pass, feedback: typeof obj.feedback === 'string' ? obj.feedback : '' };
      }
    } catch {
      /* fall through to regex */
    }
  }
  const m = text.match(/"?pass"?\s*[:=]\s*(true|false)/i);
  if (m) {
    const pass = m[1].toLowerCase() === 'true';
    return { pass, feedback: text.slice(0, 300) };
  }
  // Could not determine — treat as fail so it retries, then surfaces 검토필요.
  return { pass: false, feedback: '검증 응답을 해석하지 못했습니다: ' + text.slice(0, 200) };
}

function truncate(text: string, max: number): string {
  const s = text.replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

export class ComplaintPipeline implements ComplaintController {
  private abort = new AbortController();
  private readonly roleStoreIds = new Map<RoleId, number>();
  private state: ComplaintPipelineState = {
    type: 'complaintPipelineState',
    running: false,
    stage: 'idle',
    attempt: 0,
    maxRetries: 1,
    verdicts: [],
    roles: ROLE_DEFS.map((r) => ({
      id: r.id,
      label: r.label,
      model: r.defaultModel,
      status: 'idle',
    })),
  };

  constructor(
    private readonly store: AgentStateStore,
    private readonly getApiKey: () => string,
  ) {}

  getStateMessage(): Record<string, unknown> {
    return { ...this.state, verdicts: [...(this.state.verdicts ?? [])] };
  }

  dispose(): void {
    this.abort.abort();
    for (const id of this.roleStoreIds.values()) {
      this.store.delete(id);
    }
    this.roleStoreIds.clear();
  }

  start(opts: { retries?: number; complaint?: string; models?: ComplaintModelMap }): void {
    if (!this.getApiKey()) {
      console.warn('[Complaint] start ignored — no API key set');
      return;
    }
    // Cancel any in-flight run and start fresh.
    this.abort.abort();
    this.abort = new AbortController();

    const models: Record<RoleId, string> = {
      classify: opts.models?.classify || ROLE_DEFS[0].defaultModel,
      classifyVerify: opts.models?.classifyVerify || ROLE_DEFS[1].defaultModel,
      answer: opts.models?.answer || ROLE_DEFS[2].defaultModel,
      answerVerify: opts.models?.answerVerify || ROLE_DEFS[3].defaultModel,
    };

    this.ensureCharacters();

    this.state = {
      type: 'complaintPipelineState',
      running: true,
      stage: 'classify',
      attempt: 0,
      maxRetries: clampRetries(opts.retries),
      complaint: opts.complaint?.trim() || SAMPLE_COMPLAINT,
      verdicts: [],
      roles: ROLE_DEFS.map((r) => ({
        id: r.id,
        label: r.label,
        model: models[r.id],
        status: 'idle',
      })),
    };
    this.broadcast();

    void this.run(models);
  }

  // ── Orchestration ───────────────────────────────────────────

  private async run(models: Record<RoleId, string>): Promise<void> {
    const signal = this.abort.signal;
    const complaint = this.state.complaint!;
    const maxAttempts = (this.state.maxRetries ?? 1) + 1;

    try {
      // ── Stage ①/② — classify then verify, with retry ──
      let classification = '';
      let classifyOk = false;
      let feedback = '';
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        this.state.attempt = attempt;
        classification = await this.runStage(
          'classify',
          models.classify,
          [
            {
              role: 'system',
              content:
                '당신은 공공기관 민원 분류 담당자입니다. 다음 민원을 분석해 ' +
                'JSON 한 줄로만 출력하세요: {"대분류":"","소분류":"","처리유형":"","요지":""}. 설명 금지.',
            },
            {
              role: 'user',
              content: feedback
                ? `민원:\n${complaint}\n\n이전 분류에 대한 검증 피드백을 반영해 다시 분류하세요:\n${feedback}`
                : `민원:\n${complaint}`,
            },
          ],
          CLASSIFY_MAX_TOKENS,
        );
        this.state.classification = classification;
        if (signal.aborted) return;

        const verdictText = await this.runStage(
          'classifyVerify',
          models.classifyVerify,
          [
            {
              role: 'system',
              content:
                '당신은 민원 분류 검증자입니다. 분류가 타당한지(대/소분류·처리유형·요지) 점검하고 ' +
                '오직 JSON으로만 출력하세요: {"pass":true 또는 false,"feedback":"개선 또는 합격 사유"}.',
            },
            { role: 'user', content: `민원:\n${complaint}\n\n분류 결과:\n${classification}` },
          ],
          VERIFY_MAX_TOKENS,
        );
        if (signal.aborted) return;

        const verdict = parseVerdict(verdictText);
        this.pushVerdict({
          stage: 'classifyVerify',
          pass: verdict.pass,
          feedback: verdict.feedback,
          attempt,
        });
        this.setRoleStatus('classifyVerify', verdict.pass ? 'pass' : 'fail');
        this.broadcast();
        if (verdict.pass) {
          classifyOk = true;
          break;
        }
        feedback = verdict.feedback;
      }

      if (!classifyOk) {
        return this.finish('검토필요');
      }

      // ── Stage ③/④ — answer then verify, with retry ──
      let answerOk = false;
      let ansFeedback = '';
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        this.state.attempt = attempt;
        const answer = await this.runStage(
          'answer',
          models.answer,
          [
            {
              role: 'system',
              content:
                '당신은 공공기관 민원 답변 담당자입니다. 분류와 민원을 바탕으로 ' +
                '정중하고 명확한 한국어 답변을 개조식(번호·항목)으로 작성하세요.',
            },
            {
              role: 'user',
              content: ansFeedback
                ? `민원:\n${complaint}\n\n분류:\n${classification}\n\n이전 답변에 대한 검증 지적을 반영해 다시 작성하세요:\n${ansFeedback}`
                : `민원:\n${complaint}\n\n분류:\n${classification}`,
            },
          ],
          ANSWER_MAX_TOKENS,
        );
        this.state.answer = answer;
        if (signal.aborted) return;

        const verdictText = await this.runStage(
          'answerVerify',
          models.answerVerify,
          [
            {
              role: 'system',
              content:
                '당신은 민원 답변 검증자입니다. 환각(사실과 다른 약속)·완결성·정중한 톤을 점검하고 ' +
                '오직 JSON으로만 출력하세요: {"pass":true 또는 false,"feedback":"지적 또는 합격 사유"}.',
            },
            { role: 'user', content: `민원:\n${complaint}\n\n답변 초안:\n${answer}` },
          ],
          VERIFY_MAX_TOKENS,
        );
        if (signal.aborted) return;

        const verdict = parseVerdict(verdictText);
        this.pushVerdict({
          stage: 'answerVerify',
          pass: verdict.pass,
          feedback: verdict.feedback,
          attempt,
        });
        this.setRoleStatus('answerVerify', verdict.pass ? 'pass' : 'fail');
        this.broadcast();
        if (verdict.pass) {
          answerOk = true;
          break;
        }
        ansFeedback = verdict.feedback;
      }

      this.finish(answerOk ? '완료' : '검토필요');
    } catch (err) {
      if (this.abort.signal.aborted) return;
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[Complaint] error: ${message}`);
      this.finish('오류', message);
    }
  }

  /** Run one generation/verification stage: animate the role char + call its model. */
  private async runStage(
    roleId: RoleId,
    model: string,
    messages: ChatMessage[],
    maxTokens: number,
  ): Promise<string> {
    const id = this.roleStoreIds.get(roleId)!;
    const def = ROLE_DEFS.find((r) => r.id === roleId)!;
    this.state.stage = roleId;
    this.setRoleStatus(roleId, 'active');
    this.broadcast();

    this.store.broadcast({ type: 'agentStatus', id, status: 'active' });
    const toolId = `cx-${roleId}-${this.state.attempt}`;
    this.store.broadcast({
      type: 'agentToolStart',
      id,
      toolId,
      toolName: 'Write',
      status: `${def.label} (${truncate(model, 28)})`,
    });

    const result = await streamChat({
      apiKey: this.getApiKey(),
      model,
      messages,
      maxTokens,
      signal: this.abort.signal,
    });

    // Accumulate token usage on the role (drives the cost estimate in the UI).
    if (result.usage) {
      const role = this.state.roles?.find((r) => r.id === roleId);
      if (role) {
        role.inputTokens = (role.inputTokens ?? 0) + (result.usage.prompt_tokens ?? 0);
        role.outputTokens = (role.outputTokens ?? 0) + (result.usage.completion_tokens ?? 0);
      }
    }

    this.store.broadcast({ type: 'agentToolDone', id, toolId });
    this.store.broadcast({ type: 'agentToolsClear', id });
    this.store.broadcast({ type: 'agentStatus', id, status: 'waiting', awaitingInput: true });
    // Generation roles return to idle; verify roles get pass/fail set by the caller.
    if (roleId === 'classify' || roleId === 'answer') this.setRoleStatus(roleId, 'done');
    return result.content.trim();
  }

  // ── Helpers ─────────────────────────────────────────────────

  private ensureCharacters(): void {
    if (this.roleStoreIds.size === ROLE_DEFS.length) return;
    ROLE_DEFS.forEach((r) => {
      if (this.roleStoreIds.has(r.id)) return;
      const id = this.store.nextAgentId.current++;
      this.roleStoreIds.set(r.id, id);
      this.store.set(id, makeApiAgentState(id, r.label));
    });
  }

  private setRoleStatus(roleId: RoleId, status: string): void {
    const role = this.state.roles?.find((r) => r.id === roleId);
    if (role) role.status = status;
  }

  private pushVerdict(v: ComplaintVerdict): void {
    if (!this.state.verdicts) this.state.verdicts = [];
    this.state.verdicts.push(v);
  }

  private finish(finalState: string, errorNote?: string): void {
    this.state.stage = 'done';
    this.state.running = false;
    this.state.finalState = finalState;
    if (errorNote) this.state.answer = `(오류) ${errorNote}`;
    // Park all role characters in waiting/idle.
    for (const id of this.roleStoreIds.values()) {
      this.store.broadcast({ type: 'agentStatus', id, status: 'waiting', awaitingInput: true });
    }
    console.log(`[Complaint] finished: ${finalState}`);
    this.broadcast();
  }

  private broadcast(): void {
    this.store.broadcast(this.getStateMessage());
  }
}
