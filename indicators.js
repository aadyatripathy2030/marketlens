// Pure technical-analysis math — no I/O, no deps, so it can be unit-tested.
// A "forecast" here is a naive least-squares trend projection. It is NOT a
// reliable price prediction; markets are not predictable from past prices alone.

// Simple moving average of the last n values.
function sma(a, n) {
  if (!Array.isArray(a) || a.length < n || n <= 0) return null;
  let s = 0;
  for (let i = a.length - n; i < a.length; i++) s += a[i];
  return s / n;
}

// Relative Strength Index, Wilder's smoothing (the standard form).
// The previous implementation averaged only the last `period` bars, which is a
// different indicator: it discards all earlier history, is far noisier, and
// disagrees with every charting platform. Wilder seeds with a simple average
// and then smooths, so the whole series informs the value.
function rsi(closes, period) {
  period = period || 14;
  if (!Array.isArray(closes) || closes.length <= period) return null;
  let gain = 0, loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d >= 0) gain += d; else loss -= d;
  }
  let avgG = gain / period, avgL = loss / period;
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    avgG = (avgG * (period - 1) + (d > 0 ? d : 0)) / period;
    avgL = (avgL * (period - 1) + (d < 0 ? -d : 0)) / period;
  }
  if (avgL === 0) return avgG === 0 ? 50 : 100;
  const rs = avgG / avgL;
  return Math.round((100 - 100 / (1 + rs)) * 10) / 10;
}

// Least-squares line over the series; project `days` points forward.
function linearForecast(closes, days) {
  const n = closes ? closes.length : 0;
  if (n < 2) return { forecast: [], slope: 0 };
  let sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (let i = 0; i < n; i++) { sx += i; sy += closes[i]; sxx += i * i; sxy += i * closes[i]; }
  const denom = n * sxx - sx * sx;
  const slope = denom === 0 ? 0 : (n * sxy - sx * sy) / denom;
  const intercept = (sy - slope * sx) / n;
  const forecast = [];
  for (let d = 1; d <= days; d++) forecast.push(Math.round((intercept + slope * (n - 1 + d)) * 100) / 100);
  return { forecast, slope };
}

// Combine the indicators into a plain-English signal.
function computeSignal(closes) {
  const s20 = sma(closes, 20), s50 = sma(closes, 50), r = rsi(closes, 14);
  let label = 'Neutral', reason = 'Not enough clear signal.';
  if (s20 != null && s50 != null && r != null) {
    const up = s20 > s50;
    if (up && r < 70) { label = 'Leans up'; reason = 'Short-term average is above the long-term average (uptrend), and momentum is not overbought.'; }
    else if (!up && r > 30) { label = 'Leans down'; reason = 'Short-term average is below the long-term average (downtrend), and momentum is not oversold.'; }
    else if (r >= 70) { label = 'Neutral'; reason = 'Uptrend, but RSI is overbought (>70) — pullback risk.'; }
    else if (r <= 30) { label = 'Neutral'; reason = 'Downtrend, but RSI is oversold (<30) — possible bounce.'; }
  }
  return { label, reason, sma20: s20, sma50: s50, rsi: r };
}

// Deterministic demo price series for a symbol (seeded random walk) — used when
// no market-data API key is configured, so the tool runs without a key.
function demoCloses(symbol, n) {
  n = n || 140;
  let seed = 0;
  const str = String(symbol || 'DEMO').toUpperCase();
  for (let i = 0; i < str.length; i++) seed = (seed * 31 + str.charCodeAt(i)) >>> 0;
  function rnd() { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; }
  let price = 40 + (seed % 360);            // start $40–$400, stable per symbol
  const drift = (rnd() - 0.45) * 0.35;      // slight upward bias
  const vol = 0.8 + rnd() * 1.6;            // daily volatility %
  const out = [];
  for (let i = 0; i < n; i++) {
    const change = drift + (rnd() - 0.5) * vol * 2;
    price = Math.max(1, price * (1 + change / 100));
    out.push(Math.round(price * 100) / 100);
  }
  return out;
}

// ---- Strategy-aware analysis --------------------------------------------
// Each strategy reads the same price history through a different lens:
// which moving averages matter, which RSI period, how far to project, and how
// to interpret the setup. Every strategy carries its own risk note.
// Two timeframes. Day trading can be traded long OR short (a direction);
// long-term investing is long-only.
const STRAT = {
  daytrade: { fast: 5,  slow: 10,  rsiP: 7,  horizon: 3,  fwWindow: 15,  fastLabel: 'SMA 5',  slowLabel: 'SMA 10' },
  longterm: { fast: 50, slow: 200, rsiP: 14, horizon: 30, fwWindow: 120, fastLabel: 'SMA 50', slowLabel: 'SMA 200' },
};

const RISK = {
  daytrade: 'High risk. Most day traders lose money over time, and short-term signals are noisier than long-term ones.',
  longterm: 'Even long-term trends reverse, and past performance does not guarantee future returns. Diversify; do your own research.',
};
const SHORT_RISK = ' Selling short adds UNLIMITED loss potential — a stock can keep rising with no ceiling — plus borrow fees, margin calls, and short-squeeze risk.';

// Normalize a direction; long-term is always long.
function dirOf(strategy, direction) { return strategy === 'longterm' ? 'long' : (direction === 'short' ? 'short' : 'long'); }
function riskFor(strategy, direction) { return RISK[strategy] + (dirOf(strategy, direction) === 'short' ? SHORT_RISK : ''); }

