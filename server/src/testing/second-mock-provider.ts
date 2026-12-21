import type { ModelInfo, ProviderCapabilities } from '@shared/generation';

import type { Provider, ProviderChatRequest, ProviderStreamCallbacks } from '../providers/types';

export interface SecondMockProviderOptions {
  response?: string;
  models?: ModelInfo[];
  counterResult?: number | ((exactBody: string) => number);
}

/**
 * Second, independent Provider implementation used to prove the abstraction.
 * This deterministic test double is not evidence about any live provider.
 */
export class SecondMockProvider implements Provider {
  models: unknown;
  response: string;
  counterResult: number | ((exactBody: string) => number);
  listError: unknown = null;
  readonly requests: ProviderChatRequest[] = [];
  listCalls = 0;
  onList: (() => void) | null = null;
  readonly cancelled: string[] = [];
  readonly counterCalls: string[] = [];
  discoveredCapabilities?: Partial<Pick<ProviderCapabilities, 'vision' | 'reasoning' | 'tools'>>;
  onStream:
    ((request: ProviderChatRequest, callbacks: ProviderStreamCallbacks) => Promise<void>) | null =
    null;
  onCancel: (() => void) | null = null;

  constructor(options: SecondMockProviderOptions = {}) {
    this.response = options.response ?? 'second-response';
    this.models = options.models ?? [{ id: 'second-model' }];
    // Deliberately different from the mandatory /3 fallback so tests can
    // prove which counting path ran. Live adapters do not inherit this method.
    this.counterResult =
      options.counterResult ?? ((body) => Math.ceil(Buffer.byteLength(body) / 2));
  }

  async listModels(): Promise<ModelInfo[]> {
    this.listCalls += 1;
    this.onList?.();
    if (this.listError !== null) throw this.listError;
    return this.models as ModelInfo[];
  }

  async streamChat(
    request: ProviderChatRequest,
    callbacks: ProviderStreamCallbacks,
  ): Promise<void> {
    this.requests.push({
      ...request,
      messages: request.messages.map((message) => ({ ...message })),
    });
    if (this.onStream !== null) {
      await this.onStream(request, callbacks);
      return;
    }
    callbacks.onContent(this.response);
  }

  async cancel(requestId: string): Promise<void> {
    this.cancelled.push(requestId);
    this.onCancel?.();
  }

  async countRequestTokens(exactSerializedRequestBody: string): Promise<number> {
    this.counterCalls.push(exactSerializedRequestBody);
    return typeof this.counterResult === 'function'
      ? this.counterResult(exactSerializedRequestBody)
      : this.counterResult;
  }
}
