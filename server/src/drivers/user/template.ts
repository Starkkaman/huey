// Tiny, safe `{{ var }}` templating for YAML drivers. No expressions, no code: only variable names.
// A string that is exactly one `{{ x }}` (surrounding spaces allowed) becomes x's value with its type
// (number, array, …); anything else becomes a string with each `{{ x }}` replaced by its text.
// A whole-value variable without a value is left out of its object (or becomes null inside a list).

const ANY = /\{\{(.*?)\}\}/g;
const NAME = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*$/;
const WHOLE = /^\s*\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}\s*$/;

export type Vars = Record<string, unknown>;

/** Marker for "no value": removed from objects, null in lists, "" inside text. */
const MISSING = Symbol('missing');

/**
 * Check every template in a value. Returns error texts ("path: problem"); empty when fine.
 * `known` is the set of allowed variable names.
 */
export function checkTemplates(value: unknown, known: ReadonlySet<string>, path: string): string[] {
  const errors: string[] = [];
  const walk = (v: unknown, p: string) => {
    if (typeof v === 'string') {
      for (const m of v.matchAll(ANY)) {
        const name = NAME.exec(m[1] ?? '')?.[1];
        if (!name) errors.push(`${p}: only plain variable names are allowed inside {{ }}, got "${m[0]}"`);
        else if (!known.has(name)) errors.push(`${p}: unknown variable "${name}"`);
      }
    } else if (Array.isArray(v)) {
      v.forEach((x, i) => walk(x, `${p}[${i}]`));
    } else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) walk(x, p ? `${p}.${k}` : k);
    }
  };
  walk(value, path);
  return errors;
}

/** Own properties only (never "constructor", "__proto__", …). */
function lookup(vars: Vars, name: string): unknown {
  return Object.hasOwn(vars, name) ? vars[name] : undefined;
}

function text(v: unknown): string {
  if (v === undefined || v === null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return JSON.stringify(v);
}

function renderValue(v: unknown, vars: Vars): unknown {
  if (typeof v === 'string') {
    const whole = WHOLE.exec(v);
    if (whole) {
      const x = lookup(vars, whole[1]!);
      return x === undefined || x === null ? MISSING : structuredClone(x);
    }
    return v.replace(ANY, (_, name: string) => text(lookup(vars, name.trim())));
  }
  if (Array.isArray(v)) {
    return v.map((x) => {
      const r = renderValue(x, vars);
      return r === MISSING ? null : r;
    });
  }
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      if (k === '__proto__') continue;
      const r = renderValue(x, vars);
      if (r !== MISSING) out[k] = r;
    }
    return out;
  }
  return v;
}

/** Render a (checked) template value with variables. A top-level missing whole value renders as undefined. */
export function render(value: unknown, vars: Vars): unknown {
  const r = renderValue(value, vars);
  return r === MISSING ? undefined : r;
}
