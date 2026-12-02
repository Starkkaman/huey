// Small DOM helpers: queries, element factory, toast, shake, long-press.
export const $ = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector<T>(s)!;
export const $$ = <T extends HTMLElement = HTMLElement>(s: string) => [...document.querySelectorAll<T>(s)];
export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, html?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html != null) e.innerHTML = html;
  return e;
}
export const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
export const capital = (s: string) => s.replace(/^./, (m) => m.toUpperCase());

let tt = 0;
export function toast(msg: string, kind: 'info' | 'error' = 'info') {
  let t = document.querySelector<HTMLElement>('.toast');
  if (!t) { t = el('div', 'toast'); t.setAttribute('role', 'status'); document.body.append(t); }
  t.textContent = msg; t.classList.toggle('err', kind === 'error'); t.classList.add('show');
  clearTimeout(tt); tt = window.setTimeout(() => t.classList.remove('show'), kind === 'error' ? 4000 : 1800);
}
export function shake(e: HTMLElement) { e.classList.remove('shake'); void e.offsetWidth; e.classList.add('shake'); }

/** Long-press: calls fn after `ms` and swallows the click that follows. */
export function longPress(e: HTMLElement, fn: () => void, ms = 500) {
  let t = 0, fired = false;
  e.addEventListener('pointerdown', (ev) => {
    if (ev.button > 0) return; fired = false; e.classList.add('lp');
    t = window.setTimeout(() => { fired = true; e.classList.remove('lp'); fn(); }, ms);
  });
  for (const n of ['pointerup', 'pointerleave', 'pointercancel']) e.addEventListener(n, () => { clearTimeout(t); e.classList.remove('lp'); });
  e.addEventListener('click', (ev) => { if (fired) { ev.stopImmediatePropagation(); ev.preventDefault(); fired = false; } }, true);
  e.addEventListener('contextmenu', (ev) => ev.preventDefault());
}
