/**
 * OpenRouter provider constants.
 *
 * Model presets mirror the user-supplied list. OpenRouter model IDs change over
 * time, so these are defaults only — any valid OpenRouter ID can be supplied via
 * the OPENROUTER_MODEL env var (M1) or the web UI (M3).
 */

/** OpenRouter REST base. Chat completions live at `${BASE}/chat/completions`. */
export const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';

/** Sent in OpenRouter request headers for attribution (optional but recommended). */
export const OPENROUTER_REFERER = 'https://github.com/pixel-agents-hq/pixel-agents';
export const OPENROUTER_TITLE = 'Pixel Agents';

/** Preset model catalog (company → OpenRouter model id). Defaults for the UI dropdown. */
export const MODEL_PRESETS: ReadonlyArray<{ company: string; id: string }> = [
  { company: 'NVIDIA', id: 'nvidia/nemotron-3-super-120b-a12b' },
  { company: 'Google', id: 'google/gemma-4-31b-it' },
  { company: 'Microsoft', id: 'microsoft/phi-4' },
  { company: 'Meta', id: 'meta-llama/llama-4-maverick' },
  { company: 'Mistral', id: 'mistralai/mistral-small-3.2-24b-instruct' },
  { company: 'Qwen', id: 'qwen/qwen3.5-plus-02-15' },
  { company: 'Google', id: 'google/gemini-2.5-flash' },
];

/** Default model when none is specified. Chosen as the most likely to exist on OpenRouter. */
export const DEFAULT_MODEL = 'google/gemini-2.5-flash';

/** Provider id used on AgentState.providerId and in logs. */
export const OPENROUTER_PROVIDER_ID = 'openrouter';

// ── Demo loop timing / limits (M1) ──────────────────────────────

/** How long the "reading the task" animation plays before generation starts (ms). */
export const READ_PHASE_MS = 1200;
/** Delay between turns so the office looks alive without burning tokens (ms). */
export const TURN_DELAY_MS = 15000;
/** Safety cap on turns per agent for the first run (env OPENROUTER_MAX_TURNS overrides). */
export const DEFAULT_MAX_TURNS = 3;
/** Cap output tokens per turn to keep cost low during the demo. */
export const MAX_OUTPUT_TOKENS = 200;

// ── Multi-agent (M2) ───────────────────────────────────────────

/** Max simultaneous in-flight model calls across all agents (env OPENROUTER_MAX_CONCURRENT overrides). */
export const DEFAULT_MAX_CONCURRENT = 4;
/** Delay between spawning each agent character so seats assign cleanly and spawn
 *  effects stagger instead of colliding (ms). */
export const SPAWN_STAGGER_MS = 700;
