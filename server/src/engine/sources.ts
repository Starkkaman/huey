// Colour sources for sync (snapshot `sources`), found automatically and generically:
//  - "sensor": any entity (not a light/scene/…) whose state or colour-ish attributes (rgb_color, colors, colours,
//    palette, hex, color, …) hold colours as hex strings or rgb arrays;
//  - "artwork": any media_player with an entity_picture; the picture is fetched through HA and reduced to a
//    5-colour palette (palette.ts), cached by picture URL.
// Settings → sources (per entity id) can pin (list even when not detected), rename, hide, or link a media_player
// whose pause holds the sync (`player`). Once seen, a source stays listed while its entity exists.
import { EventEmitter } from 'node:events';
import type { HaState } from '../ha-types.js';
import { log } from '../log.js';
import type { ColourSource, Settings } from '../protocol.js';
import { parseColours, rgbHex, type Rgb } from './colour.js';
import { extractPalette } from './palette.js';

export interface SourcesDeps {
  settings(): Settings;
  /** Fetch picture bytes; `url` is the entity_picture as HA gives it (usually a path on HA). */
  fetchImage(url: string): Promise<Uint8Array>;
  now(): number;
}

export interface SourcePalette {
  colours: Rgb[];
  /** Changes whenever the colours (or the picture) change. */
  key: string;
}

const COLOUR_KEYS = /^(rgb_colou?r|rgb|colou?rs?|palette|hex|hex_colou?rs?|dominant_colou?rs?|accent_colou?r)$/i;
const SKIP_DOMAINS = new Set(['light', 'scene', 'group', 'sun', 'zone', 'person', 'device_tracker', 'media_player', 'update', 'automation', 'script']);
const CACHE_MAX = 32;
const RETRY_FAILED_MS = 60_000;
const MAX_COLOURS = 8;

const domainOf = (id: string) => id.slice(0, id.indexOf('.'));

/** Colours an entity's state and colour-ish attributes hold (deduplicated, at most 8). */
export function coloursOf(s: HaState): Rgb[] {
  const out: Rgb[] = [...parseColours(s.state)];
  for (const [k, v] of Object.entries(s.attributes ?? {})) if (COLOUR_KEYS.test(k)) out.push(...parseColours(v, true));
  const seen = new Set<string>();
  return out.filter((c) => {
    const h = rgbHex(c);
    if (seen.has(h)) return false;
    seen.add(h);
    return true;
  }).slice(0, MAX_COLOURS);
}

function pictureOf(s: HaState | undefined): string | undefined {
  const p = s?.attributes?.entity_picture;
  return typeof p === 'string' && p ? p : undefined;
}

export function sourceId(kind: ColourSource['kind'], entityId: string): string {
  return `${kind}:${entityId}`;
}

export class Sources extends EventEmitter {
  private states = new Map<string, HaState>();
  /** Auto-detected sources by id. */
  private found = new Map<string, ColourSource>();
  private keys = new Map<string, string>();
  private listKey = '[]';
  private cache = new Map<string, Rgb[]>();
  private fetching = new Map<string, Promise<void>>();
  private failed = new Map<string, number>();

  constructor(private d: SourcesDeps) {
    super();
  }

  /** New HA state map (all entities) and the entity ids that changed. Emits 'list' and 'palette' (sourceId). */
  setStates(states: Map<string, HaState>, changed: string[]): void {
    this.states = states;
    for (const [id, src] of this.found) if (!states.has(src.entityId)) this.found.delete(id);
    for (const entityId of changed) {
      const s = states.get(entityId);
      if (!s) continue;
      const domain = domainOf(entityId);
      const name = typeof s.attributes?.friendly_name === 'string' ? s.attributes.friendly_name : entityId;
      if (domain === 'media_player') {
        if (pictureOf(s)) this.found.set(sourceId('artwork', entityId), { id: sourceId('artwork', entityId), name, kind: 'artwork', entityId });
      } else if (!SKIP_DOMAINS.has(domain) && coloursOf(s).length) {
        this.found.set(sourceId('sensor', entityId), { id: sourceId('sensor', entityId), name, kind: 'sensor', entityId });
      }
    }
    this.refreshList();
    // Palette or play state changes of listed sources (and of linked players).
    const touched = new Set(changed);
    for (const src of this.list()) {
      const player = this.playerOf(src);
      if (!touched.has(src.entityId) && !(player && touched.has(player))) continue;
      const key = this.rawKey(src);
      if (this.keys.get(src.id) === key) continue;
      this.keys.set(src.id, key);
      this.emit('palette', src.id);
    }
  }

