/**
 * Minimal OpenRouter chat client (streaming).
 *
 * Uses the global `fetch` + Web Streams (Node 18+). No SDK dependency. Parses the
 * Server-Sent-Events stream returned by `chat/completions` with `stream: true`.
 */

import {
  MAX_OUTPUT_TOKENS,
  OPENROUTER_BASE_URL,
  OPENROUTER_REFERER,
  OPENROUTER_TITLE,
} from './constants.js';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface StreamChatOptions {
  apiKey: string;
  model: string;
  messages: ChatMessage[];
  /** Output token cap. Defaults to MAX_OUTPUT_TOKENS. */
  maxTokens?: number;
  /** Abort signal to cancel an in-flight request (engine shutdown). */
  signal?: AbortSignal;
}

export interface TokenUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

export interface StreamChatResult {
  content: string;
  usage?: TokenUsage;
}

/**
 * Stream a chat completion from OpenRouter. Calls `onToken` for each content
 * delta and resolves with the full text + token usage when the stream ends.
 *
 * Throws on non-2xx responses (with a truncated body for diagnostics) or network
 * errors. Callers should catch and surface a friendly error to the office.
 */
export async function streamChat(
  opts: StreamChatOptions,
  onToken?: (delta: string) => void,
): Promise<StreamChatResult> {
  // Base URL is overridable via env for proxies / local mocks (tests). Defaults to OpenRouter.
  const baseUrl = process.env.OPENROUTER_BASE_URL ?? OPENROUTER_BASE_URL;
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${opts.apiKey}`,
      'Content-Type': 'application/json',
      'HTTP-Referer': OPENROUTER_REFERER,
      'X-Title': OPENROUTER_TITLE,
    },
    body: JSON.stringify({
      model: opts.model,
      messages: opts.messages,
      stream: true,
      max_tokens: opts.maxTokens ?? MAX_OUTPUT_TOKENS,
    }),
    signal: opts.signal,
  });

  if (!res.ok) {
    let detail = '';
    try {
      detail = (await res.text()).slice(0, 300);
    } catch {
      /* ignore */
    }
    throw new Error(`OpenRouter ${res.status} ${res.statusText}: ${detail}`);
  }
  if (!res.body) {
    throw new Error('OpenRouter returned no response body');
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  let usage: TokenUsage | undefined;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    // SSE frames are newline-delimited; keep the last (possibly partial) line.
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';

    for (const line of lines) {
      const trimmed = line.trim();
      // OpenRouter sends ": OPENROUTER PROCESSING" keep-alive comments — skip them.
      if (!trimmed || !trimmed.startsWith('data:')) continue;
      const data = trimmed.slice('data:'.length).trim();
      if (data === '[DONE]') continue;
      try {
        const json = JSON.parse(data) as {
          choices?: Array<{ delta?: { content?: string } }>;
          usage?: TokenUsage;
        };
        const delta = json.choices?.[0]?.delta?.content;
        if (typeof delta === 'string' && delta.length > 0) {
          content += delta;
          onToken?.(delta);
        }
        if (json.usage) usage = json.usage;
      } catch {
        // Partial/non-JSON frame — ignore; the next chunk completes it.
      }
    }
  }

  return { content, usage };
}
