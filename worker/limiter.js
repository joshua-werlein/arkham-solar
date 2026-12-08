// Authoritative email budget: SQLite-backed Durable Objects (AR-1).
//
// Adapted from KIL Construction's ContactRateLimiter
// (kilConstruction/workers/kilcon-contact/src/rate-limiter.js), extended to
// several rolling windows per scope.
//
// One object per name. Every request for a name, from any Cloudflare location,
// reaches the same single object, so counts are exact (unlike the per-location
// Workers Rate Limiting binding, which is only a pre-filter in app.js).
//   client:<key>  one object per client (IPv4 address or IPv6 /64)
//   global        one object for the whole site: the email send budget
// hit() runs synchronous SQLite statements with no await between reading and
// writing, so concurrent requests cannot interleave.
//
// Stored data: only timestamps of accepted sends inside the scope's longest
// window, plus the scope name. The client IP is never stored; it only selects
// the object (idFromName hashes it). An alarm wipes an object once its scope's
// longest window has passed (10 min for a client, 24 h for global).

import { DurableObject } from 'cloudflare:workers';

// Owner-tunable. The global daily cap sits below Resend's free-plan 100/day so
// abuse cannot consume the provider quota that legitimate leads depend on.
export const POLICIES = {
  client: [{ limit: 3, windowMs: 10 * 60_000 }], // 3 sends per client per rolling 10 min
  global: [
    { limit: 20, windowMs: 60 * 60_000 }, // 20 sends per rolling hour, site-wide
    { limit: 60, windowMs: 24 * 60 * 60_000 }, // 60 sends per rolling 24 h, site-wide
  ],
};

export class EmailBudgetLimiter extends DurableObject {
  /** The table, recreated after an alarm's deleteAll() in a still-running instance. */
  table() {
    const sql = this.ctx.storage.sql;
    sql.exec('CREATE TABLE IF NOT EXISTS hits (ts INTEGER NOT NULL)');
    sql.exec('CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)');
    return sql;
  }

  /** Longest window for the scope this object serves (recorded on first hit). */
  retention(sql) {
    const row = sql.exec("SELECT v FROM meta WHERE k = 'scope'").toArray()[0];
    const rules = row && POLICIES[row.v];
    return Math.max(...(rules || Object.values(POLICIES).flat()).map(r => r.windowMs));
  }

  /** Records one send for `scope`. {ok:true} | {ok:false, retryAfter} | {ok:false, error}. */
  async hit(scope) {
    const rules = POLICIES[scope];
    if (!rules) return { ok: false, error: 'unknown scope' };
    const longest = Math.max(...rules.map(r => r.windowMs));
    const sql = this.table();
    const now = Date.now();
    sql.exec('DELETE FROM hits WHERE ts <= ?', now - longest);
    for (const { limit, windowMs } of rules) {
      const { n, oldest } = sql
        .exec('SELECT COUNT(*) AS n, MIN(ts) AS oldest FROM hits WHERE ts > ?', now - windowMs)
        .one();
      if (n >= limit) {
        return { ok: false, retryAfter: Math.max(1, Math.ceil((oldest + windowMs - now) / 1000)) };
      }
    }
    sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('scope', ?)", scope);
    sql.exec('INSERT INTO hits (ts) VALUES (?)', now);
    await this.ctx.storage.setAlarm(now + longest);
    return { ok: true };
  }

  async alarm() {
    const sql = this.table();
    const now = Date.now();
    const longest = this.retention(sql);
    sql.exec('DELETE FROM hits WHERE ts <= ?', now - longest);
    const { n, newest } = sql.exec('SELECT COUNT(*) AS n, MAX(ts) AS newest FROM hits').one();
    if (n > 0) {
      await this.ctx.storage.setAlarm(newest + longest);
      return;
    }
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }
}

/**
 * The client key. IPv4: the address. IPv6: its /64 prefix, because one client
 * usually holds a whole /64 and could otherwise rotate addresses freely.
 * (Same as KIL's limiterKey.)
 */
export function limiterKey(ip) {
  const raw = String(ip || '').trim().toLowerCase();
  if (!raw.includes(':')) return `v4:${raw || 'unknown'}`;
  const [head, tail = ''] = raw.split('::');
  const h = head ? head.split(':') : [];
  const t = raw.includes('::') ? (tail ? tail.split(':') : []) : [];
  const groups = raw.includes('::') ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t] : h;
  const prefix = groups.slice(0, 4).map(g => (parseInt(g, 16) || 0).toString(16));
  return `v6:${prefix.join(':')}::/64`;
}