function signalFor(strategy, direction, fast, slow, r) {
  if (strategy === 'longterm') {
    if (fast == null || slow == null) return { label: 'Not enough history', tone: 'neutral', reason: 'Need ~200 days of data for a long-term read.' };
    return fast > slow
      ? { label: 'Long-term uptrend', tone: 'bullish', reason: 'The 50-day average is above the 200-day (a "golden cross" regime) — the long-term trend is up.' }
      : { label: 'Long-term downtrend', tone: 'bearish', reason: 'The 50-day average is below the 200-day (a "death cross" regime) — the long-term trend is down.' };
  }
  // day trading
  if (fast == null || slow == null || r == null) return { label: 'Not enough data', tone: 'neutral', reason: 'Need more history.' };
  const down = fast < slow;
  if (dirOf(strategy, direction) === 'short') {
    if (down && r >= 70) return { label: 'Sell setup: Elevated', tone: 'bearish', reason: 'Short-term downtrend with an overbought bounce (RSI > 70) — the kind of spot sellers look to fade. Watch for a squeeze if momentum flips.' };
    if (down && r > 45) return { label: 'Sell setup: Elevated', tone: 'bearish', reason: 'The 5-day average is below the 10-day and momentum is not oversold yet — room to keep falling.' };
    if (down) return { label: 'Sell setup: Moderate', tone: 'neutral', reason: 'Short-term downtrend, but RSI is nearing oversold — selling here fights a possible bounce.' };
    return { label: 'Sell setup: Weak', tone: 'neutral', reason: 'Short-term momentum is up — selling fights the trend, which is dangerous.' };
  }
  if (r >= 75) return { label: 'Overbought', tone: 'neutral', reason: 'RSI(7) is very high (> 75) — short-term price is stretched, pullback risk.' };
  if (r <= 25) return { label: 'Oversold', tone: 'neutral', reason: 'RSI(7) is very low (< 25) — short-term price is stretched, possible bounce.' };
  return down
    ? { label: 'Momentum: Down', tone: 'bearish', reason: 'The 5-day average is below the 10-day — short-term momentum is down.' }
    : { label: 'Momentum: Up', tone: 'bullish', reason: 'The 5-day average is above the 10-day — short-term momentum is up.' };
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// Aggregate the indicators into a single mechanical Buy/Sell/Hold rating.
// This is a weighted score of trend (MA gap), momentum (RSI), and the naive
// projection slope — the same kind of "technical rating" trading sites show.
// It is NOT advice and is frequently wrong; the score is just transparency.
function verdict(strategy, direction, fast, slow, r, slope, last) {
  // Three sub-signals, each squashed to [-1, 1], then weighted into a
  // −100…+100 score: trend (MA gap), momentum (RSI), projection (slope).
  let trendSig = 0, momSig = 0, projSig = 0;
  if (fast != null && slow != null && slow !== 0) trendSig = Math.tanh(((fast - slow) / slow) * 100 / 1.5);
  if (r != null) { momSig = clamp((r - 50) / 20, -1, 1); if (r > 72) momSig *= 0.6; } // haircut when overbought
  if (slope != null && last) projSig = Math.tanh((slope / last) * 100 * 5);
  const score = Math.round(clamp((0.5 * trendSig + 0.3 * momSig + 0.2 * projSig) * 100, -100, 100));

  const parts = [];
  if (fast != null && slow != null) parts.push(fast > slow ? 'trend up' : 'trend down');
  if (r != null) parts.push(r >= 70 ? 'overbought' : r <= 30 ? 'oversold' : r > 50 ? 'firm momentum' : 'soft momentum');
  if (slope != null) parts.push(slope > 0 ? 'projection higher' : 'projection lower');
  const rationale = parts.join(', ');
  const mag = Math.abs(score);
  const strength = mag >= 60 ? 'Strong' : mag >= 38 ? 'Moderate' : 'Weak';
  const TH = 22;

  if (dirOf(strategy, direction) === 'short') {
    // A negative score (downside expected) is the favourable case for a sell/short.
    if (score <= -TH) return { action: 'Bearish', strength, tone: 'bearish', score, rationale };
    if (score >= TH) return { action: 'Against the trend', strength: '', tone: 'neutral', score, rationale };
    return { action: 'No clear signal', strength: '', tone: 'neutral', score, rationale };
  }
  if (score >= TH) return { action: 'Bullish', strength, tone: 'bullish', score, rationale };
  if (score <= -TH) return { action: 'Bearish', strength, tone: 'bearish', score, rationale };
  return { action: 'Mixed', strength: '', tone: 'neutral', score, rationale };
}

function analyze(closes, strategy, direction) {
  const cfg = STRAT[strategy] ? strategy : 'daytrade';
  const dir = dirOf(cfg, direction);
  const c = STRAT[cfg];
  const fastVal = sma(closes, c.fast);
  const slowVal = sma(closes, c.slow);
  const r = rsi(closes, c.rsiP);
  const { forecast, slope } = linearForecast(closes.slice(-c.fwWindow), c.horizon);
  const last = closes[closes.length - 1];
  return {
    strategy: cfg, direction: dir,
    maFast: { period: c.fast, label: c.fastLabel, value: fastVal },
    maSlow: { period: c.slow, label: c.slowLabel, value: slowVal },
    rsi: r, rsiPeriod: c.rsiP,
    forecast, slope, horizon: c.horizon,
    signal: signalFor(cfg, dir, fastVal, slowVal, r),
    verdict: verdict(cfg, dir, fastVal, slowVal, r, slope, last),
    risk: riskFor(cfg, dir),
  };
}

// Deterministic demo OHLC candles (seeded walk) — used when no market-data key
// is set. Same seeding idea as demoCloses but emits open/high/low/close.
function demoCandles(symbol, n) {
  n = n || 260;
  let seed = 0;
  const str = String(symbol || 'DEMO').toUpperCase();
  for (let i = 0; i < str.length; i++) seed = (seed * 31 + str.charCodeAt(i)) >>> 0;
  function rnd() { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; }
  const r2 = (x) => Math.round(x * 100) / 100;
  let price = 40 + (seed % 360);
  const base = price;                        // anchor for gentle mean-reversion
  const drift = (rnd() - 0.45) * 0.15;
  const vol = 0.8 + rnd() * 1.6;
  const out = [];
  for (let i = 0; i < n; i++) {
    const open = price;
    // Pull weakly toward the anchor so multi-year series stay realistic.
    const revert = ((base - price) / price) * 1.2;
    const change = drift + revert + (rnd() - 0.5) * vol * 2;
    price = Math.max(1, price * (1 + change / 100));
    const close = price;
    const hi = Math.max(open, close) * (1 + rnd() * vol / 200);
    const lo = Math.min(open, close) * (1 - rnd() * vol / 200);
    const volume = Math.round((0.6 + rnd() * 0.8) * 5e6 * (1 + Math.abs(change) / 5));
    out.push({ o: r2(open), h: r2(hi), l: r2(lo), c: r2(close), v: volume });
  }
  return out;
}

// ---- Extended indicator suite (all pure, for the Deep AI Analysis page) ----
const avg = (a) => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;

// Exponential moving average — full series (nulls until seeded).
function ema(vals, period) {
  if (!vals || vals.length < period) return [];
  const k = 2 / (period + 1);
  const out = new Array(vals.length).fill(null);
  let prev = avg(vals.slice(0, period));
  out[period - 1] = prev;
  for (let i = period; i < vals.length; i++) { prev = vals[i] * k + prev * (1 - k); out[i] = prev; }
  return out;
}
const emaLast = (vals, p) => { const e = ema(vals, p); return e.length ? e[e.length - 1] : null; };

// MACD (12, 26, 9): line, signal, histogram.
function macd(closes, fast = 12, slow = 26, sig = 9) {
  const ef = ema(closes, fast), es = ema(closes, slow);
  if (!ef.length || !es.length) return null;
  const macdLine = closes.map((_, i) => (ef[i] != null && es[i] != null) ? ef[i] - es[i] : null).filter(v => v != null);
  if (macdLine.length < sig) return null;
  const signalArr = ema(macdLine, sig);
  const line = macdLine[macdLine.length - 1];
  const signal = signalArr[signalArr.length - 1];
  return { line, signal, hist: line - signal };
}

// Bollinger Bands (20, 2σ) with %B position (0 = lower band, 1 = upper).
function bollinger(closes, period = 20, mult = 2) {
  if (closes.length < period) return null;
  const slice = closes.slice(-period);
  const mid = avg(slice);
  const sd = Math.sqrt(avg(slice.map(v => (v - mid) ** 2)));
  const upper = mid + mult * sd, lower = mid - mult * sd;
  const last = closes[closes.length - 1];
  return { upper, mid, lower, pctB: upper === lower ? 0.5 : (last - lower) / (upper - lower) };
}

// Average True Range, Wilder's smoothing (the standard form). A plain average
// of the last `period` true ranges is a different, noisier number — and since
// ATR sizes the stop-loss levels, that fed straight through to the exits.
function atr(candles, period = 14) {
  if (candles.length < period + 1) return null;
  const trs = [];
  for (let i = 1; i < candles.length; i++) {
    const h = candles[i].high, l = candles[i].low, pc = candles[i - 1].close;
    trs.push(Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)));
  }
  if (trs.length < period) return null;
  let a = avg(trs.slice(0, period));
  for (let i = period; i < trs.length; i++) a = (a * (period - 1) + trs[i]) / period;
  return a;
}

// Rolling VWAP over the last `period` bars (volume-weighted average price).
function vwap(candles, period = 20) {
  const slice = candles.slice(-period).filter(c => c.volume > 0);
  if (!slice.length) return null;
  let pv = 0, vv = 0;
  slice.forEach(c => { const tp = (c.high + c.low + c.close) / 3; pv += tp * c.volume; vv += c.volume; });
  return vv ? pv / vv : null;
}

// Recent swing support (low) and resistance (high).
function supportResistance(candles, lookback = 60) {
  const slice = candles.slice(-lookback);
  if (!slice.length) return null;
  return { support: Math.min(...slice.map(c => c.low)), resistance: Math.max(...slice.map(c => c.high)) };
}

// Fibonacci retracement levels across the recent range.
function fibonacci(candles, lookback = 60) {
  const sr = supportResistance(candles, lookback);
  if (!sr) return null;
  const hi = sr.resistance, lo = sr.support, d = hi - lo;
  return { high: hi, low: lo, levels: { '0.0%': hi, '23.6%': hi - d * 0.236, '38.2%': hi - d * 0.382, '50.0%': hi - d * 0.5, '61.8%': hi - d * 0.618, '100.0%': lo } };
}

// Volatility: stdev of daily returns, daily and annualized (%).
function volatility(closes, period = 20) {
  if (closes.length < period + 1) return null;
  const rets = [];
  // A zero or missing previous close divides to Infinity/NaN and poisons every
  // number downstream, so those bars are skipped rather than propagated.
  for (let i = closes.length - period; i < closes.length; i++) {
    const prev = closes[i - 1];
    if (!Number.isFinite(prev) || prev === 0 || !Number.isFinite(closes[i])) continue;
    rets.push((closes[i] - prev) / prev);
  }
  if (rets.length < 2) return null;
  const m = avg(rets);
  const daily = Math.sqrt(avg(rets.map(r => (r - m) ** 2)));
  if (!Number.isFinite(daily)) return null;
  return { daily: daily * 100, annual: daily * Math.sqrt(252) * 100 };
}

// Trend strength 0–100 via R² of a linear fit (how cleanly price trends).
function trendStrength(closes, lookback = 30) {
  const s = closes.slice(-lookback), n = s.length;
  if (n < 3) return null;
  let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
  for (let i = 0; i < n; i++) { sx += i; sy += s[i]; sxx += i * i; syy += s[i] * s[i]; sxy += i * s[i]; }
  const num = n * sxy - sx * sy;
  const den = Math.sqrt((n * sxx - sx * sx) * (n * syy - sy * sy));
  const r = den ? num / den : 0;
  return { strength: Math.round(r * r * 100), direction: num >= 0 ? 'up' : 'down' };
}

// Everything the Deep Analysis page needs, computed from OHLCV candles.
function techReport(candles) {
  const closes = candles.map(c => c.close);
  const last = closes[closes.length - 1];
  const vol20 = candles.slice(-20).map(c => c.volume).filter(v => v);
  return {
    price: last,
    rsi14: rsi(closes, 14),
    sma: { 20: sma(closes, 20), 50: sma(closes, 50), 200: sma(closes, 200) },
    ema: { 20: emaLast(closes, 20), 50: emaLast(closes, 50) },
    macd: macd(closes),
    bollinger: bollinger(closes),
    vwap: vwap(candles),
    atr: atr(candles),
    supportResistance: supportResistance(candles),
    fibonacci: fibonacci(candles),
    volatility: volatility(closes),
    trend: trendStrength(closes),
    volume: candles[candles.length - 1].volume,
    avgVolume: vol20.length ? avg(vol20) : null,
  };
}

