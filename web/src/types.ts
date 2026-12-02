// Wire types for /api/ws: the server's own (server/src/protocol.ts is type-only, docs/PROTOCOL.md is the contract).
export type {
  ClientMessage, ColourSource, EffectState, Hs, Light, LightCaps as Caps, LightPatch, Palette, Room, Scene,
  ServerMessage, SetItem, Settings, Snapshot, Theme, EffectParams as Params,
} from '../../server/src/protocol';
export type Sun = 'day' | 'night';
