/**
 * OpenRouter agent engine (M1).
 *
 * Runs LLM-driven "agents" entirely inside the server process and translates their
 * activity into the same broadcast messages the Claude hook path produces, so the
 * existing pixel office renders them with zero UI changes.
 *
 * M1 scope: create agent characters on first viewer, run a small bounded loop of
 * turns (read → generate → wait) against OpenRouter, drive typing/reading
 * animations, and report token usage. No real tool execution (visualization only).
 *
 * Integration boundary: this engine only touches the AgentStateStore — it creates
 * AgentState entries (which fire `agentAdded` → `agentCreated` broadcast) and emits
 * the same `agentToolStart` / `agentToolDone` / `agentStatus` / `agentToolsClear`
 * messages the HookEventHandler emits. It never imports Claude code.
 */

import type { AgentStateStore } from '../../agentStateStore.js';
import type { AgentState } from '../../types.js';
import {
  DEFAULT_MAX_TURNS,
  MAX_OUTPUT_TOKENS,
  OPENROUTER_PROVIDER_ID,
  READ_PHASE_MS,
  TURN_DELAY_MS,
} from './constants.js';
import type { ChatMessage } from './openRouterClient.js';
import { streamChat } from './openRouterClient.js';

export interface OpenRouterAgentConfig {
  /** Display name shown under the character. */
  name: string;
  /** OpenRouter model id (e.g. 'google/gemini-2.5-flash'). */
  model: string;
  /** Persona / system prompt. */
  systemPrompt: string;
  /** The task the agent works on. */
  task: string;
}

export interface OpenRouterEngineOptions {
  apiKey: string;
  agents: OpenRouterAgentConfig[];
  /** Max turns per agent before it idles. Default DEFAULT_MAX_TURNS. */
  maxTurns?: number;
  /** Delay between turns (ms). Default TURN_DELAY_MS. */
  turnDelayMs?: number;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      resolve();
    });
  });
}

/** Build a minimal AgentState for a hooks-only (no transcript) OpenRouter agent. */
function makeAgentState(id: number, name: string): AgentState {
  return {
    id,
    sessionId: `openrouter-${id}`,
    isExternal: false,
    projectDir: '',
    jsonlFile: '',
    fileOffset: 0,
    lineBuffer: '',
    activeToolIds: new Set(),
    activeToolStatuses: new Map(),
    activeToolNames: new Map(),
    activeSubagentToolIds: new Map(),
    activeSubagentToolNames: new Map(),
    backgroundAgentToolIds: new Set(),
    isWaiting: false,
    permissionSent: false,
    hadToolsInTurn: false,
    lastDataAt: 0,
    linesProcessed: 0,
    seenUnknownRecordTypes: new Set(),
    hookDelivered: true, // suppress any heuristic timers; engine drives everything
    hooksOnly: true,
    providerId: OPENROUTER_PROVIDER_ID,
    folderName: name,
    inputTokens: 0,
    outputTokens: 0,
  };
}

export class OpenRouterEngine {
  private started = false;
  private readonly abort = new AbortController();
  private readonly agentIds: number[] = [];

  constructor(
    private readonly store: AgentStateStore,
    private readonly options: OpenRouterEngineOptions,
  ) {}

  /**
   * Called when a viewer connects (webviewReady). Idempotent: starts each agent
   * exactly once. Creating the agent here (after layoutLoaded has been sent on this
   * connection) guarantees the live `agentCreated` broadcast renders correctly.
   */
  onViewerReady(): void {
    if (this.started) return;
    this.started = true;
    for (const config of this.options.agents) {
      void this.runAgent(config);
    }
  }

  /** Stop all loops and remove agent characters. */
  dispose(): void {
    this.abort.abort();
    for (const id of this.agentIds) {
      this.store.delete(id);
    }
    this.agentIds.length = 0;
  }

  // ── Per-agent loop ──────────────────────────────────────────

