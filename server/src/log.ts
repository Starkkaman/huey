// Minimal levelled logger. Level from HUEY_LOG_LEVEL (trace|debug|info|notice|warning|error|fatal).
const LEVELS = ['trace', 'debug', 'info', 'notice', 'warning', 'error', 'fatal'] as const;
type Level = (typeof LEVELS)[number];

function threshold(): number {
  const want = (process.env.HUEY_LOG_LEVEL ?? 'info') as Level;
  const i = LEVELS.indexOf(want);
  return i < 0 ? 2 : i;
}

function at(level: Level, ...args: unknown[]) {
  if (LEVELS.indexOf(level) < threshold()) return;
  const line = `[${new Date().toISOString()}] ${level.toUpperCase()}:`;
  if (LEVELS.indexOf(level) >= 4) console.error(line, ...args);
  else console.log(line, ...args);
}

export const log = {
  debug: (...a: unknown[]) => at('debug', ...a),
  info: (...a: unknown[]) => at('info', ...a),
  warn: (...a: unknown[]) => at('warning', ...a),
  error: (...a: unknown[]) => at('error', ...a),
};
