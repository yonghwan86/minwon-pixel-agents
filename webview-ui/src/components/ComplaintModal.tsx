import { useMemo, useState } from 'react';

import type { ComplaintPipelineState } from '../../../core/src/messages.js';
import { MODEL_PRESETS } from '../modelPresets.js';
import { estimateCostUsd, formatCostUsd } from '../pricing.js';
import { transport } from '../transport/index.js';
import {
  complaintTotalCost,
  getBanner,
  roleStatusClass,
  roleStatusLabel,
  STEP_NUM,
} from './complaintStatus.js';
import { Button } from './ui/Button.js';
import { Modal } from './ui/Modal.js';

interface ComplaintModalProps {
  isOpen: boolean;
  onClose: () => void;
  hasKey: boolean;
  state: ComplaintPipelineState;
}

type RoleId = 'classify' | 'classifyVerify' | 'answer' | 'answerVerify';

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
  const banner = getBanner(state);

  return (
    <Modal isOpen={isOpen} onClose={onClose} title="민원 처리 파이프라인" className="min-w-160">
      {/* Big status banner */}
      <div className="px-10 py-4">
        <div className={`border-2 rounded-none px-8 py-6 text-base ${banner.className}`}>
          {banner.text}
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

      {/* Cost estimate */}
      {(() => {
        const total = complaintTotalCost(state);
        const tok = (state.roles ?? []).reduce(
          (s, r) => s + (r.inputTokens ?? 0) + (r.outputTokens ?? 0),
          0,
        );
        if (tok === 0) return null;
        return (
          <div className="px-10 pb-4 text-xs text-text-muted">
            누적 토큰 {tok.toLocaleString()} · 예상 비용{' '}
            <span className="text-accent-bright">{formatCostUsd(total)}</span>
          </div>
        );
      })()}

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
            <span className="text-2xs text-text-muted w-160 shrink-0 text-right">
              {(r.outputTokens ?? 0) > 0
                ? `${(r.inputTokens ?? 0) + (r.outputTokens ?? 0)} tok · ${formatCostUsd(estimateCostUsd(r.model, r.inputTokens ?? 0, r.outputTokens ?? 0))}`
                : ''}
            </span>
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
