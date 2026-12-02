// Home Assistant websocket client: auth, reconnect, commands, event subscriptions.
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { log } from './log.js';

import type { HaArea, HaConfigEntry, HaDevice, HaEntity, HaEvent, HaState } from './ha-types.js';
export type * from './ha-types.js';

export class HaError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface HaClientOptions {
  url: string;
  token: string;
  /** Delay before the first reconnect attempt; doubles up to maxReconnectMs. */
  reconnectMs?: number;
  maxReconnectMs?: number;
  /** Per-command timeout. */
  commandTimeoutMs?: number;
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Events: 'connected', 'disconnected', 'auth_invalid', 'error'.
 * Subscriptions made with subscribeEvents survive reconnects.
 */
export class HaClient extends EventEmitter {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  /** Our stable subscription key → handler + event type. */
  private subs = new Map<number, { eventType?: string; handler: (e: HaEvent) => void; haId?: number }>();
  private subKey = 1;
  private closed = false;
  private reconnectDelay: number;
  private reconnectTimer: NodeJS.Timeout | null = null;
  connected = false;
  haVersion = '';

  constructor(private opts: HaClientOptions) {
    super();
    this.reconnectDelay = opts.reconnectMs ?? 1000;
  }

  /** Connect and authenticate. Resolves on auth_ok; rejects on auth_invalid or first connection failure. */
  connect(): Promise<void> {
    this.closed = false;
    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(this.opts.url);
      this.ws = ws;
      ws.on('message', (raw) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(String(raw)) as Record<string, unknown>;
        } catch {
          return;
        }
        const list = Array.isArray(msg) ? (msg as Record<string, unknown>[]) : [msg];
        for (const m of list) {
          if (m.type === 'auth_required') {
            ws.send(JSON.stringify({ type: 'auth', access_token: this.opts.token }));
          } else if (m.type === 'auth_ok') {
            this.connected = true;
            this.haVersion = String(m.ha_version ?? '');
            this.reconnectDelay = this.opts.reconnectMs ?? 1000;
            void this.resubscribe().then(() => {
              this.emit('connected');
              if (!settled) {
                settled = true;
                resolve();
              }
            });
          } else if (m.type === 'auth_invalid') {
            this.closed = true; // don't hammer HA with a bad token
            const err = new HaError('auth_invalid', String(m.message ?? 'auth invalid'));
            this.emit('auth_invalid', err);
            ws.close();
            if (!settled) {
              settled = true;
              reject(err);
            }
          } else {
            this.onMessage(m);
          }
        }
      });
      ws.on('error', (err) => {
        this.emit('error', err);
        if (!settled) {
          settled = true;
          this.closed = true;
          reject(err);
        }
      });
      ws.on('close', () => {
        const was = this.connected;
        this.connected = false;
        this.ws = null;
        for (const [, p] of this.pending) {
          clearTimeout(p.timer);
          p.reject(new HaError('disconnected', 'connection closed'));
        }
        this.pending.clear();
        for (const s of this.subs.values()) delete s.haId;
        if (was) this.emit('disconnected');
        this.scheduleReconnect();
      });
    });
  }

  /** Keep trying to connect until it works (used at start-up, when HA may not be up yet). */
  async connectWithRetry(): Promise<void> {
    for (;;) {
      try {
        await this.connect();
        return;
      } catch (err) {
        if (err instanceof HaError && err.code === 'auth_invalid') throw err;
        log.warn(`HA not reachable (${(err as Error).message}); retrying in ${this.reconnectDelay} ms`);
        await new Promise((r) => setTimeout(r, this.reconnectDelay));
        this.bumpDelay();
      }
    }
  }

  private bumpDelay() {
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, this.opts.maxReconnectMs ?? 30000);
  }

  private scheduleReconnect() {
    if (this.closed || this.reconnectTimer) return;
    const delay = this.reconnectDelay;
    this.bumpDelay();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect().catch((err: Error) => {
        log.warn(`HA reconnect failed: ${err.message}`);
        if (!(err instanceof HaError)) {
          this.closed = false;
          this.scheduleReconnect();
        }
      });
    }, delay);
  }

  private onMessage(m: Record<string, unknown>) {
    const id = m.id as number;
    if (m.type === 'event') {
      for (const s of this.subs.values()) if (s.haId === id) s.handler(m.event as HaEvent);
      return;
    }
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    clearTimeout(p.timer);
    if (m.type === 'pong') p.resolve(null);
    else if (m.success) p.resolve(m.result);
    else {
      const e = (m.error ?? {}) as { code?: string; message?: string };
      p.reject(new HaError(e.code ?? 'unknown', e.message ?? 'command failed'));
    }
  }

  /** Send a raw command and await its result. */
  send<T = unknown>(type: string, payload: Record<string, unknown> = {}): Promise<T> {
    const ws = this.ws;
    if (!ws || !this.connected) return Promise.reject(new HaError('not_connected', 'not connected to HA'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new HaError('timeout', `${type} timed out`));
      }, this.opts.commandTimeoutMs ?? 15000);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      ws.send(JSON.stringify({ id, type, ...payload }));
    });
  }

  private async resubscribe() {
    for (const s of this.subs.values()) {
      const id = this.nextId; // id used by the next send()
      s.haId = id;
      try {
        await this.send('subscribe_events', s.eventType ? { event_type: s.eventType } : {});
      } catch (err) {
        log.warn(`resubscribe failed: ${(err as Error).message}`);
      }
    }
  }

  /** Subscribe to HA events; survives reconnects. Returns an unsubscribe function. */
  async subscribeEvents(eventType: string | undefined, handler: (e: HaEvent) => void): Promise<() => Promise<void>> {
    const key = this.subKey++;
    const sub: { eventType?: string; handler: (e: HaEvent) => void; haId?: number } = { handler };
    if (eventType) sub.eventType = eventType;
    this.subs.set(key, sub);
    if (this.connected) {
      sub.haId = this.nextId;
      await this.send('subscribe_events', eventType ? { event_type: eventType } : {});
    }
    return async () => {
      const s = this.subs.get(key);
      this.subs.delete(key);
      if (s?.haId !== undefined && this.connected) await this.send('unsubscribe_events', { subscription: s.haId });
    };
  }

  /**
   * Keep a live map of entity states: get_states + state_changed events. The callback gets the full map
   * on (re)connect and the changed entity ids afterwards.
   */
  async subscribeEntities(cb: (states: Map<string, HaState>, changed: string[]) => void): Promise<() => Promise<void>> {
    const states = new Map<string, HaState>();
    const unsub = await this.subscribeEvents('state_changed', (e) => {
      const id = String(e.data.entity_id);
      const ns = e.data.new_state as HaState | null;
      if (ns) states.set(id, ns);
      else states.delete(id);
      cb(states, [id]);
    });
    const load = async () => {
      const list = await this.getStates();
      states.clear();
      for (const s of list) states.set(s.entity_id, s);
      cb(states, [...states.keys()]);
    };
    this.on('connected', () => void load().catch((err: Error) => log.warn(`get_states failed: ${err.message}`)));
    if (this.connected) await load();
    return unsub;
  }

  getStates(): Promise<HaState[]> {
    return this.send<HaState[]>('get_states');
  }

  callService(domain: string, service: string, data: Record<string, unknown> = {}, target?: Record<string, unknown>) {
    return this.send<{ context: { id: string } }>('call_service', {
      domain,
      service,
      service_data: data,
      ...(target ? { target } : {}),
    });
  }

  listAreas() {
    return this.send<HaArea[]>('config/area_registry/list');
  }

  listDevices() {
    return this.send<HaDevice[]>('config/device_registry/list');
  }

  listEntities() {
    return this.send<HaEntity[]>('config/entity_registry/list');
  }

  listConfigEntries(domain?: string) {
    return this.send<HaConfigEntry[]>('config_entries/get', domain ? { domain } : {});
  }

  close() {
    this.closed = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.ws?.close();
  }
}
