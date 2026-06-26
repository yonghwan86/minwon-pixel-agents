/**
 * OpenRouter agent engine (M1–M3).
 *
 * Runs LLM-driven "agents" entirely inside the server process and translates their
 * activity into the same broadcast messages the Claude hook path produces, so the
 * existing pixel office renders them with zero UI changes.
 *
 * M1: single env-configured agent, read → generate → wait loop, no tool execution.
 * M2: multiple agents, per-model mapping, concurrency cap, staggered spawn.
 * M3: dynamic control (add/remove/start/stop + API key) driven by the web UI, plus
 *     `openRouterState` broadcasts and persistence hooks.
 *
 * Integration boundary: this engine only touches the AgentStateStore — it creates
 * AgentState entries (which fire `agentAdded` → `agentCreated` broadcast) and emits
 * the same `agentToolStart` / `agentToolDone` / `agentStatus` / `agentToolsClear`
 * messages the HookEventHandler emits. It never imports Claude code.
 */

import { randomUUID } from 'node:crypto';

import type { OpenRouterAgentInfo } from '../../../../core/src/messages.js';
import type { AgentStateStore } from '../../agentStateStore.js';
import type { AgentState } from '../../types.js';
import {
  DEFAULT_MAX_CONCURRENT,
  DEFAULT_MAX_TURNS,
  MAX_OUTPUT_TOKENS,
  OPENROUTER_PROVIDER_ID,
  READ_PHASE_MS,
  SPAWN_STAGGER_MS,
  TURN_DELAY_MS,
} from './constants.js';
import type { ChatMessage } from './openRouterClient.js';
import { streamChat } from './openRouterClient.js';
import type { OpenRouterPersistedConfig, StoredAgentConfig } from './openRouterPersistence.js';

/** Input for adding/seeding an agent (key optional — generated when absent). */
export interface OpenRouterAgentConfig {
  key?: string;
  name: string;
  model: string;
  systemPrompt?: string;
  task?: string;
  /** Start automatically on first viewer (env-provided agents). UI agents are false. */
  autoStart?: boolean;
  /** Env-provided agents are ephemeral: shown + runnable, but never written to disk. */
  ephemeral?: boolean;
}

export interface OpenRouterEngineOptions {
  apiKey?: string;
  /** Max turns per agent before it idles. Default DEFAULT_MAX_TURNS. */
  maxTurns?: number;
  /** Delay between turns (ms). Default TURN_DELAY_MS. */
  turnDelayMs?: number;
  /** Max simultaneous in-flight model calls across all agents. Default DEFAULT_MAX_CONCURRENT. */
  maxConcurrent?: number;
  /** Default task used when an agent config omits one. */
  defaultTask?: string;
  /** Called after a config mutation (key/add/remove) so the host can persist. */
  onConfigChange?: () => void;
}

/** Control surface used by the client-message handler (keeps it decoupled from the class). */
export interface OpenRouterController {
  setApiKey(key: string): void;
  addAgent(cfg: { name: string; model: string; systemPrompt?: string; task?: string }): string;
  removeAgent(key: string): void;
  startAgent(key: string): void;
  stopAgent(key: string): void;
  getStateMessage(): Record<string, unknown>;
  getPersistConfig(): OpenRouterPersistedConfig;
}

const DEFAULT_TASK = 'Briefly outline how you would build a simple TODO web app.';

interface AgentEntry {
  key: string;
  name: string;
  model: string;
  systemPrompt: string;
  task: string;
  autoStart: boolean;
  ephemeral: boolean;
  running: boolean;
  storeId?: number;
  status: string; // 'idle' | 'active' | 'waiting' | 'error' | 'stopped'
  inputTokens: number;
  outputTokens: number;
  abort?: AbortController;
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

/**
 * Minimal async semaphore. Caps how many model calls run at once so N agents
 * don't all hammer OpenRouter (and trip rate limits) simultaneously.
 */
class Semaphore {
  private active = 0;
  private waiters: Array<() => void> = [];
  constructor(private readonly max: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }

  private async acquire(): Promise<void> {
    if (this.active < this.max) {
      this.active++;
      return;
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve));
    this.active++;
  }

  private release(): void {
    this.active--;
    const next = this.waiters.shift();
    if (next) next();
  }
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

function truncate(text: string, max: number): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

export class OpenRouterEngine implements OpenRouterController {
  private apiKey: string;
  private autoStarted = false;
  private readonly entries = new Map<string, AgentEntry>();
  private readonly semaphore: Semaphore;

  constructor(
    private readonly store: AgentStateStore,
    private readonly options: OpenRouterEngineOptions = {},
  ) {
    this.apiKey = options.apiKey ?? '';
    this.semaphore = new Semaphore(options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT);
  }

