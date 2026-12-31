import type { AppConfig } from '../config.js';
import { agyBackend } from './agy-backend.js';
import { claudeBackend } from './claude-backend.js';
import { piBackend } from './pi-backend.js';
import type { AgentBackend } from './types.js';

export function resolveBackend(config: Pick<AppConfig, 'agentBackend'>): AgentBackend {
  switch (config.agentBackend) {
    case 'pi':
      return piBackend;
    case 'claude':
      return claudeBackend;
    case 'agy':
      return agyBackend;
    default: {
      const _exhaustive: never = config.agentBackend;
      throw new Error(`Unknown backend: ${_exhaustive}`);
    }
  }
}

export { runAgent, runAgentStreaming } from './runner.js';
export type {
  AgentBackend,
  AgentOptions,
  AgentResult,
  StreamChunk,
  OnStreamChunk,
} from './types.js';
