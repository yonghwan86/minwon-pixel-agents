/**
 * OpenRouter model pricing (USD per 1M tokens), from the user-supplied table.
 * Used to estimate spend from tracked token usage. Models not listed return null
 * (cost unknown — shown as "—").
 */

interface Price {
  in: number; // USD per 1M input tokens
  out: number; // USD per 1M output tokens
}

const MODEL_PRICING: Record<string, Price> = {
  'nvidia/nemotron-3-super-120b-a12b': { in: 0.1, out: 0.5 },
  'google/gemma-4-31b-it': { in: 0.12, out: 0.36 },
  'microsoft/phi-4': { in: 0.068, out: 0.138 },
  'meta-llama/llama-4-maverick': { in: 0.15, out: 0.6 },
  'mistralai/mistral-small-3.2-24b-instruct': { in: 0.075, out: 0.2 },
  'qwen/qwen3.5-plus-02-15': { in: 0.26, out: 1.56 },
  'google/gemini-2.5-flash': { in: 0.3, out: 2.5 },
};

/** Estimate USD cost for a model + token counts. Returns null if the model is unpriced. */
export function estimateCostUsd(
  model: string,
  inputTokens: number,
  outputTokens: number,
): number | null {
  const p = MODEL_PRICING[model];
  if (!p) return null;
  return (inputTokens / 1_000_000) * p.in + (outputTokens / 1_000_000) * p.out;
}

/** Format a USD cost compactly: "—" (unknown), "<$0.0001", or "$0.0123". */
export function formatCostUsd(usd: number | null): string {
  if (usd === null) return '—';
  if (usd === 0) return '$0';
  if (usd < 0.0001) return '<$0.0001';
  return `$${usd.toFixed(4)}`;
}
