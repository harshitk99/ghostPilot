// Minimal WebSocket stand-in that tests drive by hand.
export class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];
  static reset() {
    FakeWebSocket.instances = [];
  }
  static last(): FakeWebSocket {
    const s = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
    if (!s) throw new Error('no socket');
    return s;
  }

  readyState = FakeWebSocket.CONNECTING;
  binaryType = 'blob';
  sent: (string | ArrayBuffer)[] = [];
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  /** when true, the server answers CloseStream by closing */
  autoCloseOnCloseStream = true;

  constructor(
    public url: string,
    public protocols?: string | string[],
  ) {
    FakeWebSocket.instances.push(this);
  }

  send(data: string | ArrayBuffer) {
    if (this.readyState !== FakeWebSocket.OPEN) throw new Error('not open');
    this.sent.push(data);
    if (this.autoCloseOnCloseStream && typeof data === 'string' && data.includes('CloseStream')) {
      queueMicrotask(() => this.serverClose(1000));
    }
  }
  close(code = 1000) {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.serverClose(code);
  }

  // ---- test drivers ----
  serverOpen() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.(new Event('open'));
  }
  serverMessage(obj: unknown) {
    this.onmessage?.({ data: JSON.stringify(obj) } as MessageEvent);
  }
  serverClose(code = 1006, reason = '') {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code, reason, wasClean: code === 1000 } as CloseEvent);
  }
  binary(): ArrayBuffer[] {
    return this.sent.filter((x): x is ArrayBuffer => typeof x !== 'string');
  }
  json(): { type?: string }[] {
    return this.sent.filter((x): x is string => typeof x === 'string').map((x) => JSON.parse(x) as { type?: string });
  }
}

export function results(text: string, o: { isFinal?: boolean; speechFinal?: boolean; start?: number; duration?: number; confidence?: number } = {}) {
  return {
    type: 'Results',
    channel_index: [0, 1],
    duration: o.duration ?? 1,
    start: o.start ?? 0,
    is_final: o.isFinal ?? false,
    speech_final: o.speechFinal ?? false,
    channel: { alternatives: [{ transcript: text, confidence: o.confidence ?? 0.9, words: [] }] },
  };
}
