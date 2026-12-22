import type { ClientMessage, ServerMessage } from '../shared/protocol';
import { errorText } from '../ui/format';
import { t } from '../i18n';

export interface WsClientOpts {
  url: string;
  onOpen: () => void;
  onMessage: (m: ServerMessage) => void;
  onClose?: () => void;
  log?: (s: string) => void;
  pingIntervalMs?: number;
  deadAfterMs?: number;
}

const DEFAULT_PING_INTERVAL_MS = 25_000;
const DEFAULT_DEAD_AFTER_MS = 60_000;

export class WsClient {
  private ws?: WebSocket;
  private shouldRun = false;
  private limited = false;
  private stableTimer = 0;
  private backoff = 1000;
  private reconnectTimer = 0;
  private heartbeatTimer = 0;
  private lastRecv = 0;

  constructor(private o: WsClientOpts) {}

  connect(): void {
    this.shouldRun = true;
    this.open();
  }

  private open(): void {
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.o.url);
    } catch (e) {
      this.o.log?.(t('log.ws.connectFailed', { error: errorText(e) }));
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      this.lastRecv = Date.now();
      this.startHeartbeat();
      this.o.onOpen();
    };
    ws.onmessage = (e: MessageEvent) => {
      this.lastRecv = Date.now();
      try {
        const message = JSON.parse(typeof e.data === 'string' ? e.data : '') as ServerMessage;
        if (message.t === 'auth-ok' && !this.stableTimer) {
          this.stableTimer = window.setTimeout(() => {
            this.stableTimer = 0;
            this.backoff = 1000;
            this.limited = false;
          }, 30_000);
        }
        this.o.onMessage(message);
      } catch {
        this.o.log?.(t('log.ws.badMessage'));
      }
    };
    ws.onclose = (event) => {
      if (event?.code === 1008) {
        this.limited = true;
        this.backoff = Math.max(this.backoff, 5000);
      }
      this.stopHeartbeat();
      this.o.onClose?.();
      if (this.shouldRun) this.scheduleReconnect();
    };
    ws.onerror = () => this.o.log?.(t('log.ws.error'));
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    const deadAfter = this.o.deadAfterMs ?? DEFAULT_DEAD_AFTER_MS;
    this.heartbeatTimer = window.setInterval(() => {
      if (this.ws?.readyState !== WebSocket.OPEN) return;
      if (Date.now() - this.lastRecv > deadAfter) {
        this.o.log?.(t('log.ws.dead'));
        this.forceReconnect();
        return;
      }
      this.send({ t: 'ping' });
    }, this.o.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS);
  }

  private forceReconnect(): void {
    const old = this.ws;
    this.ws = undefined;
    this.stopHeartbeat();
    if (old) {
      const wasOpen = old.readyState === WebSocket.OPEN;
      old.onopen = old.onmessage = old.onclose = old.onerror = null;
      try {
        old.close();
      } catch {
        /* already gone */
      }
      if (wasOpen) this.o.onClose?.();
    }
    if (this.shouldRun && !this.reconnectTimer) {
      this.open();
    }
  }

  nudge(): void {
    if (!this.shouldRun || (this.limited && this.reconnectTimer)) return;
    const idle = Date.now() - this.lastRecv;
    if (this.ws?.readyState !== WebSocket.OPEN || idle > (this.o.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS)) {
      if (this.ws?.readyState === WebSocket.CONNECTING) return;
      this.o.log?.(t('log.ws.resume'));
      if (this.reconnectTimer) {
        window.clearTimeout(this.reconnectTimer);
        this.reconnectTimer = 0;
      }
      this.forceReconnect();
      return;
    }
    this.send({ t: 'ping' });
  }

  private stopHeartbeat(): void {
    window.clearTimeout(this.stableTimer);
    this.stableTimer = 0;
    if (this.heartbeatTimer) {
      window.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = 0;
    }
  }

  private scheduleReconnect(): void {
    if (!this.shouldRun || this.reconnectTimer) return;
    const delay = this.backoff * (0.8 + Math.random() * 0.4);
    this.backoff = Math.min(this.backoff * 2, 30000);
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = 0;
      if (this.shouldRun) this.open();
    }, delay);
  }

  get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  send(m: ClientMessage): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m));
  }

  close(): void {
    this.shouldRun = false;
    this.stopHeartbeat();
    if (this.reconnectTimer) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = 0;
    }
    this.ws?.close();
  }
}
