// #107: a virtual setTimeout for the backoff tests. Every timer set while it is installed is
// kept with its wait (ms), so a test reads the exact waits and fires timers by hand.
function installClock(t) {
  const realSet = global.setTimeout;
  const realClear = global.clearTimeout;
  const c = { now: 0, timers: [], log: [] };
  global.setTimeout = (fn, ms) => {
    const h = {
      fn, ms, at: c.now + ms, unrefd: false,
      unref() { this.unrefd = true; return this; },
      ref() { return this; },
      hasRef() { return true; }
    };
    c.timers.push(h);
    c.log.push(h);
    return h;
  };
  global.clearTimeout = (h) => {
    const i = c.timers.indexOf(h);
    if (i >= 0) c.timers.splice(i, 1);
  };
  t.after(() => { global.setTimeout = realSet; global.clearTimeout = realClear; });
  // fires the earliest pending timer that pass() accepts; false when there is none
  c.fireNext = (pass = () => true) => {
    const due = c.timers.filter(pass).sort((a, b) => a.at - b.at)[0];
    if (!due) return false;
    c.timers.splice(c.timers.indexOf(due), 1);
    c.now = Math.max(c.now, due.at);
    due.fn();
    return true;
  };
  c.advance = (ms) => {
    const end = c.now + ms;
    for (;;) {
      const due = c.timers.filter(h => h.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      c.fireNext(h => h === due);
    }
    c.now = end;
  };
  return c;
}

const turns = async (n = 5) => {
  for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r));
};

// a small seeded PRNG (mulberry32), for Math.random
function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let x = a;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

module.exports = { installClock, turns, seeded };
