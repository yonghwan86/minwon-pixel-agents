#!/usr/bin/env node

/**
 * Standalone CLI entry point: `npx pixel-agents`
 *
 * Starts the Fastify server in standalone mode with SPA serving and WebSocket.
 * Loads all assets (PNGs -> SpriteData) on startup and caches in memory.
 * Each connecting WebSocket client receives the full state on webviewReady.
 */

import * as path from 'path';

import { AgentRuntime } from './agentRuntime.js';
import { AgentStateStore } from './agentStateStore.js';
import {
  loadCharacterSprites,
  loadDefaultLayout,
  loadFloorTiles,
  loadFurnitureAssets,
  loadPetSprites,
  loadWallTiles,
} from './assetLoader.js';
import type { AssetCache } from './clientMessageHandler.js';
import { FileStateAdapter } from './fileStateAdapter.js';
import { claudeProvider, copyHookScript } from './providers/index.js';
import { ComplaintPipeline } from './providers/openrouter/complaintPipeline.js';
import {
  DEFAULT_MAX_CONCURRENT,
  DEFAULT_MAX_TURNS,
  DEFAULT_MODEL,
} from './providers/openrouter/constants.js';
import { OpenRouterEngine } from './providers/openrouter/openRouterEngine.js';
import {
  readOpenRouterConfig,
  writeOpenRouterConfig,
} from './providers/openrouter/openRouterPersistence.js';
import { PixelAgentsServer } from './server.js';

// ── Argument parsing ──────────────────────────────────────────

interface CliArgs {
  port: number;
  host: string;
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { port: 3100, host: '127.0.0.1' };
  for (let i = 0; i < argv.length; i++) {
    if ((argv[i] === '--port' || argv[i] === '-p') && argv[i + 1]) {
      args.port = parseInt(argv[i + 1], 10);
      i++;
    } else if (argv[i] === '--host' && argv[i + 1]) {
      args.host = argv[i + 1];
      i++;
    } else if (argv[i] === '--help') {
      console.log(`Usage: pixel-agents [options]

Options:
  --port, -p <number>   Port to listen on (default: 3100)
  --host <string>       Host to bind to (default: 127.0.0.1)
  --help                Show this help message`);
      process.exit(0);
    }
  }
  return args;
}

// ── OpenRouter agent config from env (M2) ─────────────────────

interface ParsedAgent {
  name: string;
  model: string;
}

/** Derive a friendly display name from a model id, e.g. 'microsoft/phi-4' -> 'Phi'. */
function nameFromModel(model: string): string {
  const seg = model.split('/').pop() ?? model;
  const base = seg.split(/[-:]/)[0] || seg;
  return base.charAt(0).toUpperCase() + base.slice(1);
}

/**
 * Build the agent list from env (returns [] when no agent env vars are set):
 *   OPENROUTER_AGENTS="Nova=google/gemini-2.5-flash, Phi=microsoft/phi-4, meta-llama/llama-3.3-70b-instruct"
 *     - comma-separated entries; each is `name=model` or a bare `model` (name auto-derived).
 *     - `=` is the separator (not `:`) so model suffixes like `:free` are preserved.
 *   Single agent: OPENROUTER_AGENT_NAME and/or OPENROUTER_MODEL.
 * These env agents are ephemeral (auto-started, never persisted) — the web UI owns
 * the persisted agent list.
 */
function parseAgentsEnv(defaultModel: string): ParsedAgent[] {
  const raw = process.env.OPENROUTER_AGENTS?.trim();
  if (raw) {
    const agents: ParsedAgent[] = [];
    for (const entry of raw.split(',')) {
      const item = entry.trim();
      if (!item) continue;
      const eq = item.indexOf('=');
      if (eq >= 0) {
        const name = item.slice(0, eq).trim();
        const model = item.slice(eq + 1).trim();
        if (model) agents.push({ name: name || nameFromModel(model), model });
      } else {
        agents.push({ name: nameFromModel(item), model: item });
      }
    }
    if (agents.length > 0) return agents;
  }
  const model = process.env.OPENROUTER_MODEL?.trim();
  const name = process.env.OPENROUTER_AGENT_NAME?.trim();
  if (model || name) {
    return [{ name: name ?? nameFromModel(model ?? defaultModel), model: model ?? defaultModel }];
  }
  return [];
}

