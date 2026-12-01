// A repeating heartbeat for an MCP process that stays up for days.
//
// The startup heartbeat in mcp/index.js fires once per process (crash-loop protection).
// That is enough for hosts that open and close many times a day, but a host that runs
// for weeks (Hermes on a server) starts the MCP once and then goes silent, so the
// server's "usage collection stopped" check flags a machine that is working.
// See issue #218.
//
// The once-per-process guard is left alone: a crash loop dies long before 24 hours pass,
// so this timer never adds to it.

export const DAILY_HEARTBEAT_MS = 24 * 60 * 60 * 1000;

/**
 * Schedule `send` to run every `intervalMs` while the process stays up.
 *
 * @param {object} opts
 * @param {() => Promise<unknown>} opts.send  posts one heartbeat; errors are swallowed
 * @param {number} [opts.intervalMs]
 * @param {Record<string, string|undefined>} [opts.env]
 * @param {typeof setInterval} [opts.setIntervalImpl]
 * @returns {object|null} the timer, or null when nothing was scheduled
 */
export function startDailyHeartbeat({
  send,
  intervalMs = DAILY_HEARTBEAT_MS,
  env = process.env,
  setIntervalImpl = setInterval,
} = {}) {
  // A self-check start is a diagnostic, not a session: it must never vouch for a machine
  // (same reason sendMcpHeartbeat skips it).
  if (env.OWNMIND_PREFLIGHT === '1') return null;
  if (typeof send !== 'function') return null;

  const timer = setIntervalImpl(() => {
    Promise.resolve().then(send).catch(() => { /* best-effort, like the startup beat */ });
  }, intervalMs);
  // Never hold the host open: when Hermes or Claude Code closes the MCP, the process
  // must exit without waiting for the next beat.
  if (timer && typeof timer.unref === 'function') timer.unref();
  return timer;
}
