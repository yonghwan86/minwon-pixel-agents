/**
 * Persistence for OpenRouter config: API key + agent configs.
 *
 * Stored at ~/.pixel-agents/openrouter.json with mode 0600 (contains the key).
 * Atomic write via tmp + rename, mirroring layoutPersistence/server.json.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { SERVER_JSON_DIR } from '../../constants.js';

const FILE_NAME = 'openrouter.json';

/** One persisted agent config (no runtime state). */
export interface StoredAgentConfig {
  /** Stable id (server-generated UUID). */
  key: string;
  name: string;
  model: string;
  systemPrompt?: string;
  task?: string;
}

export interface OpenRouterPersistedConfig {
  apiKey?: string;
  agents: StoredAgentConfig[];
}

function filePath(): string {
  return path.join(os.homedir(), SERVER_JSON_DIR, FILE_NAME);
}

/** Read the persisted config. Returns an empty config if missing or malformed. */
export function readOpenRouterConfig(): OpenRouterPersistedConfig {
  try {
    const raw = fs.readFileSync(filePath(), 'utf-8');
    const parsed = JSON.parse(raw) as Partial<OpenRouterPersistedConfig>;
    return {
      apiKey: typeof parsed.apiKey === 'string' ? parsed.apiKey : undefined,
      agents: Array.isArray(parsed.agents) ? parsed.agents.filter(isValidAgent) : [],
    };
  } catch {
    return { agents: [] };
  }
}

/** Write the config atomically with restrictive permissions (contains the key). */
export function writeOpenRouterConfig(config: OpenRouterPersistedConfig): void {
  const target = filePath();
  const dir = path.dirname(target);
  try {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const tmp = `${target}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(config, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, target);
  } catch (e) {
    console.error(`[OpenRouter] Failed to write ${FILE_NAME}: ${e}`);
  }
}

function isValidAgent(a: unknown): a is StoredAgentConfig {
  if (!a || typeof a !== 'object') return false;
  const o = a as Record<string, unknown>;
  return typeof o.key === 'string' && typeof o.name === 'string' && typeof o.model === 'string';
}