// Composite AI rating (0–100) from the technicals — explainable, not black-box.
function overallRating(rep) {
  const { sma, ema, macd, bollinger, vwap, rsi14, trend, price } = rep;
  // Five INDEPENDENT groups, each counted once.
  //
  // The previous version spent 56% of its weight on four different views of the
  // same short-versus-medium trend (SMA20/50, EMA20/50, MACD, price vs VWAP),
  // then reported "confidence" from how many of those eight inputs agreed. They
  // agreed because they were one idea repeated, so confidence was near-100 by
  // construction. Grouping them means agreement now compares things that can
  // genuinely disagree.
  const groups = [];
  // abstain marks a group that could be computed but has nothing to say. It
  // still counts as present for the data-sufficiency floor below, and is kept
  // out of the weighted mean and the agreement count -- leaving a no-opinion
  // group in either would quietly drag the score toward the middle and make it
  // look like a dissenter.
  const add = (name, v, w, abstain) => {
    if (v != null && Number.isFinite(v)) groups.push({ name, v: clamp(v, -1, 1), w, abstain: !!abstain });
  };
  const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;

  // 1. Trend. Scaled by how far apart the averages are, not a binary cross: a
  //    0.05% gap and a 5% gap used to score identically.
  const t = [];
  if (sma[20] != null && sma[50] != null) t.push(clamp((sma[20] - sma[50]) / (price * 0.02), -1, 1));
  if (ema[20] != null && ema[50] != null) t.push(clamp((ema[20] - ema[50]) / (price * 0.02), -1, 1));
  if (macd && macd.hist != null) t.push(clamp(macd.hist / (price * 0.01), -1, 1));
  if (vwap != null) t.push(clamp((price - vwap) / (price * 0.02), -1, 1));
  if (t.length) add('trend', mean(t), 0.34);

  // 2. Long-term trend.
  if (sma[50] != null && sma[200] != null) add('long trend', (sma[50] - sma[200]) / (price * 0.04), 0.22);

  // 3. Momentum. A hump: nothing at RSI 50, strongest around 60/40 where a move
  //    is running cleanly, fading back to nothing once it is stretched. The
  //    curve before that one peaked at RSI 90, so the score called a stretched
  //    chart maximally bullish while the written read beside it said
  //    "overbought, pullback risk".
  //
  //    Two things were wrong with the hump that replaced it, and together they
  //    were the main reason symbols bunched around 50.
  //
  //    Its peak value was 0.278, not 1 -- |d|*(1-0.9|d|) maxes at 1/3.6 -- so a
  //    group declared at 0.22 of the weight could only ever move the score by
  //    3.1 points of its intended 11. Across twenty real symbols the term never
  //    once left the range -0.28..+0.28.
  //
  //    And past RSI 72.2 the factor went negative and kept growing, so a stock
  //    with powerful upward momentum was handed a maximally *bearish* momentum
  //    reading. Being stretched is what group 4 below is for; counting it twice,
  //    under the wrong name, is not the independence this grouping exists for.
  //
  //    Normalised against its own peak so the group spans the weight it is
  //    given, and floored at zero past the extremes instead of inverting.
  if (rsi14 != null) {
    const d = (rsi14 - 50) / 20;
    const HUMP_PEAK = 1 / 3.6;                  // max of |d|*(1-0.9|d|), at |d| = 1/1.8
    const hump = Math.abs(d) * (1 - Math.abs(d) * 0.9);
    add('momentum', Math.sign(d) * clamp(Math.max(0, hump) / HUMP_PEAK, 0, 1), 0.22);
  }

  // 4. Stretch: sitting on a band edge is a caution, not a confirmation.
  //
  //    This had the same two faults the momentum group had. -(pctB-0.5)*1.2
  //    only reaches 0.60 with price exactly on a band -- a genuine extreme --
  //    so a group declared at 0.12 of the weight spent most of its life well
  //    under half of it. And it cast a directional vote across the whole
  //    middle of the bands, where nothing is stretched at all: on 34% of real
  //    bars price sits between 0.3 and 0.7 and the term still voted against
  //    the trend. Since every other group reads the trend, that made this one
  //    a built-in dissenter rather than an independent view -- it agreed with
  //    the trend on 4 of 20 real symbols -- which both squeezed the scale
  //    toward 50 and held the agreement count down.
  //
  //    The bands are two standard deviations wide, so one standard deviation
  //    is the natural line between drifting and stretched. Inside it the group
  //    abstains, which is what "not a confirmation" has to mean; from there it
  //    ramps to its full weight at the band. The site's own RSI lesson makes
  //    this argument already: in a strong trend price can sit stretched for
  //    months, so being above the middle is not by itself bearish.
  if (bollinger) {
    const x = (bollinger.pctB - 0.5) * 2;             // 0 mid band, +/-1 at a band
    const beyond = (Math.abs(x) - 0.5) / 0.5;         // 0 at one sigma, 1 at the band
    add('stretch', beyond > 0 ? -Math.sign(x) * clamp(beyond, 0, 1) : 0, 0.12, beyond <= 0);
  }

  // 5. How cleanly it is trending at all.
  if (trend) add('trend quality', (trend.strength / 100) * (trend.direction === 'up' ? 1 : -1), 0.10);

  // Data sufficiency. The weights below are renormalised over whichever groups
  // could be computed, so on a very short history two groups drove the whole
  // scale: ten bars of a rising series returned score 100, "Strong buy", and
  // reported its agreement as 2 of 2 — 100% — while three of the five groups
  // had no data at all. That is the same "confidence near-100 by construction"
  // problem the grouping above was introduced to kill, arriving by a different
  // route. Below the floor there is no reading to give, so none is given.
  const GROUPS_POSSIBLE = 5;
  const MIN_GROUPS = 3;
  if (groups.length < MIN_GROUPS) {
    return {
      score: null, label: 'Not enough history', tone: 'neutral',
      confidence: null, risk: 'Unknown', agreeing: null,
      groupCount: groups.length, groupsPossible: GROUPS_POSSIBLE,
      insufficient: true, groups,
    };
  }

  const voting = groups.filter(g => !g.abstain);
  const wsum = voting.reduce((a, g) => a + g.w, 0) || 1;
  const bull = voting.reduce((a, g) => a + g.v * g.w, 0) / wsum;
  const score = Math.round(clamp(50 + 50 * bull, 0, 100));

  // Thresholds calibrated so the labels actually partition: the old scale
  // returned Strong Buy on 30% of all bars, which tells a reader nothing.
  // Named for what the score measures, not for what to do about it. Across
  // 36,524 observations in 2026-09, and 7,870 more on current code in 2026-09,
  // this score showed no relationship with forward returns — "Strong Buy"
  // preceded below-average returns at both horizons tested. It does reliably
  // describe how aligned the indicators are, so that is what it now says.
  // Named buy / sell rather than bullish / bearish. Same thresholds, same
  // bands, same numbers -- only the wording. The score still describes how far
  // the indicators agree, and still has no measured relationship with forward
  // returns, which is why the separate Buy / Sell / Hold badge is driven by
  // historicalEdge() and not by this.
  // Lean words, not buy and sell words. This score describes which way the
  // indicators point; the measured Buy / Sell / Hold beside it is the only
  // thing on the page allowed to use those words, and when the two disagreed
  // in the same vocabulary the page read as contradicting itself.
  const label = score >= 72 ? 'Strongly up' : score >= 58 ? 'Leans up' : score >= 42 ? 'Mixed' : score >= 28 ? 'Leans down' : 'Strongly down';
  const tone = score >= 58 ? 'bullish' : score <= 41 ? 'bearish' : 'neutral';

  // Agreement is now a countable fact — how many of the independent groups
  // lean the same way as the total — not a percentage implying precision.
  const dir = Math.sign(bull);
  const agreeing = voting.filter(g => Math.sign(g.v) === dir && g.v !== 0).length;
  const confidence = voting.length ? Math.round((agreeing / voting.length) * 100) : 0;

  const annual = rep.volatility ? rep.volatility.annual : null;
  const risk = annual == null ? 'Unknown' : annual < 25 ? 'Low' : annual < 45 ? 'Moderate' : annual < 70 ? 'High' : 'Very High';
  return { score, label, tone, confidence, risk, agreeing,
    groupCount: voting.length, groupsPossible: GROUPS_POSSIBLE, insufficient: false, groups };
}

// Probabilistic forecast bands (±1σ ≈ 68% range) per horizon, in trading days.
// ---- Historical base rate ----
// The score is an opinion. This is a measurement: walk this symbol's own past,
// find the bars where it looked roughly like it does now, and report what
// actually happened next — next to what happened on an average bar, so the
// reader can see whether the setup added anything at all. Usually it does not,
// and saying so is the point.
// The indicator score at each sampled past bar, worked out once per series
// (Dec 3 2026). A reading asks for the 20-day and the 1-day edge, and both
// walk the same past bars, so this used to run about 1,600 indicator reports
// twice over. Keyed on the candles array, so it lives exactly as long as it.
const pastScoreMemo = new WeakMap();
function pastScoreAt(candles, i, WINDOW) {
  let m = pastScoreMemo.get(candles);
  if (!m) { m = new Map(); pastScoreMemo.set(candles, m); }
  const k = i + ':' + WINDOW;
  if (m.has(k)) return m.get(k);
  let v;
  try { const past = overallRating(techReport(candles.slice(i - WINDOW, i + 1))); v = past && past.score != null ? past.score : null; }
  catch (e) { v = undefined; }   // failed: skipped, as before
  m.set(k, v);
  return v;
}

