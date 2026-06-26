import type { ComplaintPipelineState } from '../../../core/src/messages.js';
import { getBanner, roleStatusClass, roleStatusLabel, STEP_NUM } from './complaintStatus.js';

interface ComplaintStatusPanelProps {
  state: ComplaintPipelineState;
  onOpen: () => void;
}

/**
 * Persistent pipeline-progress panel anchored to the right margin. Visible once a
 * run has started (or finished); hidden while idle so it doesn't clutter the office.
 */
export function ComplaintStatusPanel({ state, onOpen }: ComplaintStatusPanelProps) {
  // Hide until the pipeline has been started at least once.
  if (state.stage === 'idle' && !state.running) return null;

  const banner = getBanner(state);

  return (
    <div className="absolute top-10 right-10 z-20 pixel-panel p-8 w-256 flex flex-col gap-6">
      <button
        className="text-accent-bright text-lg text-left cursor-pointer bg-transparent border-none"
        onClick={onOpen}
        title="민원 처리 패널 열기"
      >
        민원 처리
      </button>

      <div className={`border-2 rounded-none px-6 py-4 text-xs ${banner.className}`}>
        {banner.text}
      </div>

      <div className="flex flex-col gap-2">
        {(state.roles ?? []).map((r) => (
          <div
            key={r.id}
            className={`border-2 rounded-none px-6 py-4 flex items-center justify-between text-2xs ${roleStatusClass(r.status)}`}
          >
            <span>
              {STEP_NUM[r.id]} {r.label}
            </span>
            <span>{roleStatusLabel(r.status)}</span>
          </div>
        ))}
      </div>

      {state.stage === 'done' && state.finalState === '완료' && state.answer && (
        <button
          className="text-2xs text-text-muted text-left cursor-pointer bg-transparent border-none underline"
          onClick={onOpen}
        >
          최종 답변 보기 →
        </button>
      )}
    </div>
  );
}
