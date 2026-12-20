import type { GenerationMessage, ModelInfo, ProviderCapabilities } from '@shared/generation';

/** The complete provider surface needed by Phase 2 generation. */
export interface ProviderChatRequest {
  /** Server-minted id used only to correlate cancellation with this stream. */
  requestId: string;
  model: string;
  messages: GenerationMessage[];
  maxOutputTokens: number;
  /** Armed by the server under the conversation dispatch lock. */
  signal?: AbortSignal;
}

/** Exact Phase 3 llama.cpp request body used for fallback budget accounting. */
export function serializeProviderChatRequest(request: ProviderChatRequest): string {
  return JSON.stringify({
    model: request.model,
    messages: request.messages.map((message) => ({
      role: message.role,
      content: message.content,
    })),
    stream: true,
    max_tokens: request.maxOutputTokens,
  });
}

export interface ProviderStreamCallbacks {
  onContent(delta: string): void;
  onReasoning(delta: string): void;
}

export interface Provider {
  listModels(): Promise<ModelInfo[]>;
  /** Resolves after a clean terminal chunk/[DONE], or rejects with ProviderError. */
  streamChat(request: ProviderChatRequest, callbacks: ProviderStreamCallbacks): Promise<void>;
  /** Aborts the server-side upstream request. Unknown/already-finished ids are no-ops. */
  cancel(requestId: string): Promise<void>;
  /** Used only when the Phase 5 evidence record verifies discovery capabilities. */
  readonly discoveredCapabilities?: Partial<
    Pick<ProviderCapabilities, 'vision' | 'reasoning' | 'tools'>
  >;
  /** Exact-serialized-body counter; generic tokenize/probe methods never qualify. */
  countRequestTokens?(exactSerializedRequestBody: string): Promise<number>;
}