function historicalEdge(candles, score, horizon, opts) {
  const H = horizon || 20;
  const o = opts || {};
  const WINDOW = o.window || 260;          // enough history for SMA200
  const STEP = o.step || 3;                // sample every Nth bar; adjacent bars are near-duplicates
  const BAND = o.band || 10;               // "looked like this" = score within +/- BAND
  if (!Array.isArray(candles) || candles.length < WINDOW + H + 60) return null;

  const matched = [], all = [];
  for (let i = WINDOW; i + H < candles.length - 1; i += STEP) {
    const c0 = candles[i].close, c1 = candles[i + H].close;
    if (!(c0 > 0) || !(c1 > 0)) continue;
    const fwd = c1 / c0 - 1;
    all.push(fwd);
    const ps = pastScoreAt(candles, i, WINDOW);
    if (ps === undefined) continue;
    if (ps != null && Math.abs(ps - score) <= BAND) matched.push(fwd);
  }
  if (matched.length < 20 || all.length < 40) return null;
  const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
  const winRate = (a) => a.filter(v => v > 0).length / a.length * 100;
  const mMatched = mean(matched);
  const sdMatched = Math.sqrt(
    matched.reduce((s, v) => s + (v - mMatched) * (v - mMatched), 0) / Math.max(1, matched.length - 1));
  return {
    horizon: H,
    n: matched.length,
    winRate: Math.round(winRate(matched) * 10) / 10,
    meanReturn: Math.round(mean(matched) * 1000) / 10,
    baseWinRate: Math.round(winRate(all) * 10) / 10,
    baseMeanReturn: Math.round(mean(all) * 1000) / 10,
    // The honest headline: did the setup beat simply being invested?
    edge: Math.round((mean(matched) - mean(all)) * 1000) / 10,
    // Standard error of the matched mean, in the same points as edge, so a
    // caller can ask whether that gap is bigger than its own noise before
    // calling it anything.
    se: Math.round((sdMatched / Math.sqrt(matched.length)) * 10000) / 100,
  };
}

// A Buy / Sell / Hold signal taken only from what has been measured on this
// symbol's own past.
//
// The indicator score deliberately does not feed this. That score was
// backtested twice -- 36,524 walk-forward observations on 20 years of bars,
// then 7,870 more against the current code -- and has no relationship with
// forward returns; it is mildly inverted, with bars it scored most bullish
// going on to return less than the base rate. So it is not allowed to tell
// anyone to buy. This asks the narrower question that does have an answer:
// when this symbol last looked like this, what happened next, measured
// against this symbol's own base rate.
//
// It says Hold whenever the gap is inside the noise, which is most of the
// time, and nothing at all when there is too little history to measure.
function edgeSignal(e) {
  if (!e || e.n < 30 || e.se == null) return null;
  const span = `over the next ${e.horizon} bars, across ${e.n} past occurrences on this symbol`;
  const by = Math.abs(e.edge).toFixed(1);
  // Half a return point, or one standard error if that is larger. On a long
  // history the standard error shrinks to almost nothing, and a gap of a few
  // tenths of a point was being called a Sell; that is not a difference
  // anyone could trade. The win rate has to agree with the return as well,
  // so one outlier move cannot carry the call on its own.
  const margin = Math.max(0.5, e.se);
  if (e.edge >= margin && e.winRate >= e.baseWinRate)
    return { action: 'Buy', tone: 'bullish',
      why: `Setups like this beat this symbol's base rate by ${by} points ${span}.` };
  if (e.edge <= -margin && e.winRate <= e.baseWinRate)
    return { action: 'Sell', tone: 'bearish',
      why: `Setups like this lagged this symbol's base rate by ${by} points ${span}.` };
  return { action: 'Hold', tone: 'neutral',
    why: `The gap from this symbol's base rate is inside the margin of error ${span}.` };
}

// The verdict: the one Buy / Sell / Hold shown everywhere on a chart. The
// indicators make it -- a score that leans up is a Buy, one that leans down
// is a Sell, the middle is a Hold. The measured record can hold it back to
// Hold, and only in one way: when edgeSignal, the same test the measured
// sentence uses, reads the opposite direction. One rule, so the chip at the
// top, the badge in the gauge card and the sentence beneath it can never
// disagree with each other.
// The chance to state. How often similar setups rose on a symbol's past is
// a noisy guide to the next one: tested on 111 large US stocks, a reading of
// "rose 67 in 100" was followed by a rise 55 times in 100, about the
// symbol's usual rate. So the setup's rate is pulled toward the usual rate,
// harder when it rests on fewer cases: usual + n / (n + 1000) x (setup -
// usual). With a typical 280 cases that keeps about a fifth of the gap.
// 1000 was chosen on 2006-2015. On 2016-2026 the stated chances then sat 2.4
// points from what happened on average (3.9 before), and 2.1 for crypto (5.9
// before), and scored better than quoting the usual rate alone.
const CHANCE_K = 1000;
function calibratedChance(e) {
  if (!e || !(e.n > 0)) return null;
  return e.baseWinRate + e.n / (e.n + CHANCE_K) * (e.winRate - e.baseWinRate);
}
function headlineCall(rating, e) {
  if (!rating || rating.score == null) return null;
  // The indicators' lean, described rather than prescribed. Tested on
  // 2016-2026 prices, neither the lean nor any of six textbook chart rules
  // told you which way a large stock would go better than chance, so this
  // never says Buy or Sell. What it can say honestly is how often the price
  // rose after setups like this on this symbol, next to how often it rose on
  // any day: the reader sees the gap, or that there is none.
  // `action` stays Buy/Sell/Hold for code that keys on the lean.
  const lean = rating.score >= 58 ? 'Buy' : rating.score < 42 ? 'Sell' : 'Hold';
  const label = lean === 'Buy' ? 'Leans up' : lean === 'Sell' ? 'Leans down' : 'Mixed';
  const tone = lean === 'Buy' ? 'bullish' : lean === 'Sell' ? 'bearish' : 'neutral';
  const ind = lean === 'Hold' ? 'Trend and momentum point different ways.'
    : `Trend and momentum point ${lean === 'Buy' ? 'up' : 'down'}.`;
  if (!e || !(e.n >= 30)) {
    return { action: lean, label, tone, confirmed: false, vetoed: false, freq: null,
      why: `${ind} There is not enough history on this symbol to say how setups like this turned out.` };
  }
  const up = Math.round(e.winRate), base = Math.round(e.baseWinRate);
  const est = Math.round(calibratedChance(e));
  const sig = edgeSignal(e);
  const gap = sig && sig.action !== 'Hold'
    ? (sig.action === 'Buy' ? ' That is more often than usual.' : ' That is less often than usual.')
    : ' That is about the same as any day, so the setup has not told you much here.';
  const estLine = est === up ? ''
    : ` Gaps like that have mostly not lasted when tested on later years, so the fairer chance for this time is about ${est} in 100.`;
  return {
    action: lean, label, tone, vetoed: false,
    confirmed: !!(sig && sig.action === lean),
    freq: { up, base, est, n: e.n, horizon: e.horizon },
    why: `${ind} After ${e.n} past setups like this on this symbol, the price was higher ${e.horizon} ${e.unit || 'bars'} later about ${up} times in 100. On any day it was ${base} in 100.${gap}${estLine}`,
  };
}

