import { useState } from 'react';

import type { OpenRouterAgentInfo } from '../../../core/src/messages.js';
import { MODEL_PRESETS } from '../modelPresets.js';
import { estimateCostUsd, formatCostUsd } from '../pricing.js';
import { transport } from '../transport/index.js';
import { Button } from './ui/Button.js';
import { Modal } from './ui/Modal.js';

interface OpenRouterModalProps {
  isOpen: boolean;
  onClose: () => void;
  hasKey: boolean;
  agents: OpenRouterAgentInfo[];
}

const CUSTOM = '__custom__';

const inputClass =
  'bg-active-bg border-2 border-border rounded-none px-8 py-4 text-sm text-text w-full';

export function OpenRouterModal({ isOpen, onClose, hasKey, agents }: OpenRouterModalProps) {
  const [keyInput, setKeyInput] = useState('');
  const [name, setName] = useState('');
  const [modelSel, setModelSel] = useState<string>(MODEL_PRESETS[0]);
  const [customModel, setCustomModel] = useState('');

  const saveKey = () => {
    transport.send({ type: 'setOpenRouterKey', key: keyInput.trim() });
    setKeyInput('');
  };

  const addAgent = () => {
    const model = (modelSel === CUSTOM ? customModel : modelSel).trim();
    const trimmedName = name.trim() || model.split('/').pop() || 'Agent';
    if (!model) return;
    transport.send({ type: 'addOpenRouterAgent', name: trimmedName, model });
    setName('');
  };

  return (
    <Modal isOpen={isOpen} onClose={onClose} title="OpenRouter Agents" className="min-w-128">
      {/* API key */}
      <div className="px-10 py-4">
        <div className="text-xs text-text-muted mb-4">
          API Key {hasKey ? <span className="text-accent-bright">(saved)</span> : '(not set)'}
        </div>
        <div className="flex gap-4">
          <input
            type="password"
            className={inputClass}
            placeholder={hasKey ? '•••••••• (enter to replace)' : 'sk-or-...'}
            value={keyInput}
            onChange={(e) => setKeyInput(e.target.value)}
          />
          <Button variant="accent" size="md" onClick={saveKey} disabled={!keyInput.trim()}>
            Save
          </Button>
        </div>
      </div>

      {/* Add agent */}
      <div className="px-10 py-4 border-t border-border">
        <div className="text-xs text-text-muted mb-4">Add Agent</div>
        <div className="flex flex-col gap-4">
          <input
            className={inputClass}
            placeholder="Name (optional)"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <select
            className={inputClass}
            value={modelSel}
            onChange={(e) => setModelSel(e.target.value)}
          >
            {MODEL_PRESETS.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
            <option value={CUSTOM}>Custom…</option>
          </select>
          {modelSel === CUSTOM && (
            <input
              className={inputClass}
              placeholder="custom/model-id"
              value={customModel}
              onChange={(e) => setCustomModel(e.target.value)}
            />
          )}
          <Button variant="accent" size="md" onClick={addAgent}>
            + Add Agent
          </Button>
        </div>
      </div>

      {/* Agent list */}
      <div className="px-10 py-4 border-t border-border max-h-256 overflow-y-auto">
        {agents.length === 0 ? (
          <div className="text-xs text-text-muted py-4">No agents yet. Add one above.</div>
        ) : (
          agents.map((a) => (
            <div key={a.key} className="flex items-center justify-between gap-8 py-4">
              <div className="overflow-hidden">
                <div className="text-sm text-text truncate">
                  {a.name}{' '}
                  {a.status === 'error' ? (
                    <span className="text-2xs text-warning">⚠ 오류</span>
                  ) : (
                    a.running && <span className="text-2xs text-accent-bright">● {a.status}</span>
                  )}
                </div>
                <div className="text-2xs text-text-muted truncate" title={a.model}>
                  {a.model}
                  {(a.outputTokens ?? 0) > 0 &&
                    ` · ${a.inputTokens}/${a.outputTokens} tok · ${formatCostUsd(
                      estimateCostUsd(a.model, a.inputTokens ?? 0, a.outputTokens ?? 0),
                    )}`}
                </div>
              </div>
              <div className="flex items-center gap-4 shrink-0">
                {a.running ? (
                  <Button
                    variant="default"
                    size="sm"
                    onClick={() => transport.send({ type: 'stopOpenRouterAgent', key: a.key })}
                  >
                    Stop
                  </Button>
                ) : (
                  <Button
                    variant="accent"
                    size="sm"
                    onClick={() => transport.send({ type: 'startOpenRouterAgent', key: a.key })}
                    disabled={!hasKey}
                    title={hasKey ? 'Start agent' : 'Set an API key first'}
                  >
                    Start
                  </Button>
                )}
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => transport.send({ type: 'removeOpenRouterAgent', key: a.key })}
                  title="Remove"
                >
                  x
                </Button>
              </div>
            </div>
          ))
        )}
      </div>
    </Modal>
  );
}
