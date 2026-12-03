// Retry waits that grow with each consecutive failure, with jitter, and never give up.

const STABLE_MS = 30000;   // a success this long ago with no close resets the count

// The value read as amqplib's toFiniteNumber does (null and undefined, and a result that is not
// finite, take the default, so a numeric string works as it did in 4.2.0), and then a negative
// value, or one at or above `below`, takes the default as well.
function option(value, fallback, below = Infinity) {
  if (value == null) return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n < below ? n : fallback;
}

// The wait for attempt n (1-based). The formula is amqplib's calculateBuiltinDelay
// (lib/recovery.js, MIT), with the initial delay set so the lowest wait n is interval * 2^(n-1).
// No wait is below interval, whatever the max: a max under the interval gives the interval.
// jitter is in [0, 1).
function backoffDelay(attempt, interval, max, jitter) {
  const initial = interval / (1 - jitter);
  const base = Math.min(max / (1 + jitter), initial * 2 ** (attempt - 1));
  const part = base * jitter;
  const offset = part > 0 ? Math.random() * part * 2 - part : 0;
  return Math.max(interval, Math.round(base + offset));
}

// The consecutive failure count of a Connection or Channel. read() gives the current
// { interval, max, jitter } options, checked on each use.
class Backoff {
  #attempt = 0;
  #timer = null;
  #read;
  constructor(read) { this.#read = read; }
  // a failure: the wait before the next try
  next() {
    this.stop();
    this.#attempt += 1;
    const { interval, max, jitter } = this.#read();
    return backoffDelay(this.#attempt, option(interval, 1500) || 1500,
      option(max, 60000) || 60000, option(jitter, 0.25, 1));
  }
  // a success: the count resets once it has lasted STABLE_MS with no stop()
  succeeded() {
    this.stop();
    this.#timer = setTimeout(() => { this.#timer = null; this.#attempt = 0; }, STABLE_MS);
    this.#timer.unref?.();
  }
  // a close, a failure or a shutdown: the success did not last
  stop() {
    clearTimeout(this.#timer);
    this.#timer = null;
  }
}

module.exports = { Backoff, backoffDelay, option, STABLE_MS };