// Where the price is likely to be, as a range that holds 8 times in 10.
// Centred on today's price: a trend line extended forward was tested and
// missed by more than "no change" at every horizon, by 20x at a year.
//
// Width = daily volatility x the square root of the horizon x a multiplier
// for each side. Volatility blends the last 20 days with the last year: half
// and half for tomorrow and a week, and 20/80 from a month on, because quiet
// and stormy spells both fade (the even blend under-covered calm markets and
// over-covered stormy ones at longer horizons). The multipliers are the 10th
// and 90th percentiles of past moves measured in those units, on daily bars
// of 134 stocks, funds and coins.
//
// Each side then corrects itself on the symbol's own history: every past
// range is checked once its horizon has passed, and that side widens a little
// after a miss and narrows a little after a hit (adaptive conformal
// inference), so a symbol or a decade that runs hotter than the average is
// caught. Chosen on 2006-2015, tested once on 2016-2026: every side of every
// stock horizon missed 9.8% to 11.5% of the time against a 10% target, and
// calm and stormy markets were covered 75% to 82%. Before this change the
// upside missed up to 13% and calm markets at three months were covered 71%.
//
// Crypto trades every day, so its horizons count calendar days, and it stops
// at three months: six-month and one-year crypto ranges held only 68-72% in
// the test, on too few independent years to fix.
// Daily bars only; none of this means anything on other intervals.
const BAND_H = {
  stock:  [['Tomorrow', 1], ['1 week', 5], ['1 month', 21], ['3 months', 63], ['6 months', 126], ['1 year', 252]],
  crypto: [['Tomorrow', 1], ['1 week', 7], ['1 month', 30], ['3 months', 91]],
};
// [lower, upper] multiplier per horizon slot, fit on 2006-2026 after the
// method was fixed on earlier years (see above).
const BAND80 = [[-1.156, 1.185], [-1.185, 1.206], [-1.152, 1.23], [-1.105, 1.254], [-1.072, 1.31], [-1.002, 1.415]];
const ACI_ETA = 0.02;   // per-day step, divided by the square root of the horizon
// Weight on the 20-day volatility for a horizon slot.
const shortWeight = (slot) => slot >= 2 ? 0.2 : 0.5;
// Wider range on a day that shows one of the seven patterns that came before
// bigger moves (patterns.js sizeFlags). Without it the range held only 74-77%
// of the time after those days at 1 day to 1 month. Factors chosen on
// 2006-2015; on 2016-2026 coverage after those days rose to 79% for stocks
// (other days stayed at 80%) and the interval score improved at each of those
// horizons. Crypto, using the same factors untouched: 78/77/73% -> 82/80/75%.
// Beyond a month the gain was under a point, so no widening there.
const WIDEN = [1.18, 1.12, 1.06, 1, 1, 1];
// Stocks only: the VIX (the market's own priced-in volatility for the next
// month) against its average over the past year, raised to this power per
// slot. A VIX 30% above its year's average makes tomorrow's range about 14%
// wider; one 30% below makes it about 16% narrower. Without it the range held
// only 74-75% of the time when the VIX ran high and 83% when it ran low,
// 2016-2026; with it, 79-81% in both, for tomorrow, a week and a month.
// Chosen on 2006-2015. Not used past a month (VIX looks 30 days out, and the
// three-month and one-year ranges scored worse with it in the test) or for
// crypto (worse at every horizon). Each bar uses the last VIX close before
// that day, so nothing from the day itself leaks in.
const VIX_BETA = [0.5, 0.4, 0.4, 0, 0, 0];
// Crypto only, per slot: the one-month range missed upward rallies in the
// 2017 and 2020 booms and held 76% from 2016 to 2020. Widened by 10% (chosen
// on 2016-2020, the only crypto years before the test): from 2021 to 2026
// it held 80.9% instead of 79.9%, at the same interval score. Three months
// is left alone: the factor chosen on 2016-2020 over-covered afterwards.
const CRYPTO_K = [1, 1, 1.10, 1];

// Stocks, tomorrow and 1 week (Dec 2 2026): a HAR forecast replaces the
// blend above. HAR (Corsi 2009) regresses future variance on recent
// variance at three speeds (last day + week, month, year), here measured
// from each bar's open, high, low and close (overnight gap plus a Rogers-
// Satchell intraday term, the Yang-Zhang recipe), plus the VIX ratio and the
// last week's drop (volatility rises more after falls). Fit by least squares
// on 2006-2015 across 127 large US stocks and funds; the multipliers are the
// 10th/90th percentiles of moves in those units. Tested once on 2016-2026
// with the same self-correction, against the blend as shipped:
//   tomorrow: 80.0% -> 79.9% held, average width 4.05% -> 3.98% (1.7% narrower)
//   1 week:   79.7% -> 79.6% held, average width 9.40% -> 9.19% (2.2% narrower)
// It held 79-82% in calm and stormy markets, on pattern days and on funds.
// The pattern widening is not applied on top: HAR already sees those days
// (with it, pattern days held 84-85%). From a month on, HAR's calm/stormy
// balance was worse than the blend's, so the blend stays there; crypto too.
// Coefficients: [const, last day + 5-day mean, 22-day mean, 252-day mean
// (logs of daily variance), log VIX ratio, 5-day log return if negative].
const HAR = {
  0: { coef: [-2.6501, 0.35544, 0.071633, 0.47690, 1.11667, -3.01880], mult: [-2.46953, 2.55657] },
  1: { coef: [-1.49523, 0.25617, 0.116482, 0.52441, 0.98334, -2.77994], mult: [-1.38337, 1.46578] },
};
// Swing-trade holds (Dec 2 2026): the same HAR fit for each hold of 2 to 13
// trading days, the ranges the "Your swing trade" card shows. Fit on
// 2006-2015, tested once on 2016-2026 against the blend as shipped: average
// width 2-4% narrower and a better interval score at every length, held
// 79.1-79.8%, calm markets 78.3-79.3% and stormy 81.5-82.2%. From 14 to 20
// days HAR held only 77.7-78.2% in calm markets (the blend, 79.3-79.9%), so
// those holds keep the blend. 5 days is the 1-week fit above, refit to the
// same numbers.
const HAR_BY_DAYS = {
  1: HAR[0], 5: HAR[1],
  2: { coef: [-1.83792, 0.31238, 0.0877, 0.50983, 1.07398, -3.08741], mult: [-1.70793, 1.77548] },
  3: { coef: [-1.6123, 0.29447, 0.09863, 0.51453, 1.02959, -2.9273], mult: [-1.51219, 1.58931] },
  4: { coef: [-1.5557, 0.26041, 0.1194, 0.51893, 0.99563, -2.89424], mult: [-1.43188, 1.50994] },
  6: { coef: [-1.47888, 0.24349, 0.12799, 0.52092, 0.94706, -2.62816], mult: [-1.34263, 1.43527] },
  7: { coef: [-1.45269, 0.23972, 0.12623, 0.52492, 0.93502, -2.50967], mult: [-1.31282, 1.41167] },
  8: { coef: [-1.4545, 0.23061, 0.13385, 0.52213, 0.91334, -2.43153], mult: [-1.28812, 1.39496] },
  9: { coef: [-1.44302, 0.22489, 0.13533, 0.52474, 0.89883, -2.38167], mult: [-1.2669, 1.38469] },
  10: { coef: [-1.44887, 0.21777, 0.14149, 0.52233, 0.87846, -2.38524], mult: [-1.24243, 1.37477] },
  11: { coef: [-1.44141, 0.21392, 0.14253, 0.52386, 0.86694, -2.31466], mult: [-1.23378, 1.36669] },
  12: { coef: [-1.44794, 0.20453, 0.15045, 0.52231, 0.84999, -2.2876], mult: [-1.22901, 1.36282] },
  13: { coef: [-1.4485, 0.19916, 0.15288, 0.52342, 0.84071, -2.2735], mult: [-1.22727, 1.35741] },
};
// Per-bar inputs for HAR from daily bars {open, high, low, close}.
function harSeries(bars) {
  const n = bars.length, dv = new Float64Array(n), neg5 = new Float64Array(n);
  const m5 = new Float64Array(n), m22 = new Float64Array(n), m252 = new Float64Array(n);
  for (let i = 1; i < n; i++) {
    const p = bars[i - 1].close, o = bars[i].open, c = bars[i].close;
    const h = Math.max(bars[i].high, o, c), l = Math.min(bars[i].low, o, c);
    const r = p > 0 && c > 0 ? Math.log(c / p) : 0;
    if (!(p > 0 && o > 0 && c > 0 && l > 0) || !(h > l)) { dv[i] = r * r; continue; }
    const g = Math.log(o / p), oc = Math.log(c / o);
    // An open far from both closes is a data seam (an unadjusted split or a
    // bad print), not a real gap: fall back to the close-to-close move.
    if (Math.abs(g) > 0.2 && Math.abs(r) < Math.abs(g) / 2) { dv[i] = r * r; continue; }
    dv[i] = g * g + 0.14 * oc * oc + 0.86 * (Math.log(h / c) * Math.log(h / o) + Math.log(l / c) * Math.log(l / o));
  }
  const mean = (len, out) => { let s = 0; for (let i = 1; i < n; i++) { s += dv[i]; if (i > len) s -= dv[i - len]; if (i >= len) out[i] = s / len; } };
  mean(5, m5); mean(22, m22); mean(252, m252);
  for (let i = 5; i < n; i++) { const a = bars[i - 5].close, b = bars[i].close; neg5[i] = a > 0 && b > 0 ? Math.min(0, Math.log(b / a)) : 0; }
  return { dv, m5, m22, m252, neg5 };
}
const lnv = (x) => Math.log(Math.max(x, 1e-10));
function harSd(hs, i, hp, vr) {
  const k = hp.coef;
  const z = k[0] + k[1] * lnv(hs.dv[i] + hs.m5[i]) + k[2] * lnv(hs.m22[i]) + k[3] * lnv(hs.m252[i])
    + k[4] * Math.log(vr > 0 ? vr : 1) + k[5] * hs.neg5[i];
  return hs.m252[i] > 0 ? Math.sqrt(Math.exp(z)) : 0;
}

// Rolling 20-day and 252-day volatility of daily log returns at every bar.
function volSeries(closes) {
  const n = closes.length, r = new Float64Array(n), s20 = new Float64Array(n), s252 = new Float64Array(n);
  for (let i = 1; i < n; i++) r[i] = closes[i] > 0 && closes[i - 1] > 0 ? Math.log(closes[i] / closes[i - 1]) : 0;
  const roll = (len, out) => {
    let s = 0, q = 0;
    for (let i = 1; i < n; i++) {
      s += r[i]; q += r[i] * r[i];
      if (i > len) { s -= r[i - len]; q -= r[i - len] * r[i - len]; }
      const m = Math.min(i, len);
      if (m >= 10) { const mu = s / m; out[i] = Math.sqrt(Math.max(0, (q - m * mu * mu) / (m - 1))); }
    }
  };
  roll(20, s20); roll(252, s252);
  return { s20, s252 };
}

