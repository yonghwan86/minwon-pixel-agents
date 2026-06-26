/**
 * Shared factory for the minimal AgentState used by API-driven characters
 * (OpenRouter free agents + complaint-pipeline roles). Hooks-only, no transcript;
 * the engine/pipeline drives all animation via broadcasts.
 */

import type { AgentState } from '../../types.js';
import { OPENROUTER_PROVIDER_ID } from './constants.js';

export function makeApiAgentState(id: number, name: string): AgentState {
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
    hookDelivered: true, // suppress heuristic timers; the driver owns everything
    hooksOnly: true,
    providerId: OPENROUTER_PROVIDER_ID,
    folderName: name,
    inputTokens: 0,
    outputTokens: 0,
  };
}
