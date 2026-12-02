// Wire types shared with the server (server/src/model.ts). Type-only import keeps the bundle clean.
export type { Light, Model, Room } from '../../server/src/model';
import type { Model } from '../../server/src/model';

export type ServerMessage =
  | { type: 'hello'; version: string; ha: boolean }
  | { type: 'model'; model: Model }
  | { type: 'pong' };