// The 80% range for one horizon in bars, self-corrected on this series.
function bandFor(closes, vs, h, slot, o) {
  const flags = o && o.flags, crypto = !!(o && o.crypto);
  const vix = !crypto && o && o.vix && VIX_BETA[slot] ? o.vix : null, vb = VIX_BETA[slot];
  const n = closes.length, w = shortWeight(slot), [ml, mu] = BAND80[slot];
  const eta = ACI_ETA / Math.sqrt(h), wk = WIDEN[slot] || 1, ck = crypto ? (CRYPTO_K[slot] || 1) : 1;
  const hp = !crypto && o && o.har ? HAR_BY_DAYS[h] : null, hs = hp ? o.har : null;
  const sig = (i) => w * vs.s20[i] + (1 - w) * vs.s252[i];
  const [hl, hu] = hs ? hp.mult : [ml, mu];
  let aL = 0, aU = 0;
  // Replay exactly as tested: at each bar, first score the range made h bars
  // ago (as it stood then), then make today's with the current correction.
  const lo = new Float64Array(n), up = new Float64Array(n), made = new Uint8Array(n);
  for (let i = Math.min(260, n - 1); i < n; i++) {
    const j = i - h;
    if (j >= 0 && made[j]) {
      const y = Math.log(closes[i] / closes[j]);
      aL += eta * ((y < lo[j] ? 1 : 0) - 0.1);
      aU += eta * ((y > up[j] ? 1 : 0) - 0.1);
    }
    if (hs) {
      const v = harSd(hs, i, hp, o.vix ? o.vix[i] : 0); if (!(v > 0)) continue;
      const sd = v * Math.sqrt(h);
      lo[i] = hl * sd * Math.exp(aL); up[i] = hu * sd * Math.exp(aU); made[i] = 1;
      continue;
    }
    const v = sig(i); if (!(v > 0)) continue;
    const vr = vix ? vix[i] : 0;
    const sd = v * Math.sqrt(h) * (flags && flags[i] ? wk : 1) * ck * (vr > 0 ? Math.pow(vr, vb) : 1);
    lo[i] = ml * sd * Math.exp(aL); up[i] = mu * sd * Math.exp(aU); made[i] = 1;
  }
  if (!made[n - 1]) return null;
  const last = closes[n - 1];
  return { low: last * Math.exp(lo[n - 1]), high: last * Math.exp(up[n - 1]) };
}
const slotFor = (days, crypto) => {
  const hs = (crypto ? BAND_H.crypto : BAND_H.stock).map(x => x[1]);
  let k = 0; hs.forEach((x, i) => { if (Math.abs(x - days) < Math.abs(hs[k] - days)) k = i; });
  return k;
};
// The 80% range for any horizon in bars. Used by the forward record (20 days).
function rangeAt(closes, days, opts) {
  if (!closes || closes.length < 61 || !(closes[closes.length - 1] > 0)) return null;
  // HAR for 2-13 day holds when the full bars are given (see HAR_BY_DAYS).
  const bars = opts && opts.ohlc, crypto = !!(opts && opts.crypto);
  const o2 = !crypto && HAR_BY_DAYS[days] && Array.isArray(bars) && bars.length === closes.length && closes.length > 260
    ? Object.assign({}, opts, { har: harSeries(bars) }) : opts;
  const b = bandFor(closes, volSeries(closes), days, slotFor(days, crypto), o2);
  return opts && !opts.crypto ? widenForEarnings(b, closes[closes.length - 1], days, opts.earn) : b;
}
// ---- Earnings ----
// Ranges built from ordinary days are far too narrow over an earnings
// release. Tested Nov 23 2026 on 124 large US stocks (8-K item 2.02 dates
// from SEC EDGAR; rules set on 2006-2015, checked once on 2016-2026): the
// 80% range made the evening before a release held only 52% (next day),
// 55% (1 week) and 73% (1 month) of the time.
//
// The earnings move: the two-day move around a release (close before the
// filing day to close after it). 80% of releases moved less than EARN_C
// times the median of the stock's previous 8 releases: 80.0% on 2006-2015,
// 78.9% on 5,150 releases from 2016-2026.
const EARN_C = 2.064;
// The widening adds the earnings move's extra spread (beyond an ordinary
// two-day move) to the range in quadrature, times k for the horizon. `ahead`
// is a release still to come inside the window; `today` is one on the bar
// the range starts from (half the reaction may still be to come: most large
// companies report after the close). Out of sample, 2016-2026:
//   ahead: next day 51.8 -> 77.9%, 1 week 54.5 -> 77.5%, 1 month 72.7 -> 78.1%
//   today: next day 52.9 -> 78.5%, 1 week 68.0 -> 77.4%, 1 month 77.9 -> 79.4%
const EARN_K = { ahead: { 1: 0.40, 5: 0.80, 21: 0.45 }, today: { 1: 0.35, 5: 0.25, 21: 0.10 } };
// What this stock's past releases did, from its bars and the release dates.
// Needs 8 releases inside the bars. dates: ascending 'YYYY-MM-DD'.
function earningsMoves(bars, dates) {
  if (!Array.isArray(bars) || bars.length < 80 || !Array.isArray(dates)) return null;
  const day = bars.map(b => String(b.date || '').slice(0, 10)), px = bars.map(b => Number(b.close));
  const idxOf = (d) => { let lo = 0, hi = day.length; while (lo < hi) { const m = (lo + hi) >> 1; if (day[m] < d) lo = m + 1; else hi = m; } return lo; };
  const moves = []; let lastI = -99;
  for (const d of dates) {
    const i = idxOf(d);
    if (i < 1 || i + 1 >= px.length || i - lastI < 20 || !(px[i - 1] > 0) || !(px[i + 1] > 0)) continue;
    lastI = i;
    moves.push({ date: d, move: Math.log(px[i + 1] / px[i - 1]) });
  }
  if (moves.length < 8) return null;
  const last8 = moves.slice(-8), abs = last8.map(m => Math.abs(m.move)).sort((a, b) => a - b);
  const med = (abs[3] + abs[4]) / 2;
  // An ordinary two-day spread right now: 60 daily returns.
  const n = px.length, r = [];
  for (let k = n - 60; k < n; k++) if (k > 0 && px[k] > 0 && px[k - 1] > 0) r.push(Math.log(px[k] / px[k - 1]));
  if (r.length < 30) return null;
  const mu = r.reduce((a, b) => a + b, 0) / r.length;
  const sd2 = Math.sqrt(2 * r.reduce((a, b) => a + (b - mu) ** 2, 0) / (r.length - 1));
  const q = EARN_C * med, qn = 1.2816 * sd2;
  return {
    typical: Math.exp(med) - 1,            // median move, as a fraction
    range80: Math.exp(q) - 1,              // 8 in 10 moved less than this
    extra: Math.max(0, q * q - qn * qn),   // log-space variance to add
    past: last8.map(m => ({ date: m.date, pct: (Math.exp(m.move) - 1) * 100 })),
  };
}
// Widen a band {low, high} around `last` for a release in its window.
function widenForEarnings(b, last, days, earn) {
  if (!b || !earn || !earn.moves || !(earn.moves.extra > 0) || earn.inDays == null) return b;
  if (earn.inDays < 0 || earn.inDays > days) return b;
  const slot = days <= 1 ? 1 : days <= 7 ? 5 : days <= 31 ? 21 : 0;
  const k = slot && EARN_K[earn.inDays === 0 ? 'today' : 'ahead'][slot];
  if (!k) return b;
  const L = Math.log(b.low / last), U = Math.log(b.high / last), x = k * earn.moves.extra;
  return Object.assign({}, b, { low: last * Math.exp(-Math.sqrt(L * L + x)), high: last * Math.exp(Math.sqrt(U * U + x)), earnings: true });
}

function forecastBands(closes, opts) {
  const n = closes ? closes.length : 0;
  if (n < 61) return [];
  const last = closes[n - 1];
  if (!(last > 0)) return [];
  const vs = volSeries(closes);
  if (!(vs.s20[n - 1] > 0) || !(vs.s252[n - 1] > 0)) return [];
  const H = opts && opts.crypto ? BAND_H.crypto : BAND_H.stock;
  // HAR needs the full bars, one per close.
  const bars = opts && opts.ohlc;
  const har = !(opts && opts.crypto) && Array.isArray(bars) && bars.length === n && n > 260 ? harSeries(bars) : null;
  const o2 = har ? Object.assign({}, opts, { har }) : opts;
  return H.map(([label, d], slot) => {
    const b = bandFor(closes, vs, d, slot, o2);
    const useHar = !!(har && HAR_BY_DAYS[d]);
    const widened = !useHar && !!(opts && opts.flags && opts.flags[n - 1] && WIDEN[slot] > 1);
    const vr = !(opts && opts.crypto) && opts && opts.vix && (useHar || VIX_BETA[slot]) ? opts.vix[n - 1] : 0;
    // HAR's VIX loading on the range's width is half its variance coefficient.
    const vixAdj = vr > 0 ? Math.round((Math.pow(vr, useHar ? HAR_BY_DAYS[d].coef[4] / 2 : VIX_BETA[slot]) - 1) * 100) : null;
    const e = b && !(opts && opts.crypto) ? widenForEarnings(b, last, d, opts && opts.earn) : b;
    return e && { label, days: d, low: e.low, mid: last, high: e.high, chance: 80, widened, vixAdj, earnings: !!e.earnings };
  }).filter(Boolean);
}