  // ── Seeding (boot) ──────────────────────────────────────────

  /** Seed agent configs from persistence/env. Does not start anything. */
  seed(configs: OpenRouterAgentConfig[]): void {
    for (const cfg of configs) {
      const key = cfg.key ?? randomUUID();
      this.entries.set(key, this.makeEntry(key, cfg));
    }
  }

  /** Replace the stored API key (boot seeding; does not trigger persist callback). */
  seedApiKey(key: string | undefined): void {
    if (key) this.apiKey = key;
  }

  // ── Viewer lifecycle ────────────────────────────────────────

  /**
   * Called when a viewer connects. On the first viewer, auto-start agents flagged
   * autoStart (env-provided). State is sent to the connecting client separately by
   * handleWebviewReady; this only handles one-time autostart.
   */
  onViewerReady(): void {
    if (this.autoStarted) return;
    this.autoStarted = true;
    let i = 0;
    for (const entry of this.entries.values()) {
      if (entry.autoStart && !entry.running) {
        this.spawn(entry, i * SPAWN_STAGGER_MS);
        i++;
      }
    }
  }

  // ── Controller API (UI-driven) ──────────────────────────────

  setApiKey(key: string): void {
    this.apiKey = key.trim();
    this.options.onConfigChange?.();
    this.broadcastState();
  }

  addAgent(cfg: { name: string; model: string; systemPrompt?: string; task?: string }): string {
    const key = randomUUID();
    this.entries.set(key, this.makeEntry(key, { ...cfg, autoStart: false }));
    this.options.onConfigChange?.();
    this.broadcastState();
    return key;
  }

  removeAgent(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.despawn(entry);
    this.entries.delete(key);
    this.options.onConfigChange?.();
    this.broadcastState();
  }

  startAgent(key: string): void {
    const entry = this.entries.get(key);
    if (!entry || entry.running) return;
    if (!this.apiKey) {
      entry.status = 'error';
      console.warn(`[OpenRouter] startAgent("${entry.name}") ignored — no API key set`);
      this.broadcastState();
      return;
    }
    this.spawn(entry, 0);
  }

  stopAgent(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.despawn(entry);
    this.broadcastState();
  }

  getStateMessage(): Record<string, unknown> {
    const agents: OpenRouterAgentInfo[] = [...this.entries.values()].map((e) => ({
      key: e.key,
      name: e.name,
      model: e.model,
      running: e.running,
      status: e.status,
      inputTokens: e.inputTokens,
      outputTokens: e.outputTokens,
    }));
    return { type: 'openRouterState', hasKey: this.apiKey.length > 0, agents };
  }

  getPersistConfig(): OpenRouterPersistedConfig {
    const agents: StoredAgentConfig[] = [...this.entries.values()]
      .filter((e) => !e.ephemeral)
      .map((e) => ({
        key: e.key,
        name: e.name,
        model: e.model,
        systemPrompt: e.systemPrompt,
        task: e.task,
      }));
    return { apiKey: this.apiKey || undefined, agents };
  }

  /** Stop all loops and remove agent characters. */
  dispose(): void {
    for (const entry of this.entries.values()) {
      this.despawn(entry);
    }
  }

  // ── Internals ───────────────────────────────────────────────

  private makeEntry(key: string, cfg: OpenRouterAgentConfig): AgentEntry {
    const name = cfg.name;
    const model = cfg.model;
    return {
      key,
      name,
      model,
      systemPrompt:
        cfg.systemPrompt ??
        `You are ${name}, a focused software engineer working in a small pixel-art office ` +
          `(running on the ${model} model). Answer concisely in a few sentences.`,
      task: cfg.task ?? this.options.defaultTask ?? DEFAULT_TASK,
      autoStart: cfg.autoStart ?? false,
      ephemeral: cfg.ephemeral ?? false,
      running: false,
      status: 'idle',
      inputTokens: 0,
      outputTokens: 0,
    };
  }

  private broadcastState(): void {
    this.store.broadcast(this.getStateMessage());
  }

  /** Spawn the character and kick off the agent loop. */
  private spawn(entry: AgentEntry, spawnDelayMs: number): void {
    entry.running = true;
    entry.status = 'idle';
    entry.abort = new AbortController();
    void this.runAgent(entry, spawnDelayMs);
    this.broadcastState();
  }

  /** Abort the loop and remove the character. */
  private despawn(entry: AgentEntry): void {
    entry.abort?.abort();
    entry.abort = undefined;
    if (entry.storeId !== undefined) {
      this.store.delete(entry.storeId); // fires agentRemoved -> agentClosed broadcast
      entry.storeId = undefined;
    }
    entry.running = false;
    entry.status = 'stopped';
  }

