import { useMemo, useState } from 'react';

import type { ComplaintPipelineState } from '../../../core/src/messages.js';
import { MODEL_PRESETS } from '../modelPresets.js';
import { transport } from '../transport/index.js';
import { Button } from './ui/Button.js';
import { Modal } from './ui/Modal.js';

interface ComplaintModalProps {
  isOpen: boolean;
  onClose: () => void;
  hasKey: boolean;
  state: ComplaintPipelineState;
}

type RoleId = 'classify' | 'classifyVerify' | 'answer' | 'answerVerify';

const STAGE_LABEL: Record<string, string> = {
  idle: '대기',
  classify: '① 분석·분류',
  classifyVerify: '② 분류 검증',
  answer: '③ 답변 생성',
  answerVerify: '④ 답변 검증',
  done: '완료',
};

const STEP_NUM: Record<string, string> = {
  classify: '①',
  classifyVerify: '②',
  answer: '③',
  answerVerify: '④',
};

function roleStatusLabel(status: string | undefined): string {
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

function roleStatusClass(status: string | undefined): string {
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

const inputClass =
  'bg-active-bg border-2 border-border rounded-none px-8 py-4 text-sm text-text w-full';

function modelOptions(current: string) {
  const opts = [...MODEL_PRESETS] as string[];
  if (current && !opts.includes(current)) opts.unshift(current);
  return opts;
}

export function ComplaintModal({ isOpen, onClose, hasKey, state }: ComplaintModalProps) {
  // Default model selections come from the server's role list (which carries defaults).
  const roleModels = useMemo(() => {
    const m: Record<RoleId, string> = {
      classify: '',
      classifyVerify: '',
      answer: '',
      answerVerify: '',
    };
    for (const r of state.roles ?? []) m[r.id as RoleId] = r.model;
    return m;
  }, [state.roles]);

  // Per-role overrides the user picked (empty = fall back to the server default).
  const [overrides, setOverrides] = useState<Partial<Record<RoleId, string>>>({});
  const [retries, setRetries] = useState<number>(state.maxRetries ?? 1);

  // Effective model = user override, else the server's default for that role.
  const effModel = (id: RoleId) => overrides[id] || roleModels[id] || '';

  const setRoleModel = (id: RoleId, value: string) =>
    setOverrides((prev) => ({ ...prev, [id]: value }));

  const startPipeline = () => {
    transport.send({
      type: 'startComplaintPipeline',
      retries,
      models: {
        classify: effModel('classify'),
        classifyVerify: effModel('classifyVerify'),
        answer: effModel('answer'),
        answerVerify: effModel('answerVerify'),
      },
    });
  };

  const done = state.stage === 'done';
  const isComplete = state.finalState === '완료';
  const bannerClass = done
    ? isComplete
      ? 'border-accent text-accent-bright'
      : state.finalState === '오류'
        ? 'border-border text-warning'
        : 'border-border text-text'
    : state.running
      ? 'border-accent text-accent-bright'
      : 'border-border text-text-muted';

  const bannerText = done
    ? isComplete
      ? '✅ 완료 — 최종 답변이 확정되었습니다'
      : state.finalState === '오류'
        ? '❌ 오류 — 처리 중 문제가 발생했습니다'
        : '⚠️ 검토필요 — 검증을 통과하지 못해 사람 확인이 필요합니다'
    : state.running
      ? `⏳ 처리 중 — ${STAGE_LABEL[state.stage] ?? state.stage} · 시도 ${state.attempt ?? 1}`
      : '대기 중 — 아래 “처리 시작”을 누르세요';

  return (
    <Modal isOpen={isOpen} onClose={onClose} title="민원 처리 파이프라인" className="min-w-160">
      {/* Big status banner */}
      <div className="px-10 py-4">
        <div className={`border-2 rounded-none px-8 py-6 text-base ${bannerClass}`}>
          {bannerText}
        </div>
      </div>

      {/* Step flow indicator */}
      <div className="px-10 pb-4 flex items-center gap-4">
        {(state.roles ?? []).map((r, i) => (
          <div key={r.id} className="flex items-center gap-4">
            <div
              className={`border-2 rounded-none px-6 py-4 text-2xs text-center ${roleStatusClass(r.status)}`}
            >
              <div>
                {STEP_NUM[r.id]} {r.label}
              </div>
              <div>{roleStatusLabel(r.status)}</div>
            </div>
            {i < (state.roles ?? []).length - 1 && <span className="text-text-muted">→</span>}
          </div>
        ))}
      </div>

      {/* Config: per-role model + retry + start */}
      <div className="px-10 py-4 border-t border-border">
        <div className="text-xs text-text-muted mb-4">단계별 모델 (생성↔검증 교차)</div>
        {(state.roles ?? []).map((r) => (
          <div key={r.id} className="flex items-center gap-8 py-2">
            <span className="text-sm text-text w-96 shrink-0">
              {STEP_NUM[r.id]} {r.label}
            </span>
            <select
              className={inputClass}
              value={effModel(r.id as RoleId) || r.model}
              disabled={state.running}
              onChange={(e) => setRoleModel(r.id as RoleId, e.target.value)}
            >
              {modelOptions(effModel(r.id as RoleId) || r.model).map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          </div>
        ))}
        <div className="flex items-center gap-8 mt-4">
          <span className="text-xs text-text-muted">재시도</span>
          <select
            className="bg-active-bg border-2 border-border rounded-none px-8 py-4 text-sm text-text"
            value={retries}
            disabled={state.running}
            onChange={(e) => setRetries(parseInt(e.target.value, 10))}
          >
            {[0, 1, 2, 3].map((n) => (
              <option key={n} value={n}>
                {n}회
              </option>
            ))}
          </select>
          <div className="flex-1" />
          <Button
            variant="accent"
            size="md"
            onClick={startPipeline}
            disabled={!hasKey || state.running}
            title={hasKey ? '민원 처리 시작' : 'AI Agents에서 API 키를 먼저 저장하세요'}
          >
            {state.running ? '처리 중…' : done ? '다시 처리' : '처리 시작'}
          </Button>
        </div>
      </div>

      {/* Results */}
      <div className="px-10 py-4 border-t border-border">
        {state.complaint && (
          <div className="mb-4">
            <div className="text-2xs text-text-muted">민원</div>
            <div className="text-2xs text-text whitespace-pre-wrap max-h-128 overflow-y-auto">
              {state.complaint}
            </div>
          </div>
        )}
        {state.classification && (
          <div className="mb-4">
            <div className="text-2xs text-text-muted">분류 결과</div>
            <div className="text-2xs text-text whitespace-pre-wrap">{state.classification}</div>
          </div>
        )}
        {state.answer && (
          <div className="mb-4">
            <div className="text-xs text-accent-bright mb-2">
              {done && isComplete ? '✅ 최종 답변' : '답변 초안'}
            </div>
            <div className="border-2 border-border rounded-none px-8 py-4 text-2xs text-text whitespace-pre-wrap max-h-192 overflow-y-auto">
              {state.answer}
            </div>
          </div>
        )}
        {(state.verdicts ?? []).length > 0 && (
          <div>
            <div className="text-2xs text-text-muted">검증 이력</div>
            {(state.verdicts ?? []).map((v, i) => (
              <div key={i} className="text-2xs text-text">
                <span className={v.pass ? 'text-accent-bright' : 'text-warning'}>
                  {v.pass ? '✓ 통과' : '✗ 불합격'}
                </span>{' '}
                — {v.stage === 'classifyVerify' ? '분류' : '답변'} 검증 (시도 {v.attempt}):{' '}
                {v.feedback}
              </div>
            ))}
          </div>
        )}
      </div>
    </Modal>
  );
}