  private async runAgent(config: OpenRouterAgentConfig): Promise<void> {
    const id = this.store.nextAgentId.current++;
    this.agentIds.push(id);

    // Spawns the character (agentAdded → agentCreated broadcast).
    const agent = makeAgentState(id, config.name);
    this.store.set(id, agent);
    console.log(`[OpenRouter] Agent ${id} "${config.name}" started (model: ${config.model})`);

    const maxTurns = this.options.maxTurns ?? DEFAULT_MAX_TURNS;
    const turnDelay = this.options.turnDelayMs ?? TURN_DELAY_MS;

    // Conversation grows across turns so the agent appears to keep working.
    const messages: ChatMessage[] = [
      { role: 'system', content: config.systemPrompt },
      { role: 'user', content: config.task },
    ];

    for (let turn = 0; turn < maxTurns; turn++) {
      if (this.abort.signal.aborted) return;
      try {
        await this.runTurn(id, config, messages, turn);
      } catch (err) {
        this.reportError(id, err);
        break;
      }
      if (turn < maxTurns - 1) {
        await sleep(turnDelay, this.abort.signal);
      }
    }
    console.log(`[OpenRouter] Agent ${id} "${config.name}" finished ${maxTurns} turn(s), idling.`);
  }

  private async runTurn(
    id: number,
    config: OpenRouterAgentConfig,
    messages: ChatMessage[],
    turn: number,
  ): Promise<void> {
    // ── Active ──
    this.store.broadcast({ type: 'agentStatus', id, status: 'active' });

    // ── Phase 1: "reading the task" (reading animation) ──
    const readId = `or-read-${id}-${turn}`;
    this.store.broadcast({
      type: 'agentToolStart',
      id,
      toolId: readId,
      toolName: 'Read',
      status: `Reading task: ${truncate(config.task, 40)}`,
    });
    await sleep(READ_PHASE_MS, this.abort.signal);
    this.store.broadcast({ type: 'agentToolDone', id, toolId: readId });
    if (this.abort.signal.aborted) return;

    // ── Phase 2: generation (typing animation while streaming) ──
    const genId = `or-gen-${id}-${turn}`;
    this.store.broadcast({
      type: 'agentToolStart',
      id,
      toolId: genId,
      toolName: 'Write',
      status: `${config.name} is responding…`,
    });

    const result = await streamChat(
      {
        apiKey: this.options.apiKey,
        model: config.model,
        messages,
        maxTokens: MAX_OUTPUT_TOKENS,
        signal: this.abort.signal,
      },
      // Token deltas could drive a live label later; for M1 we just stream to completion.
    );

    this.store.broadcast({ type: 'agentToolDone', id, toolId: genId });
    this.store.broadcast({ type: 'agentToolsClear', id });

    const reply = result.content.trim();
    console.log(`[OpenRouter] Agent ${id} turn ${turn} reply: ${truncate(reply, 120)}`);

    // Feed the reply back into the conversation and queue a follow-up for the next turn.
    if (reply) {
      messages.push({ role: 'assistant', content: reply });
      messages.push({
        role: 'user',
        content: 'Continue. What is the next concrete step? Keep it to a few sentences.',
      });
    }

    // ── Token usage (rendered by the office if shown) ──
    if (result.usage) {
      const a = this.store.get(id);
      if (a) {
        a.inputTokens += result.usage.prompt_tokens ?? 0;
        a.outputTokens += result.usage.completion_tokens ?? 0;
        this.store.broadcast({
          type: 'agentTokenUsage',
          id,
          inputTokens: a.inputTokens,
          outputTokens: a.outputTokens,
        });
      }
    }

    // ── Waiting (green check + chime) ──
    this.store.broadcast({ type: 'agentStatus', id, status: 'waiting', awaitingInput: true });
  }

  private reportError(id: number, err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[OpenRouter] Agent ${id} error: ${message}`);
    this.store.broadcast({ type: 'agentToolsClear', id });
    this.store.broadcast({
      type: 'agentToolStart',
      id,
      toolId: `or-error-${id}`,
      toolName: 'Read',
      status: `Error: ${truncate(message, 60)}`,
    });
    this.store.broadcast({ type: 'agentStatus', id, status: 'waiting', awaitingInput: true });
  }
}

function truncate(text: string, max: number): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}
