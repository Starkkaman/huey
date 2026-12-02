// UI icons and fixture icons (24px line drawings in the house style).
const s = (d: string) => `<svg viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;

export const I = {
  dots: s('<circle cx="12" cy="5.5" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="12" cy="18.5" r="1.2"/>'),
  close: s('<path d="M6 6l12 12M18 6 6 18"/>'),
  bolt: s('<path d="M13 3 5 13h6l-1 8 8-10h-6l1-8z"/>'),
  search: s('<circle cx="11" cy="11" r="6"/><path d="m20 20-4.5-4.5"/>'),
  wave: s('<path d="M3 12c2-4 4-4 6 0s4 4 6 0 4-4 6 0"/>'),
  film: s('<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7 5v14M17 5v14M3 9.5h4M3 14.5h4M17 9.5h4M17 14.5h4"/>'),
  tick: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 12.5 4 4 8-9"/></svg>',
  down: s('<path d="M12 5v14M6 13l6 6 6-6"/>'),
  right: s('<path d="M5 12h14M13 6l6 6-6 6"/>'),
  info: s('<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.01"/>'),
};

export type Fixture = 'table' | 'floor' | 'ceiling' | 'sconce' | 'bedside' | 'spot' | 'strip' | 'bulb';
const P: Record<Fixture, string> = {
  table: s('<path d="M8 4h8l3 7H5zM12 11v7M8 20h8"/>'),
  floor: s('<path d="M9 2.5h6l2 4.5H7zM12 7v13.5M8.5 21h7"/>'),
  ceiling: s('<path d="M5 3h14M12 3v4M5 15a7 7 0 0 1 14 0zM10 18.5h4"/>'),
  sconce: s('<path d="M4 5v14M4 12h5M8.5 5h7.5l2 7H6.5z"/>'),
  bedside: s('<path d="M9 2.5h6l2 4.5H7zM12 7v4M6 11h12v9.5H6zM6 15.5h12M12 13.3v.01"/>'),
  spot: s('<path d="M7.5 3h9l-2 6.5h-5zM12 12.5v8M8.6 12.2 6 19.5M15.4 12.2 18 19.5"/>'),
  strip: s('<rect x="2.5" y="8.5" width="19" height="7" rx="3.5"/><path d="M7 12h.01M10.3 12h.01M13.7 12h.01M17 12h.01" stroke-width="2.6"/>'),
  bulb: s('<path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-3.6 10.8c.7.6 1.1 1.3 1.1 2.2h5c0-.9.4-1.6 1.1-2.2A6 6 0 0 0 12 3z"/>'),
};
const ALIAS: Record<string, Fixture> = { lamp: 'table', 'table lamp': 'table', 'floor lamp': 'floor', floor_lamp: 'floor', 'bedside lamp': 'bedside' };

/** The fixture for a light: the server's icon key when it is one we draw, else a guess from the kind and name. */
export function fixtureOf(l: { icon?: string; kind?: string; name: string }): Fixture {
  const k = (l.icon ?? '').toLowerCase();
  if (k in P) return k as Fixture;
  if (ALIAS[k]) return ALIAS[k]!;
  if (l.kind === 'strip') return 'strip';
  const n = l.name;
  return /\b(strip|led)\b/i.test(n) ? 'strip' : /floor/i.test(n) ? 'floor' : /ceiling|pendant/i.test(n) ? 'ceiling' : /sconce|wall/i.test(n) ? 'sconce'
    : /bedside|night/i.test(n) ? 'bedside' : /spot|desk/i.test(n) ? 'spot' : /lamp|lantern/i.test(n) ? 'table' : 'bulb';
}
export const fixSvg = (l: { icon?: string; kind?: string; name: string }) => P[fixtureOf(l)];
