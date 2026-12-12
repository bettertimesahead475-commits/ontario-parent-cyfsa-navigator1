/**
 * Navigator conversational engine: provider-independent types.
 * Nothing here touches the network, a database or a secret.
 */

export type ProviderId = 'anthropic' | 'openai' | 'gemini';

/** fast: ordinary conversation. standard: legal questions. deep: case reasoning across documents. */
export type ModelTier = 'fast' | 'standard' | 'deep';

export type TurnDomain = 'general' | 'legal' | 'case';

export interface ChatTurn {
  readonly role: 'user' | 'assistant';
  readonly content: string;
}

export interface ModelSpec {
  readonly provider: ProviderId;
  readonly model: string;
  readonly tier: ModelTier;
}

export interface StreamRequest {
  readonly system: string;
  readonly messages: readonly ChatTurn[];
  readonly maxTokens: number;
  readonly temperature?: number;
  readonly signal?: AbortSignal;
  /** Called with each text fragment as it arrives. */
  readonly onDelta?: (text: string) => void;
}

export interface StreamResult {
  readonly text: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  /** True only when the provider sent its normal end-of-message marker. */
  readonly complete: boolean;
}

/** One provider/model pair, ready to call. Implementations hold their own server-side key. */
export type StreamingModel = (request: StreamRequest) => Promise<StreamResult>;

export class ProviderError extends Error {
  constructor(
    readonly provider: ProviderId,
    readonly kind: 'auth' | 'rate_limit' | 'unavailable' | 'bad_request' | 'incomplete' | 'aborted' | 'network',
    /** True when nothing was emitted yet, so trying another provider cannot duplicate text. */
    readonly retryable: boolean,
  ) {
    super(`${provider}:${kind}`);
    this.name = 'ProviderError';
  }
}