// ── Main ──────────────────────────────────────────────────────

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  // dist/ contains both the CLI bundle and the assets/ + webview/ directories
  const distRoot = __dirname;
  const staticDir = path.join(distRoot, 'webview');

  // ── Load assets on startup (same pipeline as VS Code extension) ──
  console.log('[Pixel Agents] Loading assets...');
  const assetCache: AssetCache = {
    characters: await loadCharacterSprites(distRoot),
    pets: await loadPetSprites(distRoot),
    floorTiles: await loadFloorTiles(distRoot).then((t) => t?.sprites ?? null),
    wallTiles: await loadWallTiles(distRoot).then((t) => t?.sets ?? null),
    furniture: await loadFurnitureAssets(distRoot),
    defaultLayout: loadDefaultLayout(distRoot),
  };
  const charCount = assetCache.characters?.characters.length ?? 0;
  const petCount = assetCache.pets?.pets.length ?? 0;
  const furnitureCount = assetCache.furniture?.catalog.length ?? 0;
  console.log(
    `[Pixel Agents] Assets loaded: ${charCount} characters, ${petCount} pets, ${furnitureCount} furniture items`,
  );

  // ── Store + adapter (shared settings + standalone-scoped agents/seats) ──
  const store = new AgentStateStore();
  const adapter = new FileStateAdapter({ namespace: 'standalone' });
  store.setAdapter(adapter);

  // ── Create server ──
  const server = new PixelAgentsServer();

  try {
    // Create runtime first (before server.start, so we can pass it in)
    const runtime = new AgentRuntime(store, claudeProvider);

    // Wire hook events: HTTP POST -> runtime -> hookEventHandler -> agents
    server.onHookEvent((providerId, event) => {
      runtime.handleHookEvent(providerId, event);
    });

    // ── OpenRouter engine (M3) ──
    // Always created so the web UI can set a key and manage agents at runtime.
    // Seeded from ~/.pixel-agents/openrouter.json; env vars (key/agents) layer on
    // top as ephemeral overrides (auto-started, never written back to disk).
    const maxTurns = process.env.OPENROUTER_MAX_TURNS
      ? parseInt(process.env.OPENROUTER_MAX_TURNS, 10)
      : DEFAULT_MAX_TURNS;
    const maxConcurrent = process.env.OPENROUTER_MAX_CONCURRENT
      ? parseInt(process.env.OPENROUTER_MAX_CONCURRENT, 10)
      : DEFAULT_MAX_CONCURRENT;
    const defaultTask =
      process.env.OPENROUTER_TASK ?? 'Briefly outline how you would build a simple TODO web app.';

    const openRouterEngine: OpenRouterEngine = new OpenRouterEngine(store, {
      maxTurns,
      maxConcurrent,
      defaultTask,
      onConfigChange: () => writeOpenRouterConfig(openRouterEngine.getPersistConfig()),
    });

    // 1) Seed persisted config (UI-managed agents + saved key).
    const persisted = readOpenRouterConfig();
    openRouterEngine.seedApiKey(persisted.apiKey);
    openRouterEngine.seed(persisted.agents.map((a) => ({ ...a })));

    // 2) Layer env overrides (ephemeral): key + auto-started agents for M1/M2 demos.
    if (process.env.OPENROUTER_API_KEY) {
      openRouterEngine.seedApiKey(process.env.OPENROUTER_API_KEY);
    }
    const envAgents = parseAgentsEnv(DEFAULT_MODEL);
    if (envAgents.length > 0) {
      openRouterEngine.seed(
        envAgents.map((a) => ({ name: a.name, model: a.model, autoStart: true, ephemeral: true })),
      );
    }

    const keyStatus = persisted.apiKey || process.env.OPENROUTER_API_KEY ? 'key set' : 'no key yet';
    console.log(
      `[Pixel Agents] OpenRouter engine ready (${keyStatus}; ` +
        `${persisted.agents.length} saved + ${envAgents.length} env agent(s); ` +
        `maxTurns: ${maxTurns}, maxConcurrent: ${maxConcurrent})`,
    );

    // ── Complaint pipeline (M3.5) — shares the engine's API key ──
    const complaintPipeline = new ComplaintPipeline(store, () => openRouterEngine.getApiKey());

    // onSetHooksEnabled side effect: install/uninstall hooks when user toggles in UI.
    // Captures config from the outer scope after server.start().
    let currentConfig: { port: number; token: string } | null = null;
    const onSetHooksEnabled = async (enabled: boolean): Promise<void> => {
      if (!currentConfig) return;
      if (enabled) {
        await claudeProvider.installHooks(
          `http://127.0.0.1:${currentConfig.port}`,
          currentConfig.token,
        );
        copyHookScript(distRoot);
        console.log('[Pixel Agents] Hooks installed (user toggle)');
      } else {
        await claudeProvider.uninstallHooks();
        console.log('[Pixel Agents] Hooks uninstalled (user toggle)');
      }
    };

    const config = await server.start({
      store,
      runtime,
      embedded: false,
      host: args.host,
      port: args.port,
      staticDir,
      assetCache,
      onSetHooksEnabled,
      onViewerReady: () => openRouterEngine.onViewerReady(),
      openRouter: openRouterEngine,
      complaint: complaintPipeline,
    });
    currentConfig = { port: config.port, token: config.token };

    // Sync runtime refs with persisted settings BEFORE first scan tick
    runtime.hooksEnabled.current = adapter.getSetting('pixel-agents.hooksEnabled', true);
    runtime.watchAllSessions.current = adapter.getSetting('pixel-agents.watchAllSessions', false);

    // Install hooks on startup if the persisted setting says so
    if (runtime.hooksEnabled.current) {
      try {
        await claudeProvider.installHooks(`http://127.0.0.1:${config.port}`, config.token);
        copyHookScript(distRoot);
        console.log('[Pixel Agents] Hooks installed');
      } catch (err) {
        console.error('[Pixel Agents] Failed to install hooks:', err);
      }
    }

    // Start scanning for external sessions (Claude running in user's terminal)
    const cwd = process.cwd();
    const dirs = claudeProvider.getSessionDirs?.(cwd);
    if (dirs && dirs[0]) {
      const projectDir = dirs[0];
      console.log(`[Pixel Agents] Scanning project dir: ${projectDir}`);
      runtime.startProjectScan(projectDir);
      runtime.startExternalScanning(projectDir);
      runtime.startStaleCheck();
    }

    console.log(`\n  Pixel Agents server running at http://${args.host}:${config.port}\n`);

    // ── Graceful shutdown ──
    function shutdown(): void {
      console.log('\nShutting down...');
      complaintPipeline.dispose();
      openRouterEngine.dispose();
      runtime.dispose();
      server.stop();
      process.exit(0);
    }

    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  } catch (err) {
    console.error('Failed to start server:', err);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
