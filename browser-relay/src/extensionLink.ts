import type { WebSocket } from 'ws';

/**
 * JSON-RPC-style link to one browser extension. Requests carry an id and get exactly one reply;
 * messages without an id are events. The extension speaks the same envelope back.
 */
export type ExtensionEvent = { method: string; params?: unknown };

export class ExtensionLink {
  private nextId = 0;
  private readonly pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; method: string; timer: NodeJS.Timeout }>();
  private closed = false;

  constructor(private readonly socket: WebSocket, private readonly onEvent: (event: ExtensionEvent) => void,
              private readonly onClose: (reason: string) => void, private readonly timeoutMs = 60_000,
              private readonly stillAuthorized?: () => Promise<boolean>) {
    socket.on('message', data => this.receive(data.toString()));
    socket.on('close', (_code, reason) => this.dispose(reason.toString() || 'closed'));
    socket.on('error', error => this.dispose(error.message));
  }

  get open() { return !this.closed && this.socket.readyState === this.socket.OPEN; }

  async send(method: string, params: unknown[] = []): Promise<any> {
    if (this.open && this.stillAuthorized && !await this.stillAuthorized()) {
      this.close('Unknown or revoked member key');
      throw new Error('Browser key is no longer authorized');
    }
    if (!this.open) return Promise.reject(new Error('Browser is not connected'));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Browser did not answer ${method} within ${this.timeoutMs / 1000}s`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, method, timer });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  notify(method: string, params?: unknown) {
    if (this.open) this.socket.send(JSON.stringify({ method, params }));
  }

  close(reason: string) {
    if (this.open) this.socket.close(1000, reason.slice(0, 120));
    this.dispose(reason);
  }

  private receive(raw: string) {
    let message: any;
    try { message = JSON.parse(raw); } catch { this.close('Malformed message'); return; }
    if (typeof message !== 'object' || message === null) { this.close('Malformed message'); return; }
    if (typeof message.id !== 'number') { this.onEvent(message); return; }
    const call = this.pending.get(message.id);
    if (!call) return;
    this.pending.delete(message.id);
    clearTimeout(call.timer);
    if (message.error) call.reject(new Error(`${call.method}: ${message.error.message ?? message.error}`));
    else call.resolve(message.result);
  }

  private dispose(reason: string) {
    if (this.closed) return;
    this.closed = true;
    for (const call of this.pending.values()) { clearTimeout(call.timer); call.reject(new Error(`Browser disconnected: ${reason}`)); }
    this.pending.clear();
    this.onClose(reason);
  }
}