  /** Settings changed (pins, names, hidden): list again. */
  refreshList(): void {
    const key = JSON.stringify(this.list());
    if (key === this.listKey) return;
    this.listKey = key;
    this.emit('list');
  }

  list(): ColourSource[] {
    const conf = this.d.settings().sources ?? {};
    const all = new Map(this.found);
    for (const [entityId, c] of Object.entries(conf)) {
      if (!c.pinned || [...all.values()].some((s) => s.entityId === entityId)) continue;
      const kind = domainOf(entityId) === 'media_player' ? 'artwork' : 'sensor';
      const name = this.states.get(entityId)?.attributes?.friendly_name;
      all.set(sourceId(kind, entityId), { id: sourceId(kind, entityId), name: typeof name === 'string' ? name : entityId, kind, entityId });
    }
    return [...all.values()]
      .filter((s) => !conf[s.entityId]?.hidden)
      .map((s) => ({ ...s, name: conf[s.entityId]?.name || s.name }))
      .sort((a, b) => Number(Boolean(conf[b.entityId]?.pinned)) - Number(Boolean(conf[a.entityId]?.pinned)) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }

  get(id: string): ColourSource | undefined {
    return this.list().find((s) => s.id === id);
  }

  /** The source's colours now; artwork not fetched yet gives undefined (and starts the fetch). */
  palette(id: string): SourcePalette | undefined {
    const src = this.get(id);
    if (!src) return undefined;
    const s = this.states.get(src.entityId);
    if (!s) return undefined;
    if (src.kind === 'sensor') {
      const colours = coloursOf(s);
      return colours.length ? { colours, key: colours.map(rgbHex).join(',') } : undefined;
    }
    const url = pictureOf(s);
    if (!url) return undefined;
    const cached = this.cache.get(url);
    if (cached) return { colours: cached, key: url };
    this.fetch(url);
    return undefined;
  }

  /** True when the source's media player (artwork: itself; sensor: settings `player`) is paused. */
  paused(id: string): boolean {
    const src = this.get(id);
    const player = src && this.playerOf(src);
    return Boolean(player && this.states.get(player)?.state === 'paused');
  }

  private playerOf(src: ColourSource): string | undefined {
    return this.d.settings().sources?.[src.entityId]?.player ?? (src.kind === 'artwork' ? src.entityId : undefined);
  }

  private rawKey(src: ColourSource): string {
    const s = this.states.get(src.entityId);
    const player = this.playerOf(src);
    const play = player ? this.states.get(player)?.state : '';
    return `${play}|${src.kind === 'artwork' ? pictureOf(s) : JSON.stringify(s ? coloursOf(s) : [])}`;
  }

  private fetch(url: string): void {
    if (this.fetching.has(url)) return;
    if (this.d.now() - (this.failed.get(url) ?? -Infinity) < RETRY_FAILED_MS) return;
    const job = this.d
      .fetchImage(url)
      .then((buf) => {
        const colours = extractPalette(buf, 5);
        if (!colours.length) throw new Error('no colours in the picture');
        this.cache.set(url, colours);
        while (this.cache.size > CACHE_MAX) this.cache.delete(this.cache.keys().next().value as string);
        this.failed.delete(url);
        for (const src of this.list()) if (src.kind === 'artwork' && pictureOf(this.states.get(src.entityId)) === url) this.emit('palette', src.id);
      })
      .catch((err: Error) => {
        this.failed.set(url, this.d.now());
        log.warn(`artwork palette failed: ${err.message}`);
      })
      .finally(() => this.fetching.delete(url));
    this.fetching.set(url, job);
  }

  /** Wait for running artwork fetches (tests). */
  async idle(): Promise<void> {
    while (this.fetching.size) await Promise.all([...this.fetching.values()]);
  }
}