// ---- Stop-versus-target odds ----
// The chance price reaches each target before the stop, within 60 trading
// days. Simulated from this symbol's own past daily bars: each bar's close,
// high and low as moves from the prior close (so gaps and intraday touches
// count), scaled by the volatility of its time and replayed at today's
// volatility. A bar that touches both counts as a stop. Checked on 145,218
// setups from 2016-2026: predicted and actual rates were within 3 points
// for every target, long and short. It measures distance and volatility,
// not direction. Daily bars only.
const ODDS_DAYS = 60, ODDS_PATHS = 800;
function stopTargetOdds(candles, levels, maxR) {
  if (!levels || !Array.isArray(candles) || candles.length < 300) return null;
  const n = candles.length;
  const lr = (a, b) => Math.log(a / b);
  const sdAt = (end, len) => {
    const r = [];
    for (let k = end - len + 1; k <= end; k++) { const a = candles[k].close, b = candles[k - 1].close; if (a > 0 && b > 0) r.push(lr(a, b)); }
    if (r.length < 10) return null;
    const m = r.reduce((x, y) => x + y, 0) / r.length;
    return Math.sqrt(r.reduce((x, y) => x + (y - m) * (y - m), 0) / (r.length - 1));
  };
  // Standardized bars from the last ~1000 sessions, each divided by the
  // trailing 60-day volatility before it. Rolled forward in one pass.
  const res = [];
  const start = Math.max(61, n - 1000);
  for (let k = start; k < n; k++) {
    const v = sdAt(k - 1, 60), b = candles[k], p = candles[k - 1].close;
    if (v > 0 && p > 0 && b.close > 0 && b.high > 0 && b.low > 0) res.push([lr(b.close, p) / v, lr(b.high, p) / v, lr(b.low, p) / v]);
  }
  const s20 = sdAt(n - 1, 20), s252 = sdAt(n - 1, Math.min(252, n - 1));
  if (res.length < 200 || !s20 || !s252) return null;
  const v = 0.5 * s20 + 0.5 * s252;
  const long = levels.direction !== 'short';
  const entry = levels.entry, stopL = lr(levels.stop, entry);
  const risk = levels.riskPerShare;
  const R = Math.max(1, Math.min(5, maxR || 5));
  const goals = [];
  for (let r = 1; r <= R; r++) goals.push({ r, price: long ? entry + r * risk : entry - r * risk });
  if (levels.structureTarget) goals.push({ r: levels.structureTarget.r, price: levels.structureTarget.price, structure: true });
  const tg = goals.map(g => g.price > 0 ? lr(g.price, entry) : null);
  // Seeded from the data, so the same chart always shows the same odds.
  let seed = (Math.round(entry * 1e4) ^ n) >>> 0 || 1;
  const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
  const hit = goals.map(() => 0), stop = goals.map(() => 0);
  for (let p = 0; p < ODDS_PATHS; p++) {
    let x = 0, best = 0, stopped = false;   // best = furthest move toward the targets so far
    const done = goals.map(() => false);
    for (let d = 0; d < ODDS_DAYS && !stopped; d++) {
      const b = res[(rnd() * res.length) | 0];
      const hi = x + b[1] * v, lo = x + b[2] * v; x += b[0] * v;
      const adverse = long ? lo <= stopL : hi >= stopL;
      const fav = long ? hi : -lo;
      if (adverse) { stopped = true; for (let g = 0; g < goals.length; g++) if (!done[g]) { stop[g]++; done[g] = true; } break; }
      best = Math.max(best, fav);
      for (let g = 0; g < goals.length; g++) if (!done[g] && tg[g] != null && best >= (long ? tg[g] : -tg[g])) { hit[g]++; done[g] = true; }
    }
  }
  const pct = (k) => Math.round(k / ODDS_PATHS * 100);
  return {
    days: ODDS_DAYS,
    targets: goals.map((g, i) => ({ r: g.r, structure: !!g.structure, hit: pct(hit[i]), stop: pct(stop[i]), neither: Math.max(0, 100 - pct(hit[i]) - pct(stop[i])) })),
  };
}

// ---- A planned hold of 2 to 20 trading days (Dec 2 2026) ----
// The same simulation as stopTargetOdds, but it records the day each path
// first touches the stop or a target, so the odds can be read for any hold
// from 2 to 20 days: reached the target first, hit the stop first, or
// neither by the day the trader plans to sell. `hitBy[g][d-1]` and
// `stopBy[d-1]` are percentages by the close of day d. `medianDays[g]` is the
// typical day the target was reached, among paths that reached it by day 20.
// `stopBy[g]` counts only stops that came before target g was reached.
const HOLD_MAX = 20;
// The simulation's volatility is scaled by 0.9 for holds of 2 to 20 days.
// At full volatility it overstated both the target and the stop at short
// holds (up to 5 points at 5 and 10 days). Scale chosen on 2006-2015 from
// 0.82-1.0; tested once on 79,058 long and short setups from 2016-2026: for
// targets at 1x and 2x the risk and holds of 2, 5, 10 and 20 days, every
// predicted chance (target first, stop first) was within 2 points of what
// happened (average gap 0.4).
const HOLD_VOLK = 0.9;
function holdOdds(candles, levels, nTargets, volK) {
  if (!levels || !Array.isArray(candles) || candles.length < 300) return null;
  const n = candles.length, lr = (a, b) => Math.log(a / b);
  const sdAt = (end, len) => {
    const r = [];
    for (let k = end - len + 1; k <= end; k++) { const a = candles[k].close, b = candles[k - 1].close; if (a > 0 && b > 0) r.push(lr(a, b)); }
    if (r.length < 10) return null;
    const m = r.reduce((x, y) => x + y, 0) / r.length;
    return Math.sqrt(r.reduce((x, y) => x + (y - m) * (y - m), 0) / (r.length - 1));
  };
  const res = [];
  for (let k = Math.max(61, n - 1000); k < n; k++) {
    const v = sdAt(k - 1, 60), b = candles[k], p = candles[k - 1].close;
    if (v > 0 && p > 0 && b.close > 0 && b.high > 0 && b.low > 0) res.push([lr(b.close, p) / v, lr(b.high, p) / v, lr(b.low, p) / v]);
  }
  const s20 = sdAt(n - 1, 20), s252 = sdAt(n - 1, Math.min(252, n - 1));
  if (res.length < 200 || !s20 || !s252) return null;
  const v = (volK || HOLD_VOLK) * (0.5 * s20 + 0.5 * s252), long = levels.direction !== 'short';
  const entry = levels.entry, stopL = lr(levels.stop, entry), risk = levels.riskPerShare;
  const G = Math.max(1, Math.min(3, nTargets || 2));
  const tg = []; for (let r = 1; r <= G; r++) tg.push(lr(long ? entry + r * risk : Math.max(1e-9, entry - r * risk), entry));
  let seed = (Math.round(entry * 1e4) ^ n ^ 0x5bd1) >>> 0 || 1;
  const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
  const P = 1500, hitDay = tg.map(() => new Uint16Array(HOLD_MAX + 1)), stopDay = tg.map(() => new Uint16Array(HOLD_MAX + 1));
  const hitDays = tg.map(() => []);
  for (let p = 0; p < P; p++) {
    let x = 0; const done = tg.map(() => false);
    for (let d = 1; d <= HOLD_MAX; d++) {
      const b = res[(rnd() * res.length) | 0];
      const hi = x + b[1] * v, lo = x + b[2] * v; x += b[0] * v;
      // A bar that touches both the stop and a target counts as the stop.
      if (long ? lo <= stopL : hi >= stopL) { for (let g = 0; g < tg.length; g++) if (!done[g]) stopDay[g][d]++; break; }
      for (let g = 0; g < tg.length; g++) if (!done[g] && (long ? hi >= tg[g] : lo <= tg[g])) { done[g] = true; hitDay[g][d]++; hitDays[g].push(d); }
      if (done[tg.length - 1]) break;
    }
  }
  const cum = (a) => { const out = []; let c = 0; for (let d = 1; d <= HOLD_MAX; d++) { c += a[d]; out.push(Math.round(c / P * 100)); } return out; };
  const med = (a) => a.length < P * 0.02 ? null : a.sort((x, y) => x - y)[a.length >> 1];
  return {
    direction: long ? 'long' : 'short', maxDays: HOLD_MAX,
    stop: levels.stop, entry,
    targets: tg.map((_, g) => ({ r: g + 1, price: long ? entry + (g + 1) * risk : entry - (g + 1) * risk })),
    hitBy: hitDay.map(cum), stopBy: stopDay.map(cum), medianDays: hitDays.map(med),
  };
}

