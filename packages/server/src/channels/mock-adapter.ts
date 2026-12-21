import type {
  ChannelAdapter,
  NormalizedInboundMessage,
  OutboundChannelEnvelope,
} from '../types.js';

export type MockSendBehavior = 'ok' | 'throw';

/** Offline contract-test ChannelAdapter with zero external IM SDK dependencies. */
export class MockChannelAdapter implements ChannelAdapter {
  readonly provider: string;
  readonly sentEnvelopes: OutboundChannelEnvelope[] = [];
  sendBehavior: MockSendBehavior = 'ok';
  isConnected = false;
  isPaused = false;
  private inboundHandler: ((event: NormalizedInboundMessage) => Promise<void>) | null = null;
  private nextMessageSeq = 1;

  constructor(provider = 'mock-im') {
    this.provider = provider;
  }

  async connect(onInbound: (event: NormalizedInboundMessage) => Promise<void>): Promise<void> {
    this.inboundHandler = onInbound;
    this.isConnected = true;
    this.isPaused = false;
    await Promise.resolve();
  }

  async pauseInbound(): Promise<void> {
    this.isPaused = true;
    await Promise.resolve();
  }

  async disconnect(): Promise<void> {
    this.isConnected = false;
    this.inboundHandler = null;
    await Promise.resolve();
  }

  async send(envelope: OutboundChannelEnvelope): Promise<{ readonly providerMessageId: string }> {
    await Promise.resolve();
    if (this.sendBehavior === 'throw') {
      throw new Error('mock_channel_transport_failure');
    }
    this.sentEnvelopes.push(envelope);
    const providerMessageId = `${this.provider}_msg_${this.nextMessageSeq}`;
    this.nextMessageSeq += 1;
    return { providerMessageId };
  }

  async simulateInbound(event: NormalizedInboundMessage): Promise<void> {
    if (this.isPaused || this.inboundHandler === null) return;
    await this.inboundHandler(event);
  }
}
