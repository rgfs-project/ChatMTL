import type { GenerationMessage, ModelInfo } from '@shared/generation';

/** The complete provider surface needed by Phase 2 generation. */
export interface ProviderChatRequest {
  /** Server-minted id used only to correlate cancellation with this stream. */
  requestId: string;
  model: string;
  messages: GenerationMessage[];
  maxOutputTokens: number;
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
}