  private async runAgent(entry: AgentEntry, spawnDelayMs: number): Promise<void> {
    const signal = entry.abort!.signal;
    if (spawnDelayMs > 0) {
      await sleep(spawnDelayMs, signal);
      if (signal.aborted) return;
    }

    const id = this.store.nextAgentId.current++;
    entry.storeId = id;
    entry.inputTokens = 0;
    entry.outputTokens = 0;

    // Spawns the character (agentAdded → agentCreated broadcast).
    this.store.set(id, makeAgentState(id, entry.name));
    console.log(`[OpenRouter] Agent ${id} "${entry.name}" started (model: ${entry.model})`);

    const maxTurns = this.options.maxTurns ?? DEFAULT_MAX_TURNS;
    const turnDelay = this.options.turnDelayMs ?? TURN_DELAY_MS;

    const messages: ChatMessage[] = [
      { role: 'system', content: entry.systemPrompt },
      { role: 'user', content: entry.task },
    ];

    for (let turn = 0; turn < maxTurns; turn++) {
      if (signal.aborted) return;
      try {
        await this.runTurn(entry, id, messages, turn, signal);
      } catch (err) {
        this.reportError(entry, id, err);
        break;
      }
      if (turn < maxTurns - 1) {
        await sleep(turnDelay, signal);
      }
    }
    console.log(`[OpenRouter] Agent ${id} "${entry.name}" finished ${maxTurns} turn(s), idling.`);
  }

  private async runTurn(
    entry: AgentEntry,
    id: number,
    messages: ChatMessage[],
    turn: number,
    signal: AbortSignal,
  ): Promise<void> {
    // ── Active ──
    entry.status = 'active';
    this.store.broadcast({ type: 'agentStatus', id, status: 'active' });
    this.broadcastState();

    // ── Phase 1: "reading the task" (reading animation) ──
    const readId = `or-read-${id}-${turn}`;
    this.store.broadcast({
      type: 'agentToolStart',
      id,
      toolId: readId,
      toolName: 'Read',
      status: `Reading task: ${truncate(entry.task, 40)}`,
    });
    await sleep(READ_PHASE_MS, signal);
    this.store.broadcast({ type: 'agentToolDone', id, toolId: readId });
    if (signal.aborted) return;

    // ── Phase 2: generation (typing animation while streaming) ──
    const genId = `or-gen-${id}-${turn}`;
    this.store.broadcast({
      type: 'agentToolStart',
      id,
      toolId: genId,
      toolName: 'Write',
      status: `${entry.name} is responding…`,
    });

    // Gate the model call through the shared semaphore so N agents don't all
    // hit OpenRouter at once. The character keeps its typing animation while it
    // waits for a slot, so a queued agent still looks busy.
    const result = await this.semaphore.run(() =>
      streamChat({
        apiKey: this.apiKey,
        model: entry.model,
        messages,
        maxTokens: MAX_OUTPUT_TOKENS,
        signal,
      }),
    );
    if (signal.aborted) return;

    this.store.broadcast({ type: 'agentToolDone', id, toolId: genId });
    this.store.broadcast({ type: 'agentToolsClear', id });

    const reply = result.content.trim();
    console.log(`[OpenRouter] Agent ${id} turn ${turn} reply: ${truncate(reply, 120)}`);

    if (reply) {
      messages.push({ role: 'assistant', content: reply });
      messages.push({
        role: 'user',
        content: 'Continue. What is the next concrete step? Keep it to a few sentences.',
      });
    }

    // ── Token usage ──
    if (result.usage) {
      entry.inputTokens += result.usage.prompt_tokens ?? 0;
      entry.outputTokens += result.usage.completion_tokens ?? 0;
      const a = this.store.get(id);
      if (a) {
        a.inputTokens = entry.inputTokens;
        a.outputTokens = entry.outputTokens;
        this.store.broadcast({
          type: 'agentTokenUsage',
          id,
          inputTokens: entry.inputTokens,
          outputTokens: entry.outputTokens,
        });
      }
    }

    // ── Waiting (green check + chime) ──
    entry.status = 'waiting';
    this.store.broadcast({ type: 'agentStatus', id, status: 'waiting', awaitingInput: true });
    this.broadcastState();
  }

  private reportError(entry: AgentEntry, id: number, err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[OpenRouter] Agent ${id} error: ${message}`);
    entry.status = 'error';
    this.store.broadcast({ type: 'agentToolsClear', id });
    this.store.broadcast({
      type: 'agentToolStart',
      id,
      toolId: `or-error-${id}`,
      toolName: 'Read',
      status: `Error: ${truncate(message, 60)}`,
    });
    this.store.broadcast({ type: 'agentStatus', id, status: 'waiting', awaitingInput: true });
    this.broadcastState();
  }
}
