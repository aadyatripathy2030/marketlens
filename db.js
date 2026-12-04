// Data + auth layer for ChartGauge accounts.
// Uses Postgres when DATABASE_URL is set (persistent), else an in-memory store
// (works for a demo but resets on restart — fine until a real DB is attached).
const crypto = require('crypto');
const zlib = require('zlib');

const DATABASE_URL = (process.env.DATABASE_URL || '').trim();
const DAY = 86400000;
const SESSION_TTL = 30 * DAY;

let pool = null;
let mode = 'memory';
let lastErr = null;
const mem = { users: new Map(), byEmail: new Map(), sessions: new Map(), watch: new Map(),
  alerts: new Map(), usage: new Map(), preds: new Map(), etokens: new Map(), codes: new Map(),
  paper: new Map(), pos: new Map(), fills: new Map(), payouts: new Map(), ledger: [], settings: new Map(),
  marks: [], feedback: [], once: new Set() };

// Render's INTERNAL Postgres host has no dot (e.g. dpg-xxxx-a) and speaks plain
// TCP; hosted/external hosts (Neon, Render external) are dotted and need SSL.
function sslFor(url) {
  const host = (url.match(/@([^/:?]+)/) || [])[1] || '';
  if (!host || /^localhost$/i.test(host) || /^127\./.test(host) || !host.includes('.')) return false;
  return { rejectUnauthorized: false };
}

async function init() {
  if (DATABASE_URL) {
    try {
      const { Pool } = require('pg');
      // Timeouts, so a slow or unreachable database fails a request in
      // seconds instead of holding it (and a pool slot) open forever.
      // statement_timeout is enforced by Postgres itself; query_timeout is
      // the client-side backstop for when the server never answers.
      const ms = (name, def) => { const n = parseInt(process.env[name], 10); return n > 0 ? n : def; };
      pool = new Pool({
        connectionString: DATABASE_URL, ssl: sslFor(DATABASE_URL),
        connectionTimeoutMillis: ms('PG_CONNECT_TIMEOUT_MS', 5000),
        statement_timeout: ms('PG_STATEMENT_TIMEOUT_MS', 10000),
        query_timeout: ms('PG_QUERY_TIMEOUT_MS', 12000),
      });
      // An idle client dropped by the server emits 'error' on the pool; with
      // no listener that is an uncaught exception and the whole site restarts.
      // The pool replaces the client by itself, so it is only recorded.
      pool.on('error', (e) => { lastErr = e.message; console.error('postgres pool error:', e.message); });
      await pool.query(`CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, pw TEXT NOT NULL,
        plan TEXT NOT NULL DEFAULT 'free', created BIGINT NOT NULL)`);
      await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS stripe_customer TEXT');
      await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS stripe_sub TEXT');
      // Google's subject id. Stable for the life of the account and never
      // reused, unlike an email address, so it is what a Google login is
      // matched on once the two are linked.
      await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS google_id TEXT');
      // Whether the address has been confirmed by a link sent to it. Accounts
      // that predate confirmation default to TRUE; a new password account is
      // inserted FALSE and flips when its link is opened.
      await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT TRUE');
      await pool.query(`CREATE TABLE IF NOT EXISTS email_tokens (
        hash TEXT PRIMARY KEY, uid TEXT NOT NULL, expires BIGINT NOT NULL)`);
      // What the token is for: 'verify' (confirm the address) or 'payout' (the
      // link in the affiliate email). Checked on use, so one kind is never
      // accepted as the other.
      await pool.query("ALTER TABLE email_tokens ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'verify'");
      // Affiliate programme. affiliate_code is what goes in the member's
      // referral link (?ref=CODE); referred_by on another account is the code
      // it signed up through. Neither is a secret.
      await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS affiliate_code TEXT');
      await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS affiliate_since BIGINT');
      await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS referred_by TEXT');
      // When the account holder confirmed they are 18 or older. Null on
      // accounts made before sign-up asked; they are asked once on next visit.
      await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS adult_at BIGINT');
      await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS users_affiliate_code_idx ON users (affiliate_code) WHERE affiliate_code IS NOT NULL');
      // How each affiliate asked to be paid. The form fields are stored only as
      // `enc`, which the server encrypts with a key held outside this database;
      // method, holder and last4 are the summary the admin table shows.
      await pool.query(`CREATE TABLE IF NOT EXISTS payouts (
        uid TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        method TEXT NOT NULL, holder TEXT NOT NULL, last4 TEXT NOT NULL,
        enc TEXT NOT NULL, updated BIGINT NOT NULL)`);
      // When saved details were last REPLACED (null if only ever entered once),
      // so a payment to freshly changed details can be held.
      await pool.query('ALTER TABLE payouts ADD COLUMN IF NOT EXISTS changed BIGINT');
      // What each affiliate has earned and been paid, one row per event, in
      // cents. kind is commission (a referred account paid), refund (some of
      // that went back) or payout (the operator sent money; negative). The
      // balance is the plain sum. stripe_ref is the Stripe object the row came
      // from and is unique, so a webhook and the daily sync can both report
      // the same invoice without counting it twice. group_ref ties a refund to
      // the invoice whose commission it reverses.
      await pool.query(`CREATE TABLE IF NOT EXISTS affiliate_ledger (
        id TEXT PRIMARY KEY, aff_uid TEXT NOT NULL, ref_uid TEXT, kind TEXT NOT NULL,
        amount INTEGER NOT NULL, currency TEXT NOT NULL DEFAULT 'usd',
        stripe_ref TEXT UNIQUE, group_ref TEXT, note TEXT, ts BIGINT NOT NULL)`);
      await pool.query('CREATE INDEX IF NOT EXISTS affiliate_ledger_aff_idx ON affiliate_ledger (aff_uid, ts DESC)');
      // Small named values the server must remember across restarts, such as
      // which month the automatic payout run last covered.
      await pool.query('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT, updated BIGINT NOT NULL)');
      // Price series fetched from the market-data provider, gzipped (Dec 3
      // 2026). Kept so a restart does not have to buy them again.
      await pool.query('CREATE TABLE IF NOT EXISTS price_cache (key TEXT PRIMARY KEY, at BIGINT NOT NULL, body BYTEA NOT NULL)');
      // When a referred account first paid: the commission window runs from it.
      await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS first_paid BIGINT');
      // Stripe Connect, for affiliates who set up payouts on Stripe's page:
      // their connected account id, whether Stripe will accept transfers to
      // it yet (pending | review | ready), the last four of the bank Stripe
      // holds for it, and when that was last checked.
      await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS stripe_account TEXT');
      await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS connect_status TEXT');
      await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS connect_last4 TEXT');
      await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS connect_checked BIGINT');
      // A sign-in that is waiting for its emailed code. One row per attempt;
      // gone once the code is entered, used up, or expired.
      await pool.query(`CREATE TABLE IF NOT EXISTS login_codes (
        id TEXT PRIMARY KEY, uid TEXT NOT NULL, hash TEXT NOT NULL, expires BIGINT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0)`);
      // Streak, counted in trading days. streak_day is the market day the run
      // was last extended to, so a second visit the same day is a no-op and a
      // weekend cannot advance or break it.
      await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS streak_count INTEGER NOT NULL DEFAULT 0');
      await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS streak_best INTEGER NOT NULL DEFAULT 0');
      await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS streak_day TEXT');
      // Streak saver. streak_lost is a run that broke by exactly one missed
      // session, recoverable on streak_lost_day by finishing a lesson;
      // streak_repair_at limits that to once a week. streak_mail turns the
      // reminder emails off; streak_nudge is the last one sent (kind:day), so
      // a restart or a second instance cannot send the same one twice.
      await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS streak_lost INTEGER');
      await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS streak_lost_day TEXT');
      await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS streak_repair_at BIGINT');
      await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS streak_mail BOOLEAN NOT NULL DEFAULT TRUE');
      await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS streak_nudge TEXT');
      // A paused subscription: Pro is off from pause_from (the end of the
      // period already paid for) until pause_until, when billing resumes.
      // Both null when not paused. Mirrors pause_collection on Stripe.
      await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS pause_from BIGINT');
      await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS pause_until BIGINT');

      // Risk limits the user sets, applied to paper trades and shown against
      // real positions. Percentages of account value.
      await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS risk_max_position INTEGER NOT NULL DEFAULT 20');
      await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS risk_per_trade INTEGER NOT NULL DEFAULT 2');

      // Paper trading. Cash and positions are separate rows so a position can
      // be closed without rewriting the account, and every fill is kept in
      // paper_trades so the history survives a position being flattened.
      await pool.query(`CREATE TABLE IF NOT EXISTS paper_accounts (
        uid TEXT PRIMARY KEY, cash DOUBLE PRECISION NOT NULL,
        start_balance DOUBLE PRECISION NOT NULL, created BIGINT NOT NULL)`);
      await pool.query(`CREATE TABLE IF NOT EXISTS paper_positions (
        uid TEXT NOT NULL, symbol TEXT NOT NULL,
        qty DOUBLE PRECISION NOT NULL, avg_price DOUBLE PRECISION NOT NULL,
        opened BIGINT NOT NULL, PRIMARY KEY (uid, symbol))`);
      await pool.query(`CREATE TABLE IF NOT EXISTS paper_trades (
        id TEXT PRIMARY KEY, uid TEXT NOT NULL, symbol TEXT NOT NULL,
        side TEXT NOT NULL, qty DOUBLE PRECISION NOT NULL,
        price DOUBLE PRECISION NOT NULL, realized DOUBLE PRECISION,
        ts BIGINT NOT NULL)`);
      await pool.query('CREATE INDEX IF NOT EXISTS paper_trades_uid_idx ON paper_trades (uid, ts DESC)');
      await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS users_google_id_idx ON users (google_id) WHERE google_id IS NOT NULL');
      await pool.query(`CREATE TABLE IF NOT EXISTS sessions (
        token TEXT PRIMARY KEY, uid TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires BIGINT NOT NULL)`);
      await pool.query(`CREATE TABLE IF NOT EXISTS watchlist (
        uid TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, symbol TEXT NOT NULL, created BIGINT NOT NULL,
        PRIMARY KEY (uid, symbol))`);
      // A watched symbol can carry the price it was added at and the levels
      // the user set on it. Nullable: an entry only exists if a price was
      // available, and levels only once they are drawn.
      await pool.query('ALTER TABLE watchlist ADD COLUMN IF NOT EXISTS entry DOUBLE PRECISION');
      await pool.query('ALTER TABLE watchlist ADD COLUMN IF NOT EXISTS stop DOUBLE PRECISION');
      await pool.query('ALTER TABLE watchlist ADD COLUMN IF NOT EXISTS target DOUBLE PRECISION');
      await pool.query(`CREATE TABLE IF NOT EXISTS alerts (
        id TEXT PRIMARY KEY, uid TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        symbol TEXT NOT NULL, direction TEXT NOT NULL, target DOUBLE PRECISION NOT NULL,
        created BIGINT NOT NULL, triggered BIGINT NOT NULL DEFAULT 0)`);
      // Every reading the site has shown, and what happened next. One row per
      // symbol per day: a score computed from daily bars cannot change until
      // the next daily close, so recording each view would only duplicate.
      await pool.query(`CREATE TABLE IF NOT EXISTS predictions (
        id TEXT PRIMARY KEY, symbol TEXT NOT NULL, day TEXT NOT NULL,
        score INTEGER NOT NULL, label TEXT NOT NULL, price DOUBLE PRECISION NOT NULL,
        created BIGINT NOT NULL,
        out_price DOUBLE PRECISION, out_day TEXT, ret DOUBLE PRECISION, graded BIGINT)`);
      await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS predictions_sym_day ON predictions (symbol, day)');
      await pool.query('CREATE INDEX IF NOT EXISTS predictions_ungraded ON predictions (symbol) WHERE graded IS NULL');
      // Added Nov 2026 for the public record: the stated chance of being
      // higher (prob, out of 100) and the base rate it was set against, and
      // the 80% range for the grading horizon, all written before the outcome.
      await pool.query('ALTER TABLE predictions ADD COLUMN IF NOT EXISTS prob INTEGER');
      await pool.query('ALTER TABLE predictions ADD COLUMN IF NOT EXISTS base_prob INTEGER');
      await pool.query('ALTER TABLE predictions ADD COLUMN IF NOT EXISTS band_lo DOUBLE PRECISION');
      await pool.query('ALTER TABLE predictions ADD COLUMN IF NOT EXISTS band_hi DOUBLE PRECISION');
      // Added Nov 2026: the same reading checked on the next trading day, for
      // day traders. Its own chance and range (next day) are written with the
      // reading; readings from before then are checked for direction only.
      for (const col of ['prob1 INTEGER', 'base1 INTEGER', 'lo1 DOUBLE PRECISION', 'hi1 DOUBLE PRECISION',
        'out1 DOUBLE PRECISION', 'out1_day TEXT', 'ret1 DOUBLE PRECISION', 'graded1 BIGINT'])
        await pool.query(`ALTER TABLE predictions ADD COLUMN IF NOT EXISTS ${col}`);
      await pool.query('CREATE INDEX IF NOT EXISTS predictions_ungraded1 ON predictions (symbol) WHERE graded1 IS NULL');
      // Added Nov 23 2026: the everything-weighed reading (news, earnings,
      // options, macro and the rest, not just the chart), written beside the
      // chart reading of the same day so the two can be scored on the very
      // same days. Day-trading readings are graded next day, long-term ones
      // at the 20-day horizon; w_model names the model that made them.
      for (const col of ['wd_lean TEXT', 'wd_gauge INTEGER', 'wl_lean TEXT', 'wl_gauge INTEGER', 'w_model TEXT'])
        await pool.query(`ALTER TABLE predictions ADD COLUMN IF NOT EXISTS ${col}`);
      // Lookups the webhook, the affiliate pages and the purge make by
      // something other than the primary key.
      for (const ix of [
        'CREATE INDEX IF NOT EXISTS users_stripe_customer_idx ON users (stripe_customer) WHERE stripe_customer IS NOT NULL',
        'CREATE INDEX IF NOT EXISTS users_stripe_sub_idx ON users (stripe_sub) WHERE stripe_sub IS NOT NULL',
        'CREATE INDEX IF NOT EXISTS users_referred_by_idx ON users (referred_by) WHERE referred_by IS NOT NULL',
        'CREATE INDEX IF NOT EXISTS sessions_uid_idx ON sessions (uid)',
        'CREATE INDEX IF NOT EXISTS sessions_expires_idx ON sessions (expires)',
        'CREATE INDEX IF NOT EXISTS email_tokens_uid_idx ON email_tokens (uid)',
        'CREATE INDEX IF NOT EXISTS affiliate_ledger_group_idx ON affiliate_ledger (group_ref, kind)',
      ]) await pool.query(ix);
      // The record stores the reading's display name, and those names changed
      // from bullish/bearish to buy/sell. The bands and thresholds did not move
      // -- "Very bullish" and "Strong buy" are the same 72-and-above band -- so
      // the stored names are brought along rather than left to show up as extra
      // rows on the accuracy page beside their own renamed selves. Idempotent,
      // so it is harmless on every boot after the first.
      // Then from buy/sell to lean words, in October 2026, for the same
      // reason in the other direction: the buy/sell words belong to the
      // measured signal alone now.
      for (const [was, now] of [['Very bullish', 'Strong buy'], ['Bullish', 'Buy'],
                                ['Bearish', 'Sell'], ['Very bearish', 'Strong sell'],
                                ['Strong buy', 'Strongly up'], ['Buy', 'Leans up'],
                                ['Sell', 'Leans down'], ['Strong sell', 'Strongly down']]) {
        await pool.query('UPDATE predictions SET label=$2 WHERE label=$1', [was, now]);
      }
      // Free-trial abuse checks (Nov 2026). Each row says "this signal was seen
      // on this account at this event". The signal is a keyed hash (HMAC), never
      // the raw IP, device id or email, and the row has no foreign key: it
      // outlives the account on purpose, so deleting an account and signing up
      // again does not reset the trial. Purged after about 13 months.
      await pool.query(`CREATE TABLE IF NOT EXISTS risk_marks (
        kind TEXT NOT NULL, h TEXT NOT NULL, uid TEXT NOT NULL, ev TEXT NOT NULL, ts BIGINT NOT NULL)`);
      await pool.query('CREATE INDEX IF NOT EXISTS risk_marks_lookup ON risk_marks (kind, h, ev, ts)');
      await pool.query('CREATE INDEX IF NOT EXISTS risk_marks_ts ON risk_marks (ts)');
      await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS trial_risk INTEGER');
      await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS trial_risk_why TEXT');
      await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS trial_risk_at BIGINT');
      await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS trial_sig TEXT');
      // Feedback from the prompt after a few readings. may_quote is false
      // unless the person ticked the box; quote_name is what they asked to be
      // shown as, if anything.
      await pool.query(`CREATE TABLE IF NOT EXISTS feedback (
        id SERIAL PRIMARY KEY, uid TEXT NOT NULL, rating INTEGER, body TEXT NOT NULL,
        may_quote BOOLEAN NOT NULL DEFAULT FALSE, quote_name TEXT, symbol TEXT, created BIGINT NOT NULL)`);
      await pool.query(`CREATE TABLE IF NOT EXISTS usage_daily (
        k TEXT NOT NULL, kind TEXT NOT NULL, day TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (k, kind, day))`);
      // One row per thing that must happen at most once, such as a reminder
      // email that two different triggers could both send.
      await pool.query(`CREATE TABLE IF NOT EXISTS sent_once (k TEXT PRIMARY KEY, at BIGINT NOT NULL)`);
      mode = 'postgres';
    } catch (e) {
      lastErr = e.message;
      console.error('DB init failed — falling back to in-memory:', e.message);
      // Closed, so a retry can open a fresh one without leaking the old.
      if (pool) { pool.end().catch(() => {}); pool = null; }
      mode = 'memory';
    }
  }
  return mode;
}
const storeMode = () => mode;
const hasUrl = () => !!DATABASE_URL;
const lastError = () => lastErr;