// ---- A tighter landing window (Dec 2 2026) ----
// An 80% range can be wide on a pricey or jumpy stock, which isn't much use
// when planning a trade. So we also offer a narrower window (about $20, never
// below even odds) with its own measured chance. The shape of the outcome comes
// from this stock's own past daily moves, bootstrapped over the hold, then
// stretched so its 10th to 90th percentile matches the tested 80% range: the
// 80% range stays exactly as tested, and the narrow window inherits the real,
// fat-tailed shape instead of a bell curve.
const LAND_W = 20, LAND_MIN = 0.5;
function landingSamples(candles, P) {
  if (!Array.isArray(candles) || candles.length < 300) return null;
  const n = candles.length, z = [];
  for (let k = Math.max(61, n - 1000); k < n; k++) {
    let s = 0, m = 0, c = 0; const r = [];
    for (let j = k - 60; j < k; j++) { const a = candles[j].close, b = candles[j - 1].close; if (a > 0 && b > 0) r.push(Math.log(a / b)); }
    if (r.length < 10) continue;
    m = r.reduce((x, y) => x + y, 0) / r.length;
    s = Math.sqrt(r.reduce((x, y) => x + (y - m) * (y - m), 0) / (r.length - 1));
    c = candles[k].close / candles[k - 1].close;
    if (s > 0 && c > 0) z.push(Math.log(c) / s);
  }
  if (z.length < 200) return null;
  P = P || 3000;
  let seed = (n * 2654435761 ^ 0x9e37) >>> 0 || 1;
  const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
  const out = []; for (let d = 0; d <= HOLD_MAX; d++) out.push(new Float64Array(P));
  for (let p = 0; p < P; p++) { let x = 0; for (let d = 1; d <= HOLD_MAX; d++) { x += z[(rnd() * z.length) | 0]; out[d][p] = x; } }
  for (let d = 1; d <= HOLD_MAX; d++) out[d].sort();
  return out;
}
function landingWindow(sorted, low, high, maxW) {
  if (!sorted || !(low > 0) || !(high > low)) return null;
  maxW = maxW || LAND_W;
  if (high - low <= maxW) return { low, high, pct: 80 };
  const P = sorted.length, q = (f) => sorted[Math.min(P - 1, Math.max(0, Math.round(f * (P - 1))))];
  const q10 = q(0.1), q90 = q(0.9); if (!(q90 > q10)) return null;
  const b = (Math.log(high) - Math.log(low)) / (q90 - q10), a = Math.log(low) - b * q10;
  const px = Array.from(sorted, x => Math.exp(a + b * x));
  // Densest window of width maxW.
  let best = 0, bi = 0, j = 0;
  for (let i = 0; i < P; i++) { while (j < P && px[j] - px[i] <= maxW) j++; if (j - i > best) { best = j - i; bi = i; } }
  if (best / P >= LAND_MIN) { const mid = (px[bi] + px[bi + best - 1]) / 2; return { low: mid - maxW / 2, high: mid + maxW / 2, pct: Math.round(best / P * 100) }; }
  // Otherwise the narrowest window that holds half the outcomes.
  const k = Math.ceil(P * LAND_MIN); let w = Infinity, wi = 0;
  for (let i = 0; i + k - 1 < P; i++) { const d = px[i + k - 1] - px[i]; if (d < w) { w = d; wi = i; } }
  return { low: px[wi], high: px[wi + k - 1], pct: 50 };
}

// "Choose how accurate it is" (Dec 2 2026): one range per level, each the
// narrowest window holding that share of the outcomes. 80 is the tested 80%
// range itself; the rest come from the same stretched outcome shape.
const LAND_EDGE = 0.99;
// Extra room per level so each leaning range holds what it says, fit on
// 2006-2015 only. Down ranges need more: stocks drift up over time, and
// their falls are sharper than their rises.
const LEAN_UP = { 75: 0.01, 80: 0.015, 85: 0.02, 90: 0.02, 95: 0.015 };
const LEAN_DN = { 50: 0.03, 55: 0.03, 60: 0.03, 65: 0.025, 70: 0.02, 75: 0.02, 80: 0.01, 85: 0.01, 90: 0.005, 95: 0.005 };
const LAND_LEVELS = [50, 55, 60, 65, 70, 75, 80, 85, 90, 95], LAND_TAIL = { 85: 1.02, 90: 1.04, 95: 1.05 };
function landingLevels(sorted, low, high) {
  if (!sorted || !(low > 0) || !(high > low)) return null;
  const P = sorted.length, q = (f) => sorted[Math.min(P - 1, Math.max(0, Math.round(f * (P - 1))))];
  const q10 = q(0.1), q90 = q(0.9); if (!(q90 > q10)) return null;
  const b = (Math.log(high) - Math.log(low)) / (q90 - q10), a = Math.log(low) - b * q10;
  const px = Array.from(sorted, x => Math.exp(a + b * x));
  const out = {};
  for (const L of LAND_LEVELS) {
    if (L === 80) { out[L] = { low, high }; continue; }
    const k = Math.ceil(P * L / 100); let w = Infinity, wi = 0;
    for (let i = 0; i + k - 1 < P; i++) { const d = px[i + k - 1] - px[i]; if (d < w) { w = d; wi = i; } }
    let lo = px[wi], hi = px[wi + k - 1];
    // Real extreme days are bigger than the stretched shape implies, so the
    // two widest levels get a little more room. Fit on 2006-2015 only.
    const t = LAND_TAIL[L];
    if (t) { const m = Math.sqrt(lo * hi), r = Math.pow(hi / lo, t / 2); lo = m / r; hi = m * r; }
    out[L] = { low: lo, high: hi };
  }
  // Leaning ranges (Dec 3 2026): the same outcomes, but the window is slid
  // so one end sits near today's price and the other reaches into the far
  // tail. "up" is for a buyer, "down" for a short seller. Each still holds
  // the stated share of outcomes; it says nothing about which way is likelier.
  const qp = (f) => px[Math.min(P - 1, Math.max(0, Math.round(f * (P - 1))))];
  const T = LAND_EDGE;
  for (const L of LAND_LEVELS) {
    const f = L / 100;
    out[L].upLow = qp(T - f - (LEAN_UP[L] || 0)); out[L].upHigh = qp(T);
    out[L].dnLow = qp(1 - T); out[L].dnHigh = qp(1 - T + f + (LEAN_DN[L] || 0));
  }
  return out;
}

// ---- Exit levels ----
// Mechanical stop / target arithmetic from ATR and recent structure. These are
// formula outputs, nothing more: they say where a level sits given a volatility
// measure and a 60-bar high/low, not whether any trade is worth taking.
function tradeLevels(candles, direction, atrMult = 1.5) {
  if (!Array.isArray(candles) || candles.length < 20) return null;
  const entry = candles[candles.length - 1].close;
  const a = atr(candles), sr = supportResistance(candles);
  if (!Number.isFinite(entry) || !a || !sr) return null;
  const long = direction !== 'short';

  // Two independent stop methods. ATR sizes the stop to how much this symbol
  // actually moves; structure puts it beyond the recent extreme, with a
  // quarter-ATR buffer so a single wick through the level doesn't trigger it.
  const atrStop = long ? entry - atrMult * a : entry + atrMult * a;
  const structStop = long ? sr.support - 0.25 * a : sr.resistance + 0.25 * a;
  // Prefer structure when it is close enough to be a real level rather than a
  // far-away extreme that would make the risk per share absurd.
  const useStruct = Math.abs(entry - structStop) <= 3 * a && (long ? structStop < entry : structStop > entry);
  const stop = useStruct ? structStop : atrStop;
  const risk = Math.abs(entry - stop);
  if (!(risk > 0) || !Number.isFinite(risk)) return null;

  const at = (r) => long ? entry + r * risk : entry - r * risk;
  const structTarget = long ? sr.resistance : sr.support;
  // Price can sit outside the 60-bar range, which leaves no structure target
  // ahead of it; say so rather than quoting a target already behind price.
  const passed = long ? structTarget <= entry : structTarget >= entry;

  return {
    direction: long ? 'long' : 'short',
    entry, atr: a, atrMult,
    stop, method: useStruct ? 'structure' : 'atr',
    stopAtr: atrStop, stopStructure: structStop,
    riskPerShare: risk,
    stopPct: (risk / entry) * 100,
    // Three is a sensible default for anything reading the API directly; the
    // UI derives its own from riskPerShare so the count can change instantly.
    targets: [1, 2, 3].map(r => ({ r, price: at(r), pct: (Math.abs(at(r) - entry) / entry) * 100 })),
    structureTarget: passed ? null : {
      price: structTarget,
      r: Math.abs(structTarget - entry) / risk,
      pct: (Math.abs(structTarget - entry) / entry) * 100,
    },
  };
}

module.exports = { harSeries, holdOdds, HOLD_MAX, landingSamples, landingWindow, landingLevels, LAND_LEVELS, LAND_EDGE,
  sma, rsi, linearForecast, computeSignal, demoCloses, demoCandles, analyze, verdict, STRAT, RISK,
  ema, macd, bollinger, atr, vwap, supportResistance, fibonacci, volatility, trendStrength,
  techReport, overallRating, forecastBands, tradeLevels, historicalEdge, edgeSignal, headlineCall, calibratedChance, stopTargetOdds, rangeAt, earningsMoves, EARN_C,
};