// ---- password hashing (built-in scrypt, no deps) ----
// Async scrypt runs on libuv's thread pool; scryptSync held the one event
// loop for ~30ms per sign-in, pausing every other request and live stream.
// Same parameters and stored format as before, so existing hashes still match.
const scryptAsync = (pw, salt) => new Promise((resolve, reject) =>
  crypto.scrypt(pw, salt, 64, (e, k) => e ? reject(e) : resolve(k)));
function hashPwSync(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(pw, salt, 64).toString('hex');
}
async function hashPw(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + (await scryptAsync(String(pw), salt)).toString('hex');
}
async function verifyPw(pw, stored) {
  // A Google-only account has no password hash. Nothing can match it, so a
  // password attempt on such an account must fail rather than throw.
  const [salt, hash] = String(stored || '').split(':');
  if (!salt || !hash) return false;
  const h = (await scryptAsync(String(pw), salt)).toString('hex');
  const a = Buffer.from(h), b = Buffer.from(hash);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Hashed once at load, so a login for an address with no account can spend
// the same scrypt time as a real one and not reveal which addresses exist.
const DUMMY_PW = hashPwSync(crypto.randomBytes(12).toString('hex'));

const pub = (u) => u && { id: u.id, email: u.email, plan: u.plan, verified: u.email_verified !== false,
  pause_from: u.pause_from != null ? Number(u.pause_from) : null, pause_until: u.pause_until != null ? Number(u.pause_until) : null };

// ---- risk limits ----
const RISK_DEFAULTS = { maxPosition: 20, perTrade: 2 };
async function getRisk(uid) {
  const u = await getUserById(uid);
  if (!u) return { ...RISK_DEFAULTS };
  return {
    maxPosition: Number.isFinite(u.risk_max_position) ? u.risk_max_position : RISK_DEFAULTS.maxPosition,
    perTrade: Number.isFinite(u.risk_per_trade) ? u.risk_per_trade : RISK_DEFAULTS.perTrade,
  };
}
async function saveRisk(uid, maxPosition, perTrade) {
  if (mode === 'postgres') {
    await pool.query('UPDATE users SET risk_max_position=$2, risk_per_trade=$3 WHERE id=$1', [uid, maxPosition, perTrade]);
  } else {
    const u = mem.users.get(uid);
    if (u) { u.risk_max_position = maxPosition; u.risk_per_trade = perTrade; }
  }
}

// ---- paper trading ----
async function getPaper(uid) {
  if (mode === 'postgres') {
    const r = await pool.query('SELECT cash, start_balance, created FROM paper_accounts WHERE uid=$1', [uid]);
    if (!r.rows[0]) return null;
    return { cash: Number(r.rows[0].cash), startBalance: Number(r.rows[0].start_balance), created: Number(r.rows[0].created) };
  }
  return mem.paper.get(uid) || null;
}
async function openPaper(uid, startBalance) {
  const rec = { cash: startBalance, startBalance, created: Date.now() };
  if (mode === 'postgres') {
    await pool.query(`INSERT INTO paper_accounts (uid, cash, start_balance, created) VALUES ($1,$2,$3,$4)
      ON CONFLICT (uid) DO UPDATE SET cash=$2, start_balance=$3, created=$4`,
      [uid, rec.cash, rec.startBalance, rec.created]);
    await pool.query('DELETE FROM paper_positions WHERE uid=$1', [uid]);
    await pool.query('DELETE FROM paper_trades WHERE uid=$1', [uid]);
  } else {
    mem.paper.set(uid, rec); mem.pos.set(uid, new Map()); mem.fills.set(uid, []);
  }
  return rec;
}
async function clearPaper(uid) {
  if (mode === 'postgres') {
    await pool.query('DELETE FROM paper_positions WHERE uid=$1', [uid]);
    await pool.query('DELETE FROM paper_trades WHERE uid=$1', [uid]);
    await pool.query('DELETE FROM paper_accounts WHERE uid=$1', [uid]);
  } else {
    mem.paper.delete(uid); mem.pos.delete(uid); mem.fills.delete(uid);
  mem.feedback = mem.feedback.filter(f => f.uid !== uid);
  }
}
async function setCash(uid, cash) {
  if (mode === 'postgres') await pool.query('UPDATE paper_accounts SET cash=$2 WHERE uid=$1', [uid, cash]);
  else { const a = mem.paper.get(uid); if (a) a.cash = cash; }
}
async function listPositions(uid) {
  if (mode === 'postgres') {
    const r = await pool.query('SELECT symbol, qty, avg_price, opened FROM paper_positions WHERE uid=$1 ORDER BY opened', [uid]);
    return r.rows.map(x => ({ symbol: x.symbol, qty: Number(x.qty), avgPrice: Number(x.avg_price), opened: Number(x.opened) }));
  }
  return [...(mem.pos.get(uid) || new Map()).values()];
}
async function savePosition(uid, p) {
  if (mode === 'postgres') {
    await pool.query(`INSERT INTO paper_positions (uid, symbol, qty, avg_price, opened) VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT (uid, symbol) DO UPDATE SET qty=$3, avg_price=$4`, [uid, p.symbol, p.qty, p.avgPrice, p.opened]);
  } else {
    if (!mem.pos.has(uid)) mem.pos.set(uid, new Map());
    mem.pos.get(uid).set(p.symbol, p);
  }
}
async function dropPosition(uid, symbol) {
  if (mode === 'postgres') await pool.query('DELETE FROM paper_positions WHERE uid=$1 AND symbol=$2', [uid, symbol]);
  else if (mem.pos.has(uid)) mem.pos.get(uid).delete(symbol);
}
async function addFill(uid, f) {
  const row = { id: crypto.randomUUID(), uid, ...f, ts: Date.now() };
  if (mode === 'postgres') {
    await pool.query('INSERT INTO paper_trades (id, uid, symbol, side, qty, price, realized, ts) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
      [row.id, uid, row.symbol, row.side, row.qty, row.price, row.realized == null ? null : row.realized, row.ts]);
  } else {
    if (!mem.fills.has(uid)) mem.fills.set(uid, []);
    mem.fills.get(uid).unshift(row);
  }
  return row;
}
async function listFills(uid, limit) {
  limit = Math.min(200, Math.max(1, limit || 50));
  if (mode === 'postgres') {
    const r = await pool.query('SELECT symbol, side, qty, price, realized, ts FROM paper_trades WHERE uid=$1 ORDER BY ts DESC LIMIT $2', [uid, limit]);
    return r.rows.map(x => ({ symbol: x.symbol, side: x.side, qty: Number(x.qty), price: Number(x.price),
      realized: x.realized == null ? null : Number(x.realized), ts: Number(x.ts) }));
  }
  return (mem.fills.get(uid) || []).slice(0, limit);
}

// ---- streak ----
async function getStreak(uid) {
  const u = await getUserById(uid);
  if (!u) return null;
  return { count: u.streak_count || 0, best: u.streak_best || 0, day: u.streak_day || null,
    lost: u.streak_lost || 0, lostDay: u.streak_lost_day || null, repairAt: Number(u.streak_repair_at) || 0,
    mail: u.streak_mail !== false };
}
// extra: { lost, lostDay, repairAt } when the saver's fields change too.
async function saveStreak(uid, count, best, day, extra) {
  const x = extra || null;
  if (mode === 'postgres') {
    if (x) await pool.query('UPDATE users SET streak_count=$2, streak_best=$3, streak_day=$4, streak_lost=$5, streak_lost_day=$6, streak_repair_at=COALESCE($7, streak_repair_at) WHERE id=$1',
      [uid, count, best, day, x.lost || null, x.lostDay || null, x.repairAt || null]);
    else await pool.query('UPDATE users SET streak_count=$2, streak_best=$3, streak_day=$4 WHERE id=$1', [uid, count, best, day]);
  } else {
    const u = mem.users.get(uid);
    if (u) {
      u.streak_count = count; u.streak_best = best; u.streak_day = day;
      if (x) { u.streak_lost = x.lost || null; u.streak_lost_day = x.lostDay || null; if (x.repairAt) u.streak_repair_at = x.repairAt; }
    }
  }
}
async function setStreakMail(uid, on) {
  if (mode === 'postgres') { await pool.query('UPDATE users SET streak_mail=$2 WHERE id=$1', [uid, !!on]); return; }
  const u = mem.users.get(uid); if (u) u.streak_mail = !!on;
}
// Accounts whose run was last extended on one of the given days, with
// reminders on and a confirmed address. Two sessions or more: a one-day
// "streak" is not worth an email.
async function streakCandidates(days, limit) {
  if (mode === 'postgres') {
    const r = await pool.query(`SELECT id, email, streak_count, streak_best, streak_day, streak_repair_at, streak_nudge FROM users
      WHERE streak_day = ANY($1) AND streak_count >= 2 AND streak_mail AND email_verified ORDER BY streak_count DESC LIMIT $2`, [days, limit]);
    return r.rows;
  }
  return [...mem.users.values()].filter(u => days.includes(u.streak_day) && (u.streak_count || 0) >= 2 && u.streak_mail !== false && u.email_verified !== false)
    .sort((a, b) => b.streak_count - a.streak_count).slice(0, limit);
}
// Claims a reminder before it is sent: true only for the first caller with
// this key, so the same email never goes out twice.
async function claimStreakNudge(uid, key) {
  if (mode === 'postgres') {
    const r = await pool.query('UPDATE users SET streak_nudge=$2 WHERE id=$1 AND streak_nudge IS DISTINCT FROM $2 RETURNING id', [uid, key]);
    return r.rowCount > 0;
  }
  const u = mem.users.get(uid); if (!u || u.streak_nudge === key) return false;
  u.streak_nudge = key; return true;
}

// ---- Google-linked accounts ----
// Three cases, in order: a returning Google user (match on google_id), someone
// whose email already has a password account (link the two), and a new user.
async function getUserByGoogleId(gid) {
  if (!gid) return null;
  if (mode === 'postgres') {
    const r = await pool.query('SELECT * FROM users WHERE google_id=$1', [String(gid)]);
    return r.rows[0] || null;
  }
  for (const u of mem.users.values()) if (u.google_id === String(gid)) return u;
  return null;
}

// Google has confirmed the address by the time this runs, so a password
// account that was never confirmed becomes confirmed here.
// A password set on an account that was never confirmed was chosen by
// whoever typed the address, not necessarily its owner, so it is cleared
// here. Returns true when the account was unconfirmed until now, so the
// caller can end that account's sessions too.
async function linkGoogleId(uid, gid) {
  if (mode === 'postgres') {
    const r = await pool.query(`UPDATE users u SET google_id=$1, email_verified=TRUE,
        pw = CASE WHEN prev.email_verified THEN u.pw ELSE '' END
      FROM users prev WHERE u.id=$2 AND prev.id=$2 RETURNING prev.email_verified AS was`, [String(gid), uid]);
    return !!(r.rows[0] && r.rows[0].was === false);
  }
  const u = mem.users.get(uid); if (!u) return false;
  const was = u.email_verified === false;
  u.google_id = String(gid); u.email_verified = true;
  if (was) u.pw = '';
  return was;
}

// Created with no password: the only way in is Google until one is set.
async function createGoogleUser(email, gid) {
  email = String(email).toLowerCase().trim();
  const id = crypto.randomUUID();
  const rec = { id, email, pw: '', google_id: String(gid), plan: 'free', created: Date.now(), email_verified: true };
  rec.adult_at = rec.created;   // only reached from the sign-up form's 18+ box
  if (mode === 'postgres') {
    try {
      await pool.query('INSERT INTO users (id, email, pw, plan, created, google_id, email_verified, adult_at) VALUES ($1,$2,$3,$4,$5,$6,TRUE,$5)',
        [id, email, '', 'free', rec.created, String(gid)]);
    } catch (e) { if (/duplicate|unique/i.test(e.message)) throw new Error('EMAIL_TAKEN'); throw e; }
  } else {
    if (mem.byEmail.has(email)) throw new Error('EMAIL_TAKEN');
    mem.users.set(id, rec); mem.byEmail.set(email, rec);
  }
  return rec;
}

// ---- users ----
// `verified` is true only when there is no way to send a confirmation link,
// in which case the account is usable at once.
async function createUser(email, pw, verified) {
  email = String(email).toLowerCase().trim();
  const id = crypto.randomUUID();
  const rec = { id, email, pw: await hashPw(pw), plan: 'free', created: Date.now(), email_verified: !!verified };
  rec.adult_at = rec.created;   // sign-up refuses to get here without the 18+ box
  if (mode === 'postgres') {
    try {
      await pool.query('INSERT INTO users (id, email, pw, plan, created, email_verified, adult_at) VALUES ($1,$2,$3,$4,$5,$6,$5)', [id, email, rec.pw, 'free', rec.created, !!verified]);
    } catch (e) { if (/duplicate|unique/i.test(e.message)) throw new Error('EMAIL_TAKEN'); throw e; }
  } else {
    if (mem.byEmail.has(email)) throw new Error('EMAIL_TAKEN');
    mem.users.set(id, rec); mem.byEmail.set(email, rec);
  }
  return pub(rec);
}
async function confirmAdult(uid) {
  const now = Date.now();
  if (mode === 'postgres') { await pool.query('UPDATE users SET adult_at=$2 WHERE id=$1 AND adult_at IS NULL', [uid, now]); return; }
  const u = mem.users.get(uid); if (u && !u.adult_at) u.adult_at = now;
}
async function getUserByEmail(email) {
  email = String(email).toLowerCase().trim();
  if (mode === 'postgres') { const r = await pool.query('SELECT * FROM users WHERE email=$1', [email]); return r.rows[0] || null; }
  return mem.byEmail.get(email) || null;
}
async function getUserById(id) {
  if (mode === 'postgres') { const r = await pool.query('SELECT * FROM users WHERE id=$1', [id]); return r.rows[0] || null; }
  return mem.users.get(id) || null;
}

// ---- email confirmation ----
const VERIFY_TTL = 24 * 60 * 60 * 1000;
const tokenHash = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
// The raw token goes in the link; only its hash is stored, so a copy of the
// database does not contain working links.
// kind defaults to the confirmation link; 'payout' is the link in the
// affiliate email, which lives longer and is checked rather than spent when
// the page is opened.
async function createVerifyToken(uid, kind, ttl) {
  kind = kind || 'verify';
  const raw = crypto.randomBytes(32).toString('hex');
  const rec = { hash: tokenHash(raw), uid, kind, expires: Date.now() + (ttl || VERIFY_TTL) };
  if (mode === 'postgres') await pool.query('INSERT INTO email_tokens (hash, uid, expires, kind) VALUES ($1,$2,$3,$4)', [rec.hash, uid, rec.expires, kind]);
  else mem.etokens.set(rec.hash, rec);
  return raw;
}
// Single use: the row goes whether or not it was still valid.
async function consumeVerifyToken(raw, kind) {
  if (!raw) return null;
  kind = kind || 'verify';
  const h = tokenHash(raw);
  let rec;
  if (mode === 'postgres') {
    const r = await pool.query('DELETE FROM email_tokens WHERE hash=$1 AND kind=$2 RETURNING uid, expires', [h, kind]);
    rec = r.rows[0];
  } else { rec = mem.etokens.get(h); if (rec && (rec.kind || 'verify') !== kind) rec = null; else mem.etokens.delete(h); }
  if (!rec || Number(rec.expires) < Date.now()) return null;
  return rec.uid;
}
// Looks without spending, so the page a link opens can be refreshed.
async function peekToken(raw, kind) {
  if (!raw) return null;
  kind = kind || 'verify';
  const h = tokenHash(raw);
  let rec;
  if (mode === 'postgres') {
    const r = await pool.query('SELECT uid, expires FROM email_tokens WHERE hash=$1 AND kind=$2', [h, kind]);
    rec = r.rows[0];
  } else { rec = mem.etokens.get(h); if (rec && (rec.kind || 'verify') !== kind) rec = null; }
  if (!rec || Number(rec.expires) < Date.now()) return null;
  return rec.uid;
}
async function deleteTokens(uid, kind) {
  if (mode === 'postgres') return void await pool.query('DELETE FROM email_tokens WHERE uid=$1 AND kind=$2', [uid, kind]);
  for (const [h, t] of mem.etokens) if (t.uid === uid && (t.kind || 'verify') === kind) mem.etokens.delete(h);
}
async function markVerified(uid) {
  if (mode === 'postgres') {
    await pool.query('UPDATE users SET email_verified=TRUE WHERE id=$1', [uid]);
    await pool.query("DELETE FROM email_tokens WHERE uid=$1 AND kind='verify'", [uid]);
    return;
  }
  const u = mem.users.get(uid); if (u) u.email_verified = true;
  for (const [h, t] of mem.etokens) if (t.uid === uid && (t.kind || 'verify') === 'verify') mem.etokens.delete(h);
}
// For a sign-up over an address that is registered but never confirmed: the
// new password replaces the old, so whoever can open the inbox ends up with
// the account rather than whoever typed the address first.
// Only while the address is still unconfirmed: a confirm landing between the
// caller's read and this write must not have its password replaced. Returns
// false when the account had been confirmed in the meantime.
async function setPassword(uid, pw) {
  const hashed = await hashPw(pw);
  if (mode === 'postgres') {
    const r = await pool.query('UPDATE users SET pw=$1 WHERE id=$2 AND email_verified=FALSE RETURNING id', [hashed, uid]);
    return r.rowCount > 0;
  }
  const u = mem.users.get(uid); if (!u || u.email_verified !== false) return false;
  u.pw = hashed; return true;
}

// ---- Serialising work on one key ----
// Check-then-act sequences that await other services in between (Stripe,
// price feeds) run one at a time per key. In Postgres the lock is an advisory
// lock, so it also holds across instances (deploy overlap); in memory it is a
// promise chain. The lock is held on its own client and released in finally.
const memLocks = new Map();
// Each held lock occupies a pool client while its work needs others, so at
// most LOCK_SLOTS are held at once; the rest queue here rather than drain the
// pool (10 clients) and stall every request.
const LOCK_SLOTS = 4;
let lockHeld = 0; const lockQueue = [];
async function lockSlot() {
  if (lockHeld < LOCK_SLOTS) { lockHeld++; return; }
  await new Promise(r => lockQueue.push(r));   // the slot is handed over, not re-counted
}
function lockSlotFree() { const next = lockQueue.shift(); if (next) next(); else lockHeld--; }
async function withLock(key, fn) {
  if (mode === 'postgres') {
    await lockSlot();
    try { return await withPgLock(key, fn); } finally { lockSlotFree(); }
  }
  return withMemLock(key, fn);
}
async function withPgLock(key, fn) {
  {
    const c = await pool.connect();
    try {
      await c.query('SELECT pg_advisory_lock(hashtext($1))', [key]);
      try { return await fn(); }
      finally { await c.query('SELECT pg_advisory_unlock(hashtext($1))', [key]).catch(() => {}); }
    } finally { c.release(); }
  }
}
async function withMemLock(key, fn) {
  const prev = memLocks.get(key) || Promise.resolve();
  let done; const mine = new Promise(r => { done = r; });
  const tail = prev.then(() => mine);
  memLocks.set(key, tail);
  await prev;
  try { return await fn(); }
  finally { done(); if (memLocks.get(key) === tail) memLocks.delete(key); }
}

// ---- sign-in codes ----
// Six digits is little entropy, so the protection is the attempt limit, not
// the hash: five wrong guesses end the attempt and ten minutes expire it.
const CODE_TTL = 10 * 60 * 1000, CODE_MAX_ATTEMPTS = 5;
async function createLoginCode(uid) {
  const id = crypto.randomBytes(16).toString('hex');
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  const rec = { id, uid, hash: tokenHash(id + ':' + code), expires: Date.now() + CODE_TTL, attempts: 0 };
  if (mode === 'postgres') await pool.query('INSERT INTO login_codes (id, uid, hash, expires, attempts) VALUES ($1,$2,$3,$4,0)', [id, uid, rec.hash, rec.expires]);
  else mem.codes.set(id, rec);
  return { id, code };
}
async function getLoginCode(id) {
  if (!id) return null;
  let rec;
  if (mode === 'postgres') { const r = await pool.query('SELECT * FROM login_codes WHERE id=$1', [id]); rec = r.rows[0]; }
  else rec = mem.codes.get(id);
  if (!rec) return null;
  if (Number(rec.expires) < Date.now()) { await deleteLoginCode(id); return null; }
  return rec;
}
async function deleteLoginCode(id) {
  if (!id) return;
  if (mode === 'postgres') await pool.query('DELETE FROM login_codes WHERE id=$1', [id]);
  else mem.codes.delete(id);
}
// { uid } when the code is right; { left } with the guesses remaining when it
// is wrong (0 means the attempt is over); null when there is no live attempt.
//
// The guess is counted BEFORE it is compared, in one atomic step. Reading the
// count and writing it back separately let fifty guesses sent at once all see
// "0 tries used", which made the five-try limit meaningless.
async function checkLoginCode(id, code) {
  if (!id) return null;
  let rec;
  if (mode === 'postgres') {
    const r = await pool.query('UPDATE login_codes SET attempts = attempts + 1 WHERE id=$1 AND expires >= $2 RETURNING uid, hash, attempts',
      [id, Date.now()]);
    rec = r.rows[0];
  } else {
    rec = mem.codes.get(id);
    if (rec && rec.expires >= Date.now()) rec.attempts = Number(rec.attempts) + 1; else rec = null;
  }
  if (!rec) { await deleteLoginCode(id).catch(() => {}); return null; }
  const attempts = Number(rec.attempts);
  if (attempts > CODE_MAX_ATTEMPTS) { await deleteLoginCode(id); return { left: 0 }; }
  if (rec.hash === tokenHash(id + ':' + code)) {
    // Single use: only the request that actually removes the row wins.
    if (mode === 'postgres') {
      const d = await pool.query('DELETE FROM login_codes WHERE id=$1 RETURNING id', [id]);
      if (!d.rowCount) return null;
    } else if (!mem.codes.delete(id)) return null;
    return { uid: rec.uid };
  }
  if (attempts >= CODE_MAX_ATTEMPTS) { await deleteLoginCode(id); return { left: 0 }; }
  return { left: CODE_MAX_ATTEMPTS - attempts };
}

// ---- sessions ----
// The browser holds the token; the table holds only 'h:' + its SHA-256, so a
// leaked copy of the table cannot be replayed as cookies. Rows written before
// this change hold the raw token; they still work and are rewritten to the
// hashed form the first time they are used. A cookie must be exactly 64 hex
// characters, so a stored 'h:...' value can never be presented as a token.
const SESSION_RE = /^[0-9a-f]{64}$/;
const sessKey = (token) => 'h:' + tokenHash(token);
async function createSession(uid) {
  const token = crypto.randomBytes(32).toString('hex');
  const expires = Date.now() + SESSION_TTL;
  if (mode === 'postgres') await pool.query('INSERT INTO sessions (token, uid, expires) VALUES ($1,$2,$3)', [sessKey(token), uid, expires]);
  else mem.sessions.set(sessKey(token), { uid, expires });
  return token;
}
async function getSessionUser(token) {
  if (!token || !SESSION_RE.test(token)) return null;
  const key = sessKey(token);
  let s;
  if (mode === 'postgres') {
    const r = await pool.query('SELECT * FROM sessions WHERE token=$1 OR token=$2 LIMIT 1', [key, token]);
    s = r.rows[0];
    if (s && s.token === token) await pool.query('UPDATE sessions SET token=$1 WHERE token=$2', [key, token]).catch(() => {});
  } else {
    s = mem.sessions.get(key) || mem.sessions.get(token);
  }
  if (!s || s.expires < Date.now()) { if (s) await deleteSession(token); return null; }
  return pub(await getUserById(s.uid));
}
async function deleteSession(token) {
  if (!token || !SESSION_RE.test(token)) return;
  if (mode === 'postgres') await pool.query('DELETE FROM sessions WHERE token=$1 OR token=$2', [sessKey(token), token]);
  else { mem.sessions.delete(sessKey(token)); mem.sessions.delete(token); }
}
// Every session the account has, except (optionally) the one making the
// request: used when a password changes hands or an account is re-claimed.
async function deleteUserSessions(uid, keepToken) {
  const keep = keepToken && SESSION_RE.test(keepToken) ? [sessKey(keepToken), keepToken] : ['', ''];
  if (mode === 'postgres') {
    await pool.query('DELETE FROM sessions WHERE uid=$1 AND token <> $2 AND token <> $3', [uid, keep[0], keep[1]]);
    return;
  }
  for (const [t, s] of mem.sessions) if (s && s.uid === uid && !keep.includes(t)) mem.sessions.delete(t);
}

// Expired sessions were only ever removed when someone presented the dead
// token, so a row for a visitor who never came back stayed forever. On a free
// Postgres plan that table is the one thing that grows without a ceiling.
async function purgeExpiredSessions() {
  const now = Date.now();
  // Confirmation links that were never opened go the same way.
  if (mode === 'postgres') {
    await pool.query('DELETE FROM email_tokens WHERE expires < $1', [now]);
    await pool.query('DELETE FROM login_codes WHERE expires < $1', [now]);
  } else {
    for (const [h, t] of mem.etokens) if (t.expires < now) mem.etokens.delete(h);
    for (const [id, c] of mem.codes) if (c.expires < now) mem.codes.delete(id);
  }
  if (mode === 'postgres') {
    const r = await pool.query('DELETE FROM sessions WHERE expires < $1', [now]);
    return r.rowCount || 0;
  }
  let n = 0;
  for (const [t, s] of mem.sessions) if (!s || s.expires < now) { mem.sessions.delete(t); n++; }
  return n;
}

// ---- watchlist ----
async function listWatch(uid) {
  return (await listWatchFull(uid)).map(r => r.symbol);
}
// The same rows with the entry price and the user's levels attached.
async function listWatchFull(uid) {
  if (mode === 'postgres') {
    const r = await pool.query('SELECT symbol, created, entry, stop, target FROM watchlist WHERE uid=$1 ORDER BY created DESC', [uid]);
    return r.rows.map(x => ({
      symbol: x.symbol, created: Number(x.created),
      entry: x.entry == null ? null : Number(x.entry),
      stop: x.stop == null ? null : Number(x.stop),
      target: x.target == null ? null : Number(x.target),
    }));
  }
  return [...(mem.watch.get(uid) || new Map()).values()]
    .sort((a, b) => b.created - a.created)
    .map(r => ({ symbol: r.symbol, created: r.created,
      entry: r.entry == null ? null : Number(r.entry),
      stop: r.stop == null ? null : Number(r.stop),
      target: r.target == null ? null : Number(r.target) }));
}
async function addWatch(uid, symbol, entry) {
  symbol = String(symbol).toUpperCase().replace(/[^A-Z0-9.\-]/g, '').slice(0, 12);
  if (!symbol) return;
  const e = Number.isFinite(Number(entry)) && Number(entry) > 0 ? Number(entry) : null;
  if (mode === 'postgres') {
    await pool.query('INSERT INTO watchlist (uid, symbol, created, entry) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING',
      [uid, symbol, Date.now(), e]);
  } else {
    if (!mem.watch.has(uid)) mem.watch.set(uid, new Map());
    const m = mem.watch.get(uid);
    if (!m.has(symbol)) m.set(symbol, { symbol, created: Date.now(), entry: e, stop: null, target: null });
  }
}
// null clears a level; undefined leaves it alone.
async function setWatchLevels(uid, symbol, patch) {
  symbol = String(symbol).toUpperCase();
  const clean = (v) => {
    if (v === null) return null;
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : undefined;
  };
  const entry = clean(patch.entry), stop = clean(patch.stop), target = clean(patch.target);
  if (mode === 'postgres') {
    const sets = [], vals = [uid, symbol];
    if (entry !== undefined) { vals.push(entry); sets.push('entry=$' + vals.length); }
    if (stop !== undefined) { vals.push(stop); sets.push('stop=$' + vals.length); }
    if (target !== undefined) { vals.push(target); sets.push('target=$' + vals.length); }
    if (!sets.length) return;
    await pool.query('UPDATE watchlist SET ' + sets.join(', ') + ' WHERE uid=$1 AND symbol=$2', vals);
  } else {
    const m = mem.watch.get(uid);
    if (!m || !m.has(symbol)) return;
    const row = m.get(symbol);
    if (entry !== undefined) row.entry = entry;
    if (stop !== undefined) row.stop = stop;
    if (target !== undefined) row.target = target;
  }
}
async function removeWatch(uid, symbol) {
  symbol = String(symbol).toUpperCase();
  if (mode === 'postgres') await pool.query('DELETE FROM watchlist WHERE uid=$1 AND symbol=$2', [uid, symbol]);
  else if (mem.watch.has(uid)) mem.watch.get(uid).delete(symbol);
}

// ---- price alerts ----
async function listAlerts(uid) {
  if (mode === 'postgres') { const r = await pool.query('SELECT id, symbol, direction, target, created, triggered FROM alerts WHERE uid=$1 ORDER BY created DESC', [uid]); return r.rows.map(a => ({ ...a, target: Number(a.target), created: Number(a.created), triggered: Number(a.triggered) })); }
  return [...(mem.alerts.get(uid) || new Map()).values()].sort((a, b) => b.created - a.created);
}
async function addAlert(uid, symbol, direction, target) {
  const a = { id: crypto.randomUUID(), symbol, direction, target: Number(target), created: Date.now(), triggered: 0 };
  if (mode === 'postgres') await pool.query('INSERT INTO alerts (id, uid, symbol, direction, target, created, triggered) VALUES ($1,$2,$3,$4,$5,$6,0)', [a.id, uid, symbol, direction, a.target, a.created]);
  else { if (!mem.alerts.has(uid)) mem.alerts.set(uid, new Map()); mem.alerts.get(uid).set(a.id, a); }
  return a;
}
async function removeAlert(uid, id) {
  if (mode === 'postgres') await pool.query('DELETE FROM alerts WHERE uid=$1 AND id=$2', [uid, id]);
  else if (mem.alerts.has(uid)) mem.alerts.get(uid).delete(id);
}
async function markTriggered(uid, id, ts) {
  if (mode === 'postgres') await pool.query('UPDATE alerts SET triggered=$1 WHERE uid=$2 AND id=$3', [ts, uid, id]);
  else { const m = mem.alerts.get(uid); if (m && m.has(id)) m.get(id).triggered = ts; }
}

// ---- affiliates ----
// Codes are short and upper-case so they survive being read out loud or typed
// from a screenshot; the alphabet leaves out 0/O and 1/I for the same reason.
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function newAffiliateCode() {
  const b = crypto.randomBytes(8);
  let s = '';
  for (let i = 0; i < 8; i++) s += CODE_ALPHABET[b[i] % CODE_ALPHABET.length];
  return s;
}
async function getUserByAffiliateCode(code) {
  code = String(code || '').toUpperCase().trim();
  if (!code) return null;
  if (mode === 'postgres') { const r = await pool.query('SELECT * FROM users WHERE affiliate_code=$1', [code]); return r.rows[0] || null; }
  for (const u of mem.users.values()) if (u.affiliate_code === code) return u;
  return null;
}
// Idempotent: an account that already has a code keeps it, so pressing the
// button twice does not break a link that is already out in the world.
async function makeAffiliate(uid) {
  const u = await getUserById(uid);
  if (!u) return null;
  if (u.affiliate_code) return u.affiliate_code;
  for (let i = 0; i < 5; i++) {
    const code = newAffiliateCode();
    if (await getUserByAffiliateCode(code)) continue;
    if (mode === 'postgres') {
      // Only if none was given in the meantime (a double click), so the code
      // already emailed stays the one that works.
      const r = await pool.query('UPDATE users SET affiliate_code=$2, affiliate_since=$3 WHERE id=$1 AND affiliate_code IS NULL RETURNING affiliate_code', [uid, code, Date.now()]);
      if (!r.rowCount) { const now = await getUserById(uid); return now ? now.affiliate_code : null; }
    } else { if (u.affiliate_code) return u.affiliate_code; u.affiliate_code = code; u.affiliate_since = Date.now(); }
    return code;
  }
  throw new Error('could not allot an affiliate code');
}
async function dropAffiliate(uid) {
  if (mode === 'postgres') { await pool.query('UPDATE users SET affiliate_code=NULL, affiliate_since=NULL WHERE id=$1', [uid]); return; }
  const u = mem.users.get(uid); if (u) { u.affiliate_code = null; u.affiliate_since = null; }
}
// Written once, at sign-up, and only when the account has no referrer yet.
async function setReferrer(uid, code) {
  if (mode === 'postgres') { await pool.query('UPDATE users SET referred_by=$2 WHERE id=$1 AND referred_by IS NULL', [uid, code]); return; }
  const u = mem.users.get(uid); if (u && !u.referred_by) u.referred_by = code;
}
async function countReferrals(code) {
  if (!code) return 0;
  if (mode === 'postgres') { const r = await pool.query('SELECT count(*) FROM users WHERE referred_by=$1', [code]); return +r.rows[0].count; }
  let n = 0; for (const u of mem.users.values()) if (u.referred_by === code) n++;
  return n;
}
// The summary row the admin table shows and the settings card reads. Never
// includes enc.
async function payoutSummary(uid) {
  let p;
  if (mode === 'postgres') { const r = await pool.query('SELECT method, holder, last4, updated FROM payouts WHERE uid=$1', [uid]); p = r.rows[0]; }
  else p = mem.payouts.get(uid);
  return p ? { method: p.method, holder: p.holder, last4: p.last4, updated: Number(p.updated) } : null;
}
async function getPayout(uid) {
  if (mode === 'postgres') { const r = await pool.query('SELECT * FROM payouts WHERE uid=$1', [uid]); return r.rows[0] || null; }
  return mem.payouts.get(uid) || null;
}
async function savePayout(uid, p) {
  const rec = { uid, method: p.method, holder: p.holder, last4: p.last4, enc: p.enc, updated: Date.now() };
  if (mode === 'postgres') {
    await pool.query(`INSERT INTO payouts (uid, method, holder, last4, enc, updated) VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (uid) DO UPDATE SET method=EXCLUDED.method, holder=EXCLUDED.holder, last4=EXCLUDED.last4, enc=EXCLUDED.enc, updated=EXCLUDED.updated, changed=EXCLUDED.updated`,
      [uid, rec.method, rec.holder, rec.last4, rec.enc, rec.updated]);
    return;
  }
  if (mem.payouts.has(uid)) rec.changed = rec.updated;
  mem.payouts.set(uid, rec);
}
// ---- Stripe Connect ----
async function setConnectAccount(uid, acct) {
  if (mode === 'postgres') { await pool.query("UPDATE users SET stripe_account=$2, connect_status='pending', connect_checked=$3 WHERE id=$1", [uid, acct, Date.now()]); return; }
  const u = mem.users.get(uid); if (u) { u.stripe_account = acct; u.connect_status = 'pending'; u.connect_checked = Date.now(); }
}
async function setConnectStatus(uid, status, last4) {
  if (mode === 'postgres') { await pool.query('UPDATE users SET connect_status=$2, connect_last4=$3, connect_checked=$4 WHERE id=$1', [uid, status, last4 || null, Date.now()]); return; }
  const u = mem.users.get(uid); if (u) { u.connect_status = status; u.connect_last4 = last4 || null; u.connect_checked = Date.now(); }
}
const connectOf = (u) => u && u.stripe_account ? { status: u.connect_status || 'pending', last4: u.connect_last4 || null } : null;

// ---- affiliate ledger ----
async function findByStripeCustomer(cust) {
  if (!cust) return null;
  if (mode === 'postgres') { const r = await pool.query('SELECT * FROM users WHERE stripe_customer=$1', [cust]); return r.rows[0] || null; }
  return [...mem.users.values()].find(u => u.stripe_customer === cust) || null;
}
// Written once; a later, earlier-dated payment (the sync walking back through
// history) moves it back, so the window always starts at the true first one.
async function setFirstPaid(uid, ts) {
  if (mode === 'postgres') { await pool.query('UPDATE users SET first_paid=$2 WHERE id=$1 AND (first_paid IS NULL OR first_paid > $2)', [uid, ts]); return; }
  const u = mem.users.get(uid); if (u && (!u.first_paid || u.first_paid > ts)) u.first_paid = ts;
}
// True when the row was new; false when stripe_ref had already been recorded.
async function addLedger(r) {
  const row = { id: crypto.randomUUID(), aff_uid: r.aff_uid, ref_uid: r.ref_uid || null, kind: r.kind, amount: Math.round(r.amount),
    currency: r.currency || 'usd', stripe_ref: r.stripe_ref || null, group_ref: r.group_ref || null, note: r.note || null, ts: r.ts || Date.now() };
  if (mode === 'postgres') {
    const q = await pool.query(`INSERT INTO affiliate_ledger (id, aff_uid, ref_uid, kind, amount, currency, stripe_ref, group_ref, note, ts)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (stripe_ref) DO NOTHING RETURNING id`,
      [row.id, row.aff_uid, row.ref_uid, row.kind, row.amount, row.currency, row.stripe_ref, row.group_ref, row.note, row.ts]);
    return q.rowCount > 0;
  }
  if (row.stripe_ref && mem.ledger.some(x => x.stripe_ref === row.stripe_ref)) return false;
  mem.ledger.push(row);
  return true;
}
async function ledgerByRef(ref) {
  if (!ref) return null;
  if (mode === 'postgres') { const r = await pool.query('SELECT * FROM affiliate_ledger WHERE stripe_ref=$1', [ref]); return r.rows[0] || null; }
  return mem.ledger.find(x => x.stripe_ref === ref) || null;
}
// Sum of one kind of row under a group, e.g. how much of an invoice's
// commission has already been reversed.
async function ledgerGroupSum(group, kind) {
  if (mode === 'postgres') { const r = await pool.query('SELECT coalesce(sum(amount),0) AS s FROM affiliate_ledger WHERE group_ref=$1 AND kind=$2', [group, kind]); return Number(r.rows[0].s); }
  return mem.ledger.filter(x => x.group_ref === group && x.kind === kind).reduce((s, x) => s + x.amount, 0);
}
// earned = commissions less refunds; paid = what has been sent; owed = balance.
// rows is how many ledger rows the account has: it only ever grows, so
// (owed, rows) names a balance state exactly.
async function ledgerTotals(uid) {
  let rows, n = 0;
  if (mode === 'postgres') { const r = await pool.query('SELECT kind, sum(amount) AS s, count(*) AS n FROM affiliate_ledger WHERE aff_uid=$1 GROUP BY kind', [uid]); rows = r.rows.map(x => { n += Number(x.n); return [x.kind, Number(x.s)]; }); }
  else { const m = {}; for (const x of mem.ledger) if (x.aff_uid === uid) { n++; m[x.kind] = (m[x.kind] || 0) + x.amount; } rows = Object.entries(m); }
  const by = Object.fromEntries(rows);
  const earned = (by.commission || 0) + (by.refund || 0);
  const paid = -(by.payout || 0);
  return { earned, paid, owed: earned - paid, rows: n };
}
async function ledgerRows(uid, limit) {
  limit = limit || 50;
  if (mode === 'postgres') { const r = await pool.query('SELECT kind, amount, currency, note, ts FROM affiliate_ledger WHERE aff_uid=$1 ORDER BY ts DESC LIMIT $2', [uid, limit]); return r.rows.map(x => ({ ...x, ts: Number(x.ts) })); }
  return mem.ledger.filter(x => x.aff_uid === uid).sort((a, b) => b.ts - a.ts).slice(0, limit).map(({ kind, amount, currency, note, ts }) => ({ kind, amount, currency, note, ts }));
}

// ---- Saved price series (Dec 3 2026) ----
// Postgres only: in memory mode the server's own cache already does this,
// and a restart clears both anyway.
async function priceGet(key) {
  if (mode !== 'postgres') return null;
  const r = await pool.query('SELECT at, body FROM price_cache WHERE key=$1', [key]);
  if (!r.rows[0]) return null;
  return { at: Number(r.rows[0].at), value: JSON.parse(zlib.gunzipSync(r.rows[0].body).toString('utf8')) };
}
async function pricePut(key, value, at) {
  if (mode !== 'postgres') return;
  const body = zlib.gzipSync(Buffer.from(JSON.stringify(value)));
  await pool.query('INSERT INTO price_cache (key, at, body) VALUES ($1,$2,$3) ON CONFLICT (key) DO UPDATE SET at=EXCLUDED.at, body=EXCLUDED.body', [key, at || Date.now(), body]);
}
async function pricePrune(maxAgeMs) {
  if (mode !== 'postgres') return 0;
  const r = await pool.query('DELETE FROM price_cache WHERE at < $1', [Date.now() - maxAgeMs]);
  return r.rowCount || 0;
}

// Named values; JSON in, JSON out. Missing keys read as null.
async function getSetting(key) {
  if (mode === 'postgres') { const r = await pool.query('SELECT value FROM settings WHERE key=$1', [key]); return r.rows[0] ? JSON.parse(r.rows[0].value) : null; }
  return mem.settings.has(key) ? mem.settings.get(key) : null;
}
async function setSetting(key, value) {
  if (mode === 'postgres') {
    await pool.query('INSERT INTO settings (key, value, updated) VALUES ($1,$2,$3) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated=EXCLUDED.updated', [key, JSON.stringify(value), Date.now()]);
    return;
  }
  mem.settings.set(key, value);
}

async function affiliateInfo(uid) {
  const u = await getUserById(uid);
  if (!u || !u.affiliate_code) return null;
  return { code: u.affiliate_code, since: Number(u.affiliate_since) || null,
    referrals: await countReferrals(u.affiliate_code), payout: await payoutSummary(uid), connect: connectOf(u), totals: await ledgerTotals(uid) };
}
async function listAffiliates() {
  let rows;
  if (mode === 'postgres') {
    const r = await pool.query('SELECT id, email, affiliate_code, affiliate_since, stripe_account, connect_status, connect_last4, connect_checked FROM users WHERE affiliate_code IS NOT NULL ORDER BY affiliate_since DESC NULLS LAST');
    rows = r.rows;
  } else rows = [...mem.users.values()].filter(u => u.affiliate_code).sort((a, b) => (b.affiliate_since || 0) - (a.affiliate_since || 0));
  const out = [];
  for (const u of rows) {
    out.push({ id: u.id, email: u.email, code: u.affiliate_code, since: Number(u.affiliate_since) || null,
      referrals: await countReferrals(u.affiliate_code), payout: await payoutSummary(u.id), connect: connectOf(u),
      connectChecked: Number(u.connect_checked) || 0, totals: await ledgerTotals(u.id) });
  }
  return out;
}

// ---- admin ----
async function listUsers(limit) {
  limit = limit || 200;
  if (mode === 'postgres') { const r = await pool.query('SELECT id, email, plan, created, stripe_sub, affiliate_code, referred_by, trial_risk, trial_risk_why, trial_risk_at FROM users ORDER BY created DESC LIMIT $1', [limit]); return r.rows.map(u => ({ ...u, created: Number(u.created), trial_risk_at: u.trial_risk_at == null ? null : Number(u.trial_risk_at) })); }
  return [...mem.users.values()].map(u => ({ id: u.id, email: u.email, plan: u.plan, created: u.created, stripe_sub: u.stripe_sub, affiliate_code: u.affiliate_code || null, referred_by: u.referred_by || null, trial_risk: u.trial_risk == null ? null : u.trial_risk, trial_risk_why: u.trial_risk_why || null, trial_risk_at: u.trial_risk_at || null })).sort((a, b) => b.created - a.created).slice(0, limit);
}
// ---- free-trial risk marks ----
async function addMarks(rows) {
  rows = (rows || []).filter(r => r && r.kind && r.h && r.uid && r.ev);
  if (!rows.length) return;
  const ts = Date.now();
  if (mode === 'postgres') {
    const vals = [], args = [];
    rows.forEach((r, i) => { vals.push(`($${i * 5 + 1},$${i * 5 + 2},$${i * 5 + 3},$${i * 5 + 4},$${i * 5 + 5})`); args.push(r.kind, r.h, r.uid, r.ev, ts); });
    await pool.query('INSERT INTO risk_marks (kind, h, uid, ev, ts) VALUES ' + vals.join(','), args);
    return;
  }
  for (const r of rows) mem.marks.push({ kind: r.kind, h: r.h, uid: r.uid, ev: r.ev, ts });
}
// How many OTHER accounts carry this signal for this event since `since`.
async function countMarks(kind, h, evs, notUid, since) {
  if (!h) return 0;
  evs = [].concat(evs);
  if (mode === 'postgres') {
    const r = await pool.query('SELECT count(DISTINCT uid) AS n FROM risk_marks WHERE kind=$1 AND h=$2 AND ev = ANY($3) AND uid<>$4 AND ts>=$5',
      [kind, h, evs, notUid || '', since || 0]);
    return Number(r.rows[0].n) || 0;
  }
  const set = new Set();
  for (const m of mem.marks) if (m.kind === kind && m.h === h && evs.includes(m.ev) && m.uid !== notUid && m.ts >= (since || 0)) set.add(m.uid);
  return set.size;
}
async function purgeMarks(before) {
  if (mode === 'postgres') { const r = await pool.query('DELETE FROM risk_marks WHERE ts < $1', [before]); return r.rowCount; }
  const n = mem.marks.length; mem.marks = mem.marks.filter(m => m.ts >= before); return n - mem.marks.length;
}
// The last score worked out at checkout, its reasons, and the hashed signals
// it was worked out from (read again by the webhook to record the trial).
async function setTrialRisk(uid, score, why, sig) {
  const at = Date.now(), whyS = JSON.stringify(why || []), sigS = sig ? JSON.stringify(sig) : null;
  if (mode === 'postgres') { await pool.query('UPDATE users SET trial_risk=$2, trial_risk_why=$3, trial_risk_at=$4, trial_sig=COALESCE($5, trial_sig) WHERE id=$1', [uid, score, whyS, at, sigS]); return; }
  const u = mem.users.get(uid); if (!u) return;
  u.trial_risk = score; u.trial_risk_why = whyS; u.trial_risk_at = at; if (sigS) u.trial_sig = sigS;
}

async function counts() {
  if (mode === 'postgres') {
    const [u, w, a] = await Promise.all([pool.query('SELECT count(*) FROM users'), pool.query('SELECT count(*) FROM watchlist'), pool.query('SELECT count(*) FROM alerts')]);
    return { users: +u.rows[0].count, watch: +w.rows[0].count, alerts: +a.rows[0].count };
  }
  const watch = [...mem.watch.values()].reduce((n, m) => n + m.size, 0);
  const alerts = [...mem.alerts.values()].reduce((n, m) => n + m.size, 0);
  return { users: mem.users.size, watch, alerts };
}

// ---- billing / plan ----
async function setPro(uid, customer, sub) {
  if (mode === 'postgres') await pool.query("UPDATE users SET plan='pro', stripe_customer=$2, stripe_sub=$3 WHERE id=$1", [uid, customer || null, sub || null]);
  else { const u = mem.users.get(uid); if (u) { u.plan = 'pro'; u.stripe_customer = customer; u.stripe_sub = sub; } }
}
// The Stripe customer is made before checkout, so every checkout for one
// account uses the same customer and a second subscription can be seen.
async function setCustomer(uid, customer) {
  if (mode === 'postgres') { await pool.query('UPDATE users SET stripe_customer=$2 WHERE id=$1', [uid, customer]); return; }
  const u = mem.users.get(uid); if (u) u.stripe_customer = customer;
}
// Every account tied to a Stripe subscription, for the daily plan check.
async function listSubscribers() {
  if (mode === 'postgres') { const r = await pool.query("SELECT id, email, plan, stripe_customer, stripe_sub, pause_from, pause_until FROM users WHERE stripe_sub IS NOT NULL"); return r.rows; }
  return [...mem.users.values()].filter(u => u.stripe_sub);
}
// Pro, leaving the Stripe columns alone: for paths that only re-assert the
// plan and must not write back a subscription id they read earlier.
async function setPlanPro(uid) {
  if (mode === 'postgres') { await pool.query("UPDATE users SET plan='pro' WHERE id=$1", [uid]); return; }
  const u = mem.users.get(uid); if (u) u.plan = 'pro';
}
// Points the row at a subscription only if it still holds the one the caller
// read; false means another event moved it first and the caller re-decides.
async function setProIf(uid, customer, sub, expectedSub) {
  if (mode === 'postgres') {
    const r = await pool.query("UPDATE users SET plan='pro', stripe_customer=$2, stripe_sub=$3 WHERE id=$1 AND stripe_sub IS NOT DISTINCT FROM $4 RETURNING id",
      [uid, customer || null, sub || null, expectedSub || null]);
    return r.rowCount > 0;
  }
  const u = mem.users.get(uid); if (!u || (u.stripe_sub || null) !== (expectedSub || null)) return false;
  u.plan = 'pro'; u.stripe_customer = customer; u.stripe_sub = sub; return true;
}
// from/until in ms, or both null to clear the pause.
async function setPause(uid, from, until) {
  if (mode === 'postgres') { await pool.query('UPDATE users SET pause_from=$2, pause_until=$3 WHERE id=$1', [uid, from || null, until || null]); return; }
  const u = mem.users.get(uid); if (u) { u.pause_from = from || null; u.pause_until = until || null; }
}
// Drops a subscription id Stripe no longer has, only if the row still holds it.
async function clearStripeSub(uid, expectedSub) {
  if (mode === 'postgres') { await pool.query('UPDATE users SET stripe_sub=NULL WHERE id=$1 AND stripe_sub=$2', [uid, expectedSub]); return; }
  const u = mem.users.get(uid); if (u && u.stripe_sub === expectedSub) u.stripe_sub = null;
}
async function setFree(uid) {
  if (mode === 'postgres') await pool.query("UPDATE users SET plan='free' WHERE id=$1", [uid]);
  else { const u = mem.users.get(uid); if (u) u.plan = 'free'; }
}
// Removes the account and everything hanging off it. Sessions, watchlist and
// alerts cascade in Postgres; the daily usage rows are keyed by account id and
// have no foreign key, so they are cleared explicitly.
async function deleteUser(uid) {
  if (mode === 'postgres') {
    await pool.query('DELETE FROM usage_daily WHERE k=$1', ['u:' + uid]);
    await pool.query('DELETE FROM email_tokens WHERE uid=$1', [uid]);
    await pool.query('DELETE FROM login_codes WHERE uid=$1', [uid]);
    await pool.query('DELETE FROM payouts WHERE uid=$1', [uid]);
    await pool.query('DELETE FROM affiliate_ledger WHERE aff_uid=$1', [uid]);
    // The practice account has no foreign key either; it goes with the rest.
    await pool.query('DELETE FROM paper_trades WHERE uid=$1', [uid]);
    await pool.query('DELETE FROM paper_positions WHERE uid=$1', [uid]);
    await pool.query('DELETE FROM paper_accounts WHERE uid=$1', [uid]);
    await pool.query('DELETE FROM feedback WHERE uid=$1', [uid]);
    await pool.query('DELETE FROM users WHERE id=$1', [uid]);
    return;
  }
  const u = mem.users.get(uid);
  if (u) mem.byEmail.delete(u.email);
  mem.users.delete(uid);
  mem.payouts.delete(uid);
  mem.ledger = mem.ledger.filter(x => x.aff_uid !== uid);
  for (const [h, t] of mem.etokens) if (t.uid === uid) mem.etokens.delete(h);
  for (const [id, c] of mem.codes) if (c.uid === uid) mem.codes.delete(id);
  mem.watch.delete(uid);
  mem.alerts.delete(uid);
  mem.paper.delete(uid); mem.pos.delete(uid); mem.fills.delete(uid);
  for (const [t, s] of mem.sessions) if (s && (s.uid === uid || s === uid)) mem.sessions.delete(t);
  for (const k of [...mem.usage.keys()]) if (k.startsWith('u:' + uid + '|')) mem.usage.delete(k);
}

// ---- feedback ----
async function addFeedback(f) {
  const row = { uid: f.uid, rating: f.rating, body: f.body, may_quote: !!f.mayQuote, quote_name: f.quoteName || null, symbol: f.symbol || null, created: Date.now() };
  if (mode === 'postgres') {
    await pool.query('INSERT INTO feedback (uid, rating, body, may_quote, quote_name, symbol, created) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [row.uid, row.rating, row.body, row.may_quote, row.quote_name, row.symbol, row.created]);
    return;
  }
  mem.feedback.push({ id: mem.feedback.length + 1, ...row });
}
async function listFeedback(limit) {
  const n = Math.min(Number(limit) || 100, 500);
  if (mode === 'postgres') {
    const r = await pool.query('SELECT f.*, u.email FROM feedback f LEFT JOIN users u ON u.id = f.uid ORDER BY f.created DESC LIMIT $1', [n]);
    return r.rows.map(x => ({ ...x, created: Number(x.created) }));
  }
  return mem.feedback.slice().reverse().slice(0, n).map(x => ({ ...x, email: (mem.users.get(x.uid) || {}).email || null }));
}

async function findByStripeSub(sub) {
  if (!sub) return null;
  if (mode === 'postgres') { const r = await pool.query('SELECT * FROM users WHERE stripe_sub=$1', [sub]); return r.rows[0] || null; }
  return [...mem.users.values()].find(u => u.stripe_sub === sub) || null;
}

// ---- daily usage counters ----
// Keyed by account id when signed in, by IP when not, so the free allowance
// cannot be reset by signing out. The day is a UTC date string, which means
// the allowance rolls over at midnight UTC rather than on a per-user timer.
const usageDay = (at) => new Date(at || Date.now()).toISOString().slice(0, 10);

async function bumpUsage(k, kind, limit) {
  const day = usageDay();
  if (mode === 'postgres') {
    const r = await pool.query(
      `INSERT INTO usage_daily (k, kind, day, n) VALUES ($1, $2, $3, 1)
       ON CONFLICT (k, kind, day) DO UPDATE SET n = usage_daily.n + 1 RETURNING n`,
      [k, kind, day]);
    const n = r.rows[0].n;
    return { n, remaining: Math.max(0, limit - n), over: n > limit };
  }
  const key = k + '|' + kind + '|' + day;
  const n = (mem.usage.get(key) || 0) + 1;
  mem.usage.set(key, n);
  // Memory mode has no eviction elsewhere; drop yesterday's keys as we go.
  if (mem.usage.size > 5000) for (const kk of mem.usage.keys()) if (!kk.endsWith('|' + day)) mem.usage.delete(kk);
  return { n, remaining: Math.max(0, limit - n), over: n > limit };
}

// Takes one unit of today's allowance only if one is left, in one statement,
// so parallel requests cannot all see room and all go ahead. False = none left.
async function reserveUsage(k, kind, limit) {
  const day = usageDay();
  if (mode === 'postgres') {
    const r = await pool.query(
      `INSERT INTO usage_daily (k, kind, day, n) VALUES ($1, $2, $3, 1)
       ON CONFLICT (k, kind, day) DO UPDATE SET n = usage_daily.n + 1 WHERE usage_daily.n < $4 RETURNING n`,
      [k, kind, day, limit]);
    return r.rowCount > 0;
  }
  const key = k + '|' + kind + '|' + day;
  const n = mem.usage.get(key) || 0;
  if (n >= limit) return false;
  mem.usage.set(key, n + 1);
  return true;
}
// Today's first usage kind starting with `prefix` for this key, or null.
// Used for the free daily reading, which is stored as kind 'read:SYMBOL'.
async function usageFind(k, prefix) {
  const day = usageDay();
  if (mode === 'postgres') {
    const r = await pool.query("SELECT kind FROM usage_daily WHERE k=$1 AND day=$2 AND kind LIKE $3 AND n > 0 ORDER BY kind LIMIT 1",
      [k, day, prefix.replace(/[%_]/g, '') + '%']);
    return r.rows[0] ? r.rows[0].kind : null;
  }
  for (const [kk, n] of mem.usage) {
    const [a, kind, d] = kk.split('|');
    if (a === k && d === day && n > 0 && kind.startsWith(prefix)) return kind;
  }
  return null;
}
// Gives a reserved unit back when the work it paid for did not happen.
async function releaseUsage(k, kind) {
  const day = usageDay();
  if (mode === 'postgres') { await pool.query('UPDATE usage_daily SET n = n - 1 WHERE k=$1 AND kind=$2 AND day=$3 AND n > 0', [k, kind, day]); return; }
  const key = k + '|' + kind + '|' + day;
  const n = mem.usage.get(key) || 0; if (n > 0) mem.usage.set(key, n - 1);
}

// True for the first caller only, ever, for a given key.
async function claimOnce(k) {
  if (mode === 'postgres') {
    const r = await pool.query('INSERT INTO sent_once (k, at) VALUES ($1, $2) ON CONFLICT (k) DO NOTHING', [k, Date.now()]);
    return r.rowCount > 0;
  }
  if (mem.once.has(k)) return false;
  mem.once.add(k); return true;
}
async function releaseOnce(k) {
  if (mode === 'postgres') { await pool.query('DELETE FROM sent_once WHERE k=$1', [k]); return; }
  mem.once.delete(k);
}
async function peekUsage(k, kind) {
  const day = usageDay();
  if (mode === 'postgres') {
    const r = await pool.query('SELECT n FROM usage_daily WHERE k=$1 AND kind=$2 AND day=$3', [k, kind, day]);
    return r.rows[0] ? r.rows[0].n : 0;
  }
  return mem.usage.get(k + '|' + kind + '|' + day) || 0;
}

// ---- Prediction record ----
// The point of this table is that it is written BEFORE the outcome is known
// and never rewritten afterwards. A backtest can be tuned until the history
// flatters you; a timestamped forward record cannot.
async function recordPrediction(p) {
  const key = p.symbol + '|' + p.day;
  if (mode === 'postgres') {
    // Do nothing on conflict: the first reading of the day is the one that
    // counts, so a later view cannot quietly revise it.
    await pool.query(
      `INSERT INTO predictions (id, symbol, day, score, label, price, created, prob, base_prob, band_lo, band_hi, prob1, base1, lo1, hi1)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) ON CONFLICT (symbol, day) DO NOTHING`,
      [crypto.randomUUID(), p.symbol, p.day, p.score, p.label, p.price, Date.now(),
       ...[p.prob, p.base, p.lo, p.hi, p.prob1, p.base1, p.lo1, p.hi1].map(v => v == null ? null : v)]);
    return;
  }
  if (!mem.preds.has(key)) mem.preds.set(key, { id: key, ...p, created: Date.now(), graded: null });
}

// The everything-weighed reading joins the row the chart reading wrote for
// the symbol's latest daily bar. First one in wins, as with the chart
// reading, and only a row made in the last 36 hours qualifies, so a reading
// can never land on a day whose outcome is already known.
async function recordWeighed(symbol, strategy, lean, gauge, model) {
  if (!symbol || !['up', 'down', 'mixed'].includes(lean) || !Number.isFinite(gauge)) return;
  const [lc, gc] = strategy === 'daytrade' ? ['wd_lean', 'wd_gauge'] : ['wl_lean', 'wl_gauge'];
  const since = Date.now() - 36 * 3600e3;
  if (mode === 'postgres') {
    await pool.query(
      `UPDATE predictions SET ${lc}=$2, ${gc}=$3, w_model=COALESCE(w_model, $4)
       WHERE id = (SELECT id FROM predictions WHERE symbol=$1 ORDER BY day DESC LIMIT 1)
         AND ${lc} IS NULL AND created >= $5 AND graded1 IS NULL`,
      [symbol, lean, Math.round(gauge), model, since]);
    return;
  }
  let last = null;
  for (const p of mem.preds.values()) if (p.symbol === symbol && (!last || p.day > last.day)) last = p;
  if (last && last[lc] == null && last.created >= since && !last.graded1) { last[lc] = lean; last[gc] = Math.round(gauge); last.w_model = last.w_model || model; }
}

async function ungradedFor(symbol) {
  if (mode === 'postgres') {
    const r = await pool.query('SELECT id, day, price FROM predictions WHERE symbol=$1 AND graded IS NULL', [symbol]);
    return r.rows;
  }
  return [...mem.preds.values()].filter(p => p.symbol === symbol && !p.graded).map(p => ({ id: p.id, day: p.day, price: p.price }));
}

// Readings not yet checked on the next trading day.
async function ungraded1For(symbol) {
  if (mode === 'postgres') {
    const r = await pool.query('SELECT id, day, price FROM predictions WHERE symbol=$1 AND graded1 IS NULL', [symbol]);
    return r.rows;
  }
  return [...mem.preds.values()].filter(p => p.symbol === symbol && !p.graded1).map(p => ({ id: p.id, day: p.day, price: p.price }));
}
async function gradeNextDay(id, outPrice, outDay, ret) {
  if (mode === 'postgres') {
    await pool.query('UPDATE predictions SET out1=$1, out1_day=$2, ret1=$3, graded1=$4 WHERE id=$5 AND graded1 IS NULL',
      [outPrice, outDay, ret, Date.now(), id]);
    return;
  }
  const p = mem.preds.get(id);
  if (p && !p.graded1) { p.out1 = outPrice; p.out1_day = outDay; p.ret1 = ret; p.graded1 = Date.now(); }
}
async function gradePrediction(id, outPrice, outDay, ret) {
  if (mode === 'postgres') {
    await pool.query('UPDATE predictions SET out_price=$1, out_day=$2, ret=$3, graded=$4 WHERE id=$5 AND graded IS NULL',
      [outPrice, outDay, ret, Date.now(), id]);
    return;
  }
  const p = mem.preds.get(id);
  if (p && !p.graded) { p.out_price = outPrice; p.out_day = outDay; p.ret = ret; p.graded = Date.now(); }
}

// Aggregate for the public scoreboard. The comparison is every graded reading
// taken together — the return you would have had without consulting the score
// at all — so the score is measured against doing nothing, not against a
// benchmark chosen to flatter it.
// The most recent reading recorded for a symbol, for its public page: real
// figures already written down, so serving the page costs no data credits.
async function latestPrediction(symbol) {
  if (mode === 'postgres') {
    const r = await pool.query('SELECT symbol, day, score, label, price FROM predictions WHERE symbol=$1 ORDER BY day DESC LIMIT 1', [symbol]);
    return r.rows[0] || null;
  }
  return null;
}
async function accuracyStats() {
  let rows, oldestPending = null;
  if (mode === 'postgres') {
    const r = await pool.query('SELECT label, ret, price, out_price, prob, base_prob, band_lo, band_hi FROM predictions WHERE graded IS NOT NULL');
    rows = r.rows;
    const r1 = await pool.query('SELECT label, ret1 AS ret, price, out1 AS out_price, prob1 AS prob, base1 AS base_prob, lo1 AS band_lo, hi1 AS band_hi FROM predictions WHERE graded1 IS NOT NULL');
    var rows1 = r1.rows;
    var wrows = (await pool.query(`SELECT label, wd_lean, wl_lean, ret1, ret, graded1, graded, w_model FROM predictions
      WHERE (wd_lean IS NOT NULL AND graded1 IS NOT NULL) OR (wl_lean IS NOT NULL AND graded IS NOT NULL)`)).rows;
    var wpending = (await pool.query('SELECT COUNT(*)::int AS n FROM predictions WHERE wd_lean IS NOT NULL OR wl_lean IS NOT NULL')).rows[0].n;
    const t = await pool.query('SELECT COUNT(*)::int AS n FROM predictions');
    var total = t.rows[0].n;
    // The earliest reading still waiting on its outcome, so a record with
    // nothing in it yet can say when it will have something rather than
    // looking broken or abandoned.
    const o = await pool.query('SELECT MIN(day) AS d FROM predictions WHERE graded IS NULL');
    oldestPending = (o.rows[0] && o.rows[0].d) || null;
  } else {
    rows = [...mem.preds.values()].filter(p => p.graded).map(p => ({ label: p.label, ret: p.ret, price: p.price, out_price: p.out_price, prob: p.prob, base_prob: p.base, band_lo: p.lo, band_hi: p.hi }));
    var rows1 = [...mem.preds.values()].filter(p => p.graded1).map(p => ({ label: p.label, ret: p.ret1, price: p.price, out_price: p.out1, prob: p.prob1, base_prob: p.base1, band_lo: p.lo1, band_hi: p.hi1 }));
    var total = mem.preds.size;
    var wrows = [...mem.preds.values()].filter(p => (p.wd_lean && p.graded1) || (p.wl_lean && p.graded));
    var wpending = [...mem.preds.values()].filter(p => p.wd_lean || p.wl_lean).length;
    for (const p of mem.preds.values()) {
      if (!p.graded && (!oldestPending || p.day < oldestPending)) oldestPending = p.day;
    }
  }
  return Object.assign(summarizeReadings(rows), { recorded: total, oldestPending, next: summarizeReadings(rows1 || []),
    weighed: { recorded: wpending, next: weighedVsChart(wrows, 'wd_lean', 'ret1', 'graded1'), h20: weighedVsChart(wrows, 'wl_lean', 'ret', 'graded') } });
}
// The everything-weighed lean against the chart's lean, scored on exactly
// the same readings, so neither gets easier days than the other.
function chartLean(label) {
  const l = String(label || '');
  if (/up|buy/i.test(l)) return 'up';
  if (/down|sell/i.test(l)) return 'down';
  return 'mixed';
}
function weighedVsChart(rows, leanCol, retCol, gradedCol) {
  const rs = rows.filter(r => r[leanCol] && r[gradedCol] != null && r[retCol] != null && Number.isFinite(Number(r[retCol])));
  const score = (leanOf) => {
    let up = 0, upRose = 0, dn = 0, dnFell = 0;
    for (const r of rs) {
      const l = leanOf(r), ret = Number(r[retCol]);
      if (l === 'up') { up++; if (ret > 0) upRose++; }
      else if (l === 'down') { dn++; if (ret < 0) dnFell++; }
    }
    return { up, dn, mixed: rs.length - up - dn,
      upRose: up ? upRose / up * 100 : null, dnFell: dn ? dnFell / dn * 100 : null,
      right: up + dn ? (upRose + dnFell) / (up + dn) * 100 : null };
  };
  return { n: rs.length, rose: rs.length ? rs.filter(r => Number(r[retCol]) > 0).length / rs.length * 100 : null,
    weighed: score(r => r[leanCol]), chart: score(r => chartLean(r.label)),
    models: [...new Set(rs.map(r => r.w_model).filter(Boolean))] };
}
function summarizeReadings(rows) {
  const byLabel = {};
  // Readings recorded before the labels changed wording are folded into the
  // row they now belong to, so the record stays one record.
  const LEGACY_LABEL = { 'Strong buy': 'Strongly up', 'Buy': 'Leans up', 'Sell': 'Leans down', 'Strong sell': 'Strongly down' };
  for (const r of rows) (byLabel[LEGACY_LABEL[r.label] || r.label] ||= []).push(Number(r.ret));
  const mean = (a) => a.length ? a.reduce((s, x) => s + x, 0) / a.length : null;
  const all = rows.map(r => Number(r.ret));
  // The price range: how often the real price landed inside, and on which
  // side it missed.
  const banded = rows.filter(r => r.band_lo != null && r.band_hi != null && r.out_price != null);
  const op = (r) => Number(r.out_price);
  const range = banded.length ? {
    n: banded.length,
    inside: banded.filter(r => op(r) >= Number(r.band_lo) && op(r) <= Number(r.band_hi)).length / banded.length * 100,
    below: banded.filter(r => op(r) < Number(r.band_lo)).length / banded.length * 100,
    above: banded.filter(r => op(r) > Number(r.band_hi)).length / banded.length * 100,
  } : null;
  // The stated chance of being higher, scored. Brier: mean squared gap
  // between the chance and what happened (0 is perfect). Skill compares it
  // with always stating the base rate: above 0 means the setups added
  // something, below 0 means they did worse than the plain base rate.
  const probd = rows.filter(r => r.prob != null && r.base_prob != null && r.ret != null);
  let chance = null;
  if (probd.length) {
    const y = (r) => Number(r.ret) > 0 ? 1 : 0;
    const bs = probd.reduce((s, r) => s + (r.prob / 100 - y(r)) ** 2, 0) / probd.length;
    const bb = probd.reduce((s, r) => s + (r.base_prob / 100 - y(r)) ** 2, 0) / probd.length;
    const bins = [];
    for (let lo = 0; lo < 100; lo += 10) {
      const a = probd.filter(r => r.prob >= lo && r.prob < lo + 10);
      if (a.length) bins.push({ from: lo, to: lo + 10, n: a.length, said: a.reduce((s, r) => s + r.prob, 0) / a.length, happened: a.filter(r => y(r)).length / a.length * 100 });
    }
    chance = { n: probd.length, brier: bs, baseBrier: bb, skill: bb > 0 ? 1 - bs / bb : null, bins };
  }
  return {
    graded: rows.length, range, chance,
    baseline: mean(all),
    labels: Object.entries(byLabel).map(([label, a]) => ({
      label, n: a.length, mean: mean(a),
      winRate: a.length ? (a.filter(x => x > 0).length / a.length) * 100 : null,
    })),
  };
}

module.exports = {
  deleteUser, addFeedback, listFeedback,
  recordPrediction, recordWeighed, ungradedFor, gradePrediction, ungraded1For, gradeNextDay, accuracyStats, latestPrediction,
  bumpUsage, peekUsage,
  getUserByGoogleId, linkGoogleId, createGoogleUser,
  init, storeMode, hasUrl, lastError, verifyPw,
  createUser, getUserByEmail, getUserById,
  createSession, getSessionUser, deleteSession, deleteUserSessions, purgeExpiredSessions, DUMMY_PW,
  createVerifyToken, consumeVerifyToken, peekToken, markVerified, deleteTokens, setPassword, withLock, setStreakMail, streakCandidates, claimStreakNudge, setPlanPro, setProIf, reserveUsage, releaseUsage, usageFind,
  makeAffiliate, dropAffiliate, getUserByAffiliateCode, setReferrer, countReferrals,
  affiliateInfo, listAffiliates, getPayout, savePayout, payoutSummary,
  confirmAdult, findByStripeCustomer, setFirstPaid, addLedger, ledgerByRef, ledgerGroupSum, ledgerTotals, ledgerRows,
  setConnectAccount, setConnectStatus, getSetting, setSetting, priceGet, pricePut, pricePrune,
  createLoginCode, getLoginCode, checkLoginCode, deleteLoginCode,
  getStreak, saveStreak,
  getRisk, saveRisk, RISK_DEFAULTS,
  getPaper, openPaper, clearPaper, setCash, listPositions, savePosition, dropPosition, addFill, listFills,
  listWatch, listWatchFull, addWatch, removeWatch, setWatchLevels,
  listAlerts, addAlert, removeAlert, markTriggered, claimOnce, releaseOnce,
  listUsers, counts,
  addMarks, countMarks, purgeMarks, setTrialRisk,
  setPro, setFree, clearStripeSub, setPause, findByStripeSub, setCustomer, listSubscribers,
};
