// Frontend for the stock analyzer. Fetches /api/stock, draws an adjustable
// candlestick chart, then loads the AI summary from /api/analyze.
(function () {
  const $ = (id) => document.getElementById(id);
  const CSS = getComputedStyle(document.documentElement);
  const col = (n) => CSS.getPropertyValue(n).trim();
  const esc = (s) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // new Date(bad).toISOString() throws a RangeError, which used to take the
  // whole admin dashboard down over a single malformed timestamp.
  function ymd(v) { const d = new Date(v); return Number.isNaN(d.getTime()) ? '\u2014' : d.toISOString().slice(0, 10); }
  function hms(v) { const d = new Date(v); return Number.isNaN(d.getTime()) ? '\u2014' : d.toISOString().slice(11, 19); }

  // How much of the indicator panel points the same way, as a percentage.
  // There are only five groups, so this lands on multiples of 20 — that is the
  // real resolution of the measure, and rounding it to a percent does not add
  // precision that isn't there.
  function agreePct(agreeing, groupCount) {
    if (agreeing == null || !groupCount) return null;
    return Math.round((agreeing / groupCount) * 100);
  }

  // ---- Analytics consent ----
  // Google Analytics is loaded here rather than injected into the document, so
  // that nothing is requested from Google and no cookie is set until the
  // visitor accepts. Declining is remembered and never asked again.
  const CONSENT_KEY = 'chartgauge_consent';
  const readConsent = () => { try { return localStorage.getItem(CONSENT_KEY); } catch (e) { return null; } };
  const writeConsent = (v) => { try { localStorage.setItem(CONSENT_KEY, v); } catch (e) {} };

  let analyticsLoaded = false;
  function loadAnalytics() {
    if (analyticsLoaded) return;
    const meta = document.querySelector('meta[name="ga-id"]');
    const id = meta && meta.content;
    if (!id) return;
    analyticsLoaded = true;
    const tag = document.createElement('script');
    tag.async = true;
    tag.src = 'https://www.googletagmanager.com/gtag/js?id=' + encodeURIComponent(id);
    document.head.appendChild(tag);
    window.dataLayer = window.dataLayer || [];
    window.gtag = function () { window.dataLayer.push(arguments); };
    window.gtag('js', new Date());
    window.gtag('config', id);
  }

  // Fire-and-forget event. Silently does nothing when analytics never loaded —
  // which is the case for anyone who declined the consent banner, and is the
  // point: no event should ever be the reason a click fails.
  function track(name, params) {
    try { if (typeof window.gtag === 'function') window.gtag('event', name, params || {}); }
    catch (e) { /* analytics must never break the app */ }
  }

  // A Global Privacy Control signal counts as a refusal and is said to have
  // been honoured, rather than asking a question the browser already answered.
  const gpcOn = () => !!(navigator.globalPrivacyControl);
  const CONSENT_ASK = 'May we count your visit with Google Analytics? It stays off unless you allow it. <a href="/privacy">Privacy Policy</a>';
  const CONSENT_GPC = 'Your browser sent a Global Privacy Control signal, so Google Analytics stays off. You can still allow it here. See the <a href="/privacy">Privacy Policy</a>.';
  function openConsent() {
    const bar = $('consent');
    if (!bar) return;
    $('consentText').innerHTML = gpcOn() ? CONSENT_GPC : CONSENT_ASK;
    bar.classList.remove('hidden');
  }
  function initConsent() {
    const bar = $('consent');
    if (!bar) return;
    const decide = (v) => { writeConsent(v); bar.classList.add('hidden'); if (v === 'granted') loadAnalytics(); };
    $('consentYes').addEventListener('click', () => decide('granted'));
    $('consentNo').addEventListener('click', () => decide('denied'));
    const settings = $('cookieSettings');
    if (settings) settings.addEventListener('click', openConsent);
    const choice = readConsent();
    if (choice === 'granted') { loadAnalytics(); return; }
    if (choice === 'denied') return;
    if (gpcOn()) { writeConsent('denied'); }
    openConsent();
  }
  initConsent();
  const footYear = $('footYear');
  if (footYear) footYear.textContent = String(new Date().getFullYear());

  // Nobody is asked to sign in on arrival. The site is browsable: the lessons,
  // the measured record, the pricing, the policies, and the chart itself —
  // anyone can type a ticker and see the candles. What needs an account is
  // the reading of the chart: the indicators, the score, the measured record,
  // the levels, the written summary, and every other page that is nothing but
  // market data. That is withheld rather than covered. Before this there was
  // an opaque overlay, but a deep link like /stock/AAPL had already fetched
  // and drawn everything underneath it, so deleting the overlay in devtools
  // revealed a working page to someone with no account. Now the server sends
  // a visitor the bars and nothing else, the fetch shadow below refuses every
  // other market-data call, and the wall is only what a visitor sees in
  // place of what was not sent.
  // Versioned, so a future change to the terms can ask again.
  const AGREE_KEY = 'chartgauge_agreed_v1';
  function setAgreed() { try { localStorage.setItem(AGREE_KEY, '1'); } catch (e) {} }

  // Set whenever something was withheld from this page for want of a session —
  // a refused fetch, a wall, a locked chart — and cleared when signing in asks
  // for it again. Without it, a signed-in visitor's first chart would be
  // fetched twice: once by the opening route and again when checkAuth landed.
  let withheld = false;
  // Whether /api/auth/me has answered yet. A page drawn before that can only
  // guess at the visitor, and a guess of "nobody" must not be final.
  let authResolved = false;

  // The views that are nothing but market data. Each one is replaced whole by
  // the wall when there is no session, so a visitor never sees a disabled
  // chart, a blurred one, or a list of the indicators they are missing — just
  // the one thing they have to do. learn / pricing / settings carry
  // no market data and stay open.
  // analyze is not here: its chart is open and only the reading of it is
  // withheld, which run() handles. home is not here either: the landing page
  // carries nothing that needs an account, so nobody arriving is met with a
  // sign-in card. The buttons for that are in the top bar.
  const DATA_VIEWS = ['markets', 'movers', 'screener',
                      'compare', 'watchlist', 'alerts', 'practice'];
  function wallTarget(name) { return $('view-' + name); }
  // Built once per view and reused; the view's own children are hidden rather
  // than emptied, so signing in restores them without a reload.
  function showWall(name) {
    const sec = wallTarget(name); if (!sec) return;
    withheld = true;
    let w = sec.querySelector(':scope > .wall');
    if (!w) {
      w = document.createElement('div');
      w.className = 'wall';
      const h = document.createElement('h2');
      h.className = 'wall-h'; h.textContent = 'Sign in to see this';
      const p = document.createElement('p');
      p.className = 'wall-p';
      p.textContent = 'This needs an account. It is free: an email address and a password.';
      const btns = document.createElement('div');
      btns.className = 'wall-btns';
      const mk = (label, cls, mode) => {
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'btn ' + cls; b.textContent = label;
        b.addEventListener('click', () => openAuth(mode));
        return b;
      };
      btns.appendChild(mk('Sign in', 'btn-primary', 'login'));
      btns.appendChild(mk('Create account', 'btn-ghost', 'signup'));
      w.appendChild(h); w.appendChild(p); w.appendChild(btns);
      sec.appendChild(w);
    }
    // The page keeps its heading; only the data under it is withheld.
    Array.prototype.forEach.call(sec.children, el => {
      if (el !== w && !el.classList.contains('view-h')) el.classList.add('wall-off');
    });
    w.classList.remove('hidden');
  }
  function hideWall(name) {
    const sec = wallTarget(name); if (!sec) return;
    const w = sec.querySelector(':scope > .wall');
    if (w) w.classList.add('hidden');
    Array.prototype.forEach.call(sec.children, el => el.classList.remove('wall-off'));
  }
  // Whatever is on screen now, put the wall on it. Used when a refused fetch
  // is the first thing that notices there is no session.
  function wallCurrentView() {
    if (currentView && DATA_VIEWS.indexOf(currentView) !== -1) showWall(currentView);
  }

  // Gating run() stopped the candlestick chart, but every other market-data
  // loader still ran behind the overlay — the home snapshot pulled live index
  // quotes, the watchlist pulled prices — so the numbers were on the page
  // before anyone agreed to anything. Rather than guard fourteen call sites
  // and hope the fifteenth remembers, this shadows fetch for the whole module:
  // no market data is requested until the terms are accepted.
  //
  // Auth and billing stay open: the sign-in modal needs auth, and checkAuth
  // runs on every page including the ones that carry no market data. The
  // chart endpoint is open too, because the server answers a visitor with the
  // bars alone and nothing read from them, and so is the public record.
  const PRE_AGREEMENT_OK = /^\/api\/(auth|billing|stock)\b/;
  const rawFetch = window.fetch.bind(window);
  const fetch = (input, init) => {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    if (url.startsWith('/api/') && !PRE_AGREEMENT_OK.test(url) && !isSignedIn()) {
      withheld = true;
      wallCurrentView();
      // Tagged, so a caller can tell "the wall stopped this" from a real
      // failure. Checking the signed-in state inside the caller's catch does
      // not work: auth can land between the rejection and the catch running,
      // and the check then reads the new state and reports a failure that has
      // already retried successfully.
      const gateErr = new Error('Sign in to load market data.');
      gateErr.gated = true;
      return Promise.reject(gateErr);
    }
    return rawFetch(input, init);
  };
  // Mirrors the server, which is the authority: both must hold to load data.
  function isSignedIn() { return !!currentUser; }

  // Plain-English technical-indicator grid.
  function renderTech(t) {
    if (!t) { $('techGrid').innerHTML = ''; return; }
    const f2 = (v) => v == null ? '—' : (+v).toFixed(2);
    const items = [];
    const add = (name, val, note, cls) => items.push({ name, val, note, cls: cls || '' });
    // Facts only, no up/down reading (Dec 2 2026): which side of a line the
    // price is on, never what that is supposed to mean for where it goes.
    if (t.rsi14 != null) add('RSI (14)', t.rsi14, t.rsi14 >= 70 ? 'Above 70' : t.rsi14 <= 30 ? 'Below 30' : 'Between 30 and 70');
    if (t.macd) add('MACD', f2(t.macd.hist), t.macd.hist > 0 ? 'MACD above its signal line' : 'MACD below its signal line');
    if (t.sma && t.sma[20] != null && t.sma[50] != null) add('SMA 20 / 50', f2(t.sma[20]) + ' / ' + f2(t.sma[50]), t.sma[20] > t.sma[50] ? '20-day average above the 50-day' : '20-day average below the 50-day');
    if (t.sma && t.sma[200] != null) add('SMA 200', f2(t.sma[200]), t.price > t.sma[200] ? 'Price above its 200-day average' : 'Price below its 200-day average');
    if (t.ema && t.ema[20] != null && t.ema[50] != null) add('EMA 20 / 50', f2(t.ema[20]) + ' / ' + f2(t.ema[50]), t.ema[20] > t.ema[50] ? 'Fast EMA above the slow one' : 'Fast EMA below the slow one');
    if (t.bollinger) { const pb = t.bollinger.pctB; add('Bollinger %B', Math.round(pb * 100) + '%', pb > 1 ? 'Above the upper band' : pb < 0 ? 'Below the lower band' : pb > 0.8 ? 'Near the upper band' : pb < 0.2 ? 'Near the lower band' : 'Inside the bands'); }
    if (t.vwap != null) add('VWAP', f2(t.vwap), t.price > t.vwap ? 'Price above VWAP' : 'Price below VWAP');
    if (t.atr != null) add('ATR (14)', f2(t.atr), '~' + (t.atr / t.price * 100).toFixed(1) + '% typical daily move', '');
    if (t.supportResistance) { const s = t.supportResistance; add('Support / Resistance', f2(s.support) + ' / ' + f2(s.resistance), ((t.price - s.support) / t.price * 100).toFixed(1) + '% above support · ' + ((s.resistance - t.price) / t.price * 100).toFixed(1) + '% below resistance', ''); }
    if (t.fibonacci) { const L = t.fibonacci.levels; add('Fibonacci', f2(L['61.8%']) + ' / ' + f2(L['50.0%']) + ' / ' + f2(L['38.2%']), 'Retracement levels (61.8 / 50 / 38.2%)', ''); }
    if (t.volatility) { const a = t.volatility.annual; add('Volatility', a.toFixed(0) + '%', (a < 25 ? 'Low' : a < 45 ? 'Moderate' : a < 70 ? 'High' : 'Very high') + ', annualized'); }
    if (t.trend) add('Trend strength', t.trend.strength + '/100', 'How steady the last 30 days\u2019 path has been, either way');
    if (t.volume != null && t.avgVolume != null) add('Volume', (t.volume / 1e6).toFixed(1) + 'M', t.volume > t.avgVolume ? 'Above 20-day average, active' : 'Below average, quiet', '');
    $('techGrid').innerHTML = items.map(it => `<div class="tech-item"><div class="tech-top"><span class="tech-name">${esc(it.name)}</span><span class="tech-val">${esc(String(it.val))}</span></div><div class="tech-note ${it.cls}">${esc(it.note)}</div></div>`).join('');
  }

  // Patterns on the latest bars, each with its measured record. The record
  // comes from pattern-stats.json, generated by the backtest; nothing here is
  // typed in by hand.
  function renderPatterns(p) {
    const el = $('patList');
    if (!p) { el.innerHTML = `<p class="pat-none">Patterns are measured on daily bars. Switch the chart to 1 day to see them.</p>`; return; }
    if (!p.items || !p.items.length) { el.innerHTML = `<p class="pat-none">None of the patterns we track appeared on the latest bars.</p>`; return; }
    const crypto = !!p.crypto;
    el.innerHTML = p.items.map(it => {
      const when = it.daysAgo === 0 ? 'latest bar' : it.daysAgo === 1 ? 'completed 1 day ago' : `completed ${it.daysAgo} days ago`;
      const r = it.record, t = r && r.test;
      let rec = '';
      // Direction is not shown (Dec 2 2026): only what a pattern did to the
      // size of the next week's moves, and whether the ranges widen for it.
      if (t && t.volRatio != null && r.moveSize && !crypto) {
        const pct = Math.round(Math.abs(t.volRatio - 1) * 100);
        rec = `<p class="pat-rec">After it, the next week’s daily moves ran about ${pct}% ${r.moveSize === 'larger' ? 'bigger' : 'smaller'} than usual for the stock, in both test periods on large US stocks, 2006 to 2026.</p>`;
      } else rec = `<p class="pat-rec">On its own it has not changed how far the price moves next.</p>`;
      if (it.widens) rec += `<p class="pat-rec">The next-day, one-week and one-month price ranges on this page are widened for it.</p>`;
      return `<div class="pat-item"><div><span class="pat-name">${esc(it.name.charAt(0).toUpperCase() + it.name.slice(1))}</span><span class="pat-when">${esc(when)}</span></div><p class="pat-about">${esc(it.about)}</p>${rec}</div>`;
    }).join('');
  }

  // One-line rating reason (consistent with the badge/score).
  function ratingReason(d) {
    const t = d.tech || {}, r = d.rating || {};
    const bits = [];
    if (t.sma && t.sma[50] != null && t.sma[200] != null) bits.push(t.sma[50] > t.sma[200] ? 'long-term trend up' : 'long-term trend down');
    if (t.rsi14 != null) bits.push(t.rsi14 >= 70 ? 'overbought' : t.rsi14 <= 30 ? 'oversold' : t.rsi14 >= 50 ? 'firm momentum' : 'soft momentum');
    if (t.macd) bits.push(t.macd.hist > 0 ? 'MACD on the buy side' : 'MACD on the sell side');
    if (t.trend) bits.push((t.trend.strength >= 60 ? 'strong' : t.trend.strength >= 35 ? 'moderate' : 'weak') + ' ' + t.trend.direction + 'trend');
    if (r.insufficient) return `Only ${r.groupCount} of ${r.groupsPossible} indicator groups have enough history here, so no score is shown.`;
    if (!bits.length) return r.label ? `${r.label} reading across 13 indicators.` : '';
    return `${r.label ? r.label + ' reading: ' : ''}${bits.join(', ')}.`;
  }

  // Probabilistic forecast bands.
  // How far this stock has moved on its earnings releases, and whether one
  // falls inside the ranges (they are then drawn wider; tested, see EARN_K).
  function earningsNote(e, bands) {
    if (!e) return '';
    const when = e.inDays == null ? '' : e.inDays === 0 ? 'today' : e.inDays === 1 ? 'tomorrow' : `in ${e.inDays} trading days`;
    const nextTxt = e.next && when ? `Next earnings: <b>${esc(fmtDayShort(e.next))}</b> (${when}). ` : '';
    if (e.typical == null) return nextTxt ? `<p class="earn-note">${nextTxt}</p>` : '';
    const pc = (x) => (x * 100).toFixed(1) + '%';
    const wide = bands && bands.some(b => b.earnings);
    const past = (e.past || []).slice(-8).map(p => `<span class="earn-chip ${p.pct >= 0 ? 'up' : 'dn'}" title="${esc(p.date)}">${p.pct >= 0 ? '+' : ''}${p.pct.toFixed(1)}%</span>`).join('');
    return `<div class="earn-note"><p>${nextTxt}On its last 8 earnings releases this stock moved a typical <b>±${pc(e.typical)}</b> over two days; 8 in 10 releases should stay within <b>±${pc(e.range80)}</b>.${wide ? ' The ranges above that include the release are drawn wider for it.' : ''}</p>${past ? `<div class="earn-past" aria-label="Two-day moves on the last 8 releases">${past}</div>` : ''}<p class="compare-note">Tested on 5,150 releases by 124 large US stocks, 2016–2026: about 79% stayed inside that band. Ranges built from ordinary days held only about half the time over a release; widened this way, 77–79%. It says how big the move may be, not which way.</p></div>`;
  }
  function fmtDayShort(iso) { try { return new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }); } catch (e) { return iso; } }
  function renderBands(bands, earn) {
    if (!bands || !bands.length) { $('bands').innerHTML = `<p class="compare-note">Ranges are worked out from daily prices. Switch the chart to 1 day to see them.</p>`; return; }
    const lo = Math.min(...bands.map(b => b.low)), hi = Math.max(...bands.map(b => b.high));
    const span = (hi - lo) || 1, pct = (v) => (v - lo) / span * 100;
    $('bands').innerHTML = bands.map(b => {
      const l = pct(b.low), w = Math.max(1, pct(b.high) - l), m = pct(b.mid);
      return `<div class="band-row${b.earnings ? ' band-earn' : ''}"><span class="band-label">${esc(b.label)}${b.earnings ? ' <span class="band-e" title="Includes an earnings release">E</span>' : ''}</span><div class="band-track"><div class="band-range" style="left:${l}%;width:${w}%"></div><div class="band-mid" style="left:${m}%"></div></div><span class="band-nums"><b>${b.low.toFixed(2)}</b> – <b>${b.high.toFixed(2)}</b></span></div>`;
    }).join('') + (bands.some(b => b.widened)
      ? `<p class="compare-note">The next-day, one-week and one-month ranges are wider than usual: today’s chart shows a pattern that came before bigger moves in our test (see Patterns on this chart). Without the widening, ranges after these patterns held only 74–77% of the time; with it, about 80%.</p>`
      : '') + vixNote(bands) + earningsNote(earn, bands);
  }
  // Stocks' ranges out to a month move with the VIX, the market's priced-in
  // volatility, against its average over the past year (see VIX_BETA).
  function vixNote(bands) {
    const adj = bands.map(b => b.vixAdj).filter(v => typeof v === 'number');
    if (!adj.length) return '';
    const big = adj.reduce((a, v) => Math.abs(v) > Math.abs(a) ? v : a, 0);
    const how = Math.abs(big) < 2 ? 'near its average for the past year, so the ranges out to a month are drawn about as usual'
      : big > 0 ? `above its average for the past year, so the ranges out to a month are drawn up to ${big}% wider`
        : `below its average for the past year, so the ranges out to a month are drawn up to ${-big}% narrower`;
    return `<p class="compare-note">The VIX, the market’s own priced-in swing for the next month, is ${how}. Tested on 2016–2026, this kept those ranges holding about 8 times in 10 in calm and stormy markets alike; before, they held 83% of the time in calm markets and only 74–75% in stormy ones.</p>`;
  }

  // The measured base rate, stated next to the score it is judging. If the
  // setup did not beat simply being invested, that is the interesting fact and
  // it gets said first.
  // The verdict in this sentence follows the badge above it, from the same
  // rule on the same numbers. It used to apply its own test to the win rate
  // alone, so the badge could say Sell while the sentence said the setup made
  // no difference, and the page read as contradicting itself.
  function renderEdge(e, rt, sig) {
    const el = $('edgeLine');
    if (!el) return;
    if (!e) { el.textContent = 'Not enough history on this symbol to check whether this setup has meant anything before.'; return; }
    const by = Math.abs(e.edge).toFixed(1);
    const action = sig && sig.action;
    const verdict = action === 'Buy'
      ? `<b>beat</b> simply being invested: its average return was ${by} points above the base rate, and it was higher more often`
      : action === 'Sell'
        ? `<span class="none">did worse than</span> simply being invested: its average return was ${by} points below the base rate, and it was higher less often`
        : `<span class="none">made no difference</span> versus simply being invested: the gap from the base rate is inside the margin of error`;
    el.innerHTML = `Measured on this symbol's own history: at chart scores near <b>${rt.score}</b>, it was higher `
      + `${e.horizon} bars later <b>${e.winRate}%</b> of the time across <b>${e.n}</b> past occurrences. `
      + `On any bar it was higher <b>${e.baseWinRate}%</b> of the time, so this setup ${verdict}.`;
  }

  // The verdict badge in the gauge card: the same call as the chip at the
  // top, with its reason beside it. Hidden when there is no rating at all --
  // a blank badge would be read as Hold, which is itself a claim.
  function renderSignal(call) {
    const row = $('signalRow');
    if (!row) return;
    if (!call || !call.action) { row.classList.add('hidden'); return; }
    row.classList.remove('hidden');
    $('signalBadge').textContent = call.label || call.action;
    $('signalBadge').className = 'signal-badge sig-' + (call.tone || 'neutral');
    $('signalWhy').textContent = call.why || '';
  }

  // Set by "Practice this trade" so the practice view opens on that symbol
  // and repeats the plan. Practice orders have no stop or target of their
  // own, so the plan is shown as a reminder, not placed.
  let practicePlan = null, practicePending = null, planMsg = '';
  // ---- Your trade: a planned hold of 2 to 20 trading days ----
  const HOLD_CHOICES = [2, 3, 5, 10, 15, 20];
  let holdSide = 'long', holdN = 5, holdData = null, holdAcc = 0, accDragging = false;
  // The accuracy actually used: the one chosen if this reader can see it,
  // otherwise 8 in 10 for Pro and 7 in 10 for everyone else.
  // The range leans toward the reader's side (Dec 3 2026): for a buyer one
  // end sits near today's price and the other reaches up; for a short seller
  // it mirrors. Same tested chance either way (see LEAN_UP / LEAN_DN).
  // Up or down (Dec 3 2026): which is more likely is answered by the one
  // thing that held up in testing, the base rate. Large US stocks finished
  // higher more often than lower over every hold length, and about equally
  // in 2006-2015 and 2016-2026. A per-stock up chance was tested too and
  // carried no information (whatever it said, about 56% of holds rose), so
  // it is not shown. Measured on 131 US stocks and funds, 2006-2026.
  const UP_RATE = { 2: 53, 3: 54, 5: 55, 10: 57, 15: 58, 20: 58 };
  const upLine = (N, side) => `Over the past 20 years, large US stocks finished higher after ${N} trading days ${UP_RATE[N]} times in 100${side === 'short' ? ', which works against a short' : ''}. That is true of stocks in general; nothing on this chart changes it.`;
  const leanOf = (x, side) => x && x.upLow != null ? (side === 'short' ? { low: x.dnLow, high: x.dnHigh } : { low: x.upLow, high: x.upHigh }) : x;
  // Any whole percent from 50 to 95 (Dec 3 2026). The server sends the
  // tested ranges every 5 points; a percent in between is drawn between the
  // two nearest ones (geometrically, so each edge moves smoothly), so the
  // range changes with every point instead of jumping in fixed steps.
  const levelAt = (r, L) => {
    const lv = r && r.levels; if (!lv || L == null) return null;
    if (lv[L]) return lv[L];
    const a = Math.floor(L / 5) * 5, b = a + 5, A = lv[a], B = lv[b];
    if (!A || !B) return null;
    const w = (L - a) / 5, out = {};
    for (const k of Object.keys(A)) { const x = +A[k], y = +B[k]; out[k] = (typeof A[k] === 'number' && x > 0 && y > 0) ? Math.exp(Math.log(x) + w * (Math.log(y) - Math.log(x))) : A[k]; }
    return out;
  };
  const accFor = (r, pro) => { const ok = (L) => !!levelAt(r, L); return ok(holdAcc) ? holdAcc : ok(80) ? 80 : ok(70) ? 70 : [75, 65, 60, 55, 50].find(ok) || null; };
  try { const v = JSON.parse(localStorage.getItem('cg_hold') || 'null'); if (v) { if (v.side === 'short') holdSide = 'short'; if (v.acc >= 50 && v.acc <= 95 && Number.isInteger(v.acc)) holdAcc = v.acc; if (v.n >= 2 && v.n <= 20) holdN = HOLD_CHOICES.reduce((a, c) => Math.abs(c - v.n) < Math.abs(a - v.n) ? c : a, 5); } } catch (e) {}
  const saveHold = () => { try { localStorage.setItem('cg_hold', JSON.stringify({ side: holdSide, n: holdN, acc: holdAcc })); } catch (e) {} };
  // One formatter, built once: building it on every call cost about 0.1s of
  // the first load on a phone.
  let dayLongFmt = null;
  function fmtDayLong(iso) { try { dayLongFmt = dayLongFmt || new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }); return dayLongFmt.format(new Date(iso + 'T12:00:00Z')); } catch (e) { return iso; } }
  function renderHold(d) {
    if (d !== undefined) holdData = d;
    const H = holdData && holdData.hold, card = $('holdCard');
    if (!card) return;
    const side = H && H[holdSide];
    if (!H || !H.dates || !H.ranges || (!side && !H.tradeLocked)) { card.classList.add('hidden'); return; }
    card.classList.remove('hidden');
    $('holdN').querySelectorAll('.hold-chip').forEach(b => { const on = +b.dataset.n === holdN; b.classList.toggle('active', on); b.setAttribute('aria-pressed', on ? 'true' : 'false'); });
    card.querySelectorAll('.seg-btn').forEach(b => { const on = b.dataset.side === holdSide; b.classList.toggle('active', on); b.setAttribute('aria-pressed', on ? 'true' : 'false'); });
    const ccy = holdData.currency || '', f = (v) => (+v).toFixed(2), N = holdN, long = holdSide === 'long';
    const pc = (a, b) => { const x = (b / a - 1) * 100; return (x >= 0 ? '+' : '') + x.toFixed(1) + '%'; };
    const exitDay = H.dates[N - 1], rg = H.ranges.find(r => r.days === N), acc = accFor(rg), lv = acc && leanOf(levelAt(rg, acc), holdSide);
    // Slider steps 0..9 run from the widest range (95%) to the tightest (50%).
    { const el = $('holdAcc'), step = (95 - acc) / 5, pos = (k) => k / 9 * 100;
      if (!accDragging) el.value = step; $('holdAccOut').innerHTML = lv ? `${!ccy || ccy === 'USD' ? '$' : ''}${(lv.high - lv.low).toFixed(2)}${ccy && ccy !== 'USD' ? ' ' + esc(ccy) : ''} range <span class="acc-pct">${acc}% chance</span>` : `${acc}% chance`;
      const box = $('accSlider'); if (!accDragging) box.style.setProperty('--p', step / 9); box.style.setProperty('--lock', H.pro ? '100%' : pos(3.5) + '%');
      box.classList.toggle('free', !H.pro); $('accProMark').hidden = !!H.pro;
      $('holdAccNote').innerHTML = H.pro ? '' : 'Ranges tighter than 80% are part of <a href="/pricing" data-view="pricing">Pro</a>.'; }
    const exitHtml = `<div class="hold-exit"><span class="hold-exit-l">${long ? 'Sell by' : 'Buy back by'}</span><span class="hold-exit-d">${esc(fmtDayLong(exitDay))}</span></div>`;
    // Free accounts see the trade plan on one stock a day (Dec 3 2026).
    if (!side) {
      const used = H.freeRead && H.freeRead.symbol;
      $('holdBody').innerHTML = exitHtml
        + `<div class="trade-lock"><div class="hold-grid trade-blur" aria-hidden="true">`
        + ['Stop', 'Target', 'Target 2', 'Neither'].map(l => `<div class="hold-stat"><div class="hold-stat-l">${l} 000.00</div><div class="hold-stat-v">00%</div><div class="hold-stat-s">reached first</div></div>`).join('')
        + `</div><div class="trade-lock-msg"><p>${used ? `You used today’s free reading on ${esc(used)}. ` : ''}Pro shows the stop, targets and their odds for every stock.</p>`
        + `<a class="btn btn-primary" href="/pricing" data-view="pricing" data-pro-period="monthly">See Pro</a></div></div>`;
      return;
    }
    const t = side.targets, k = N - 1;
    const hit1 = side.hitBy[0][k], stop1 = side.stopBy[0][k], neither = Math.max(0, 100 - hit1 - stop1);
    const hit2 = side.hitBy[1] ? side.hitBy[1][k] : null;
    const med = side.medianDays && side.medianDays[0];
    const e = holdData.earnings;
    const earnIn = e && e.next && e.inDays != null && e.inDays >= 0 && e.inDays <= N;
    const stat = (label, val, sub, cls) => `<div class="hold-stat ${cls || ''}"><div class="hold-stat-l">${label}</div><div class="hold-stat-v">${val}</div>${sub ? `<div class="hold-stat-s">${sub}</div>` : ''}</div>`;
    $('holdBody').innerHTML = exitHtml
      + (earnIn ? `<p class="hold-earn">Earnings ${esc(fmtDayShort(e.next))}: the range is wider for it.</p>` : '')
      + `<div class="hold-grid">`
      + stat(`Stop ${f(side.stop)}`, `${stop1}%`, 'hit first', 'bad')
      + stat(`Target ${f(t[0].price)}`, `${hit1}%`, 'reached first', 'good')
      + (hit2 != null && t[1] ? stat(`Target 2 ${f(t[1].price)}`, `${hit2}%`, 'reached first', 'good') : '')
      + stat('Neither', `${neither}%`, 'by then')
      + `</div>`
      + `<div class="trade-foot"><button type="button" class="btn btn-ghost trade-alert" id="tradeAlertBtn">Alert me at the stop and target${H.member ? '' : ' <span class="pro-chip">Pro</span>'}</button>`
      + (!H.member && H.freeRead && H.freeRead.open ? `<span class="hold-free">Today’s free full reading. You get one a day.</span>` : '')
      + `<span class="trade-alert-msg" id="tradeAlertMsg" role="status"></span></div>`
      ;
  }
  // Stop and target alerts in one tap (Pro). Two ordinary price alerts, so
  // they show and fire like any other on the alerts page.
  $('holdBody').addEventListener('click', async (e) => {
    const btn = e.target.closest('#tradeAlertBtn'); if (!btn) return;
    const H = holdData && holdData.hold, side = H && H[holdSide];
    if (!H || !side) return;
    if (!H.member) { showView('pricing'); return; }
    const long = holdSide === 'long', sym = holdData.symbol, msg = $('tradeAlertMsg');
    const add = (direction, target) => fetch('/api/alerts', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbol: sym, direction, target: +(+target).toFixed(2), source: 'trade' }) }).then(r => r.ok);
    btn.disabled = true; msg.textContent = 'Setting alerts…';
    try {
      const ok = await Promise.all([add(long ? 'below' : 'above', side.stop), add(long ? 'above' : 'below', side.targets[0].price)]);
      msg.innerHTML = ok.every(Boolean) ? 'Alerts set. <a href="/alerts" data-view="alerts">See alerts</a>' : 'Could not set both alerts. Try again.';
    } catch (err) { msg.textContent = 'Could not set alerts. Try again.'; }
    btn.disabled = false;
  });
  $('holdN').querySelectorAll('.hold-chip').forEach(b => b.addEventListener('click', () => { holdN = +b.dataset.n; saveHold(); renderHold(); if (lastData) showChartCall(lastData); }));
  // Free readers can tighten down to 80%; tighter than that is Pro, so the
  // handle stops there and the note points to Pro instead of jumping away.
  // Liquid glass handle (Dec 3 2026): it swells into clear glass while held
  // and follows the finger continuously; the range updates as each step is
  // crossed, and on release the handle glides onto the nearest step.
  // Pointer events, since :active is unreliable on touch screens.
  { const box = $('accSlider'), el = $('holdAcc');
    const maxK = () => (holdData && holdData.hold && holdData.hold.pro) ? 9 : 3;
    const pctOf = (v) => Math.round(95 - 5 * v);
    const apply = (v) => {
      const L = pctOf(v);
      if (L !== holdAcc) { holdAcc = L; saveHold(); renderHold(); if (lastData) showChartCall(lastData); }
    };
    const nudgePro = () => { $('holdAccNote').classList.add('flash'); setTimeout(() => $('holdAccNote').classList.remove('flash'), 900); };
    const settle = () => {
      if (!accDragging) return;
      accDragging = false; box.classList.remove('drag');
      // Settle on the whole percent under the handle.
      const k = (95 - pctOf(Math.max(0, Math.min(maxK(), +el.value)))) / 5;
      el.value = k; box.style.setProperty('--p', k / 9); apply(k); renderHold();
    };
    el.addEventListener('pointerdown', () => { accDragging = true; box.classList.add('drag'); });
    ['pointerup', 'pointercancel', 'change', 'blur'].forEach(ev => el.addEventListener(ev, settle));
    window.addEventListener('pointerup', settle);
    el.addEventListener('input', () => {
      let v = +el.value;
      if (v > maxK()) { v = maxK(); el.value = v; nudgePro(); }
      if (accDragging) box.style.setProperty('--p', v / 9);
      apply(v);
    });
    // Arrow keys move one percent.
    el.addEventListener('keydown', (e) => {
      const d = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 }[e.key];
      if (!d) return;
      e.preventDefault();
      let k = (95 - pctOf(+el.value)) / 5 + d / 5;
      if (k > maxK() + 1e-9) { k = maxK(); nudgePro(); }
      k = Math.max(0, k); el.value = k; box.style.setProperty('--p', k / 9); apply(k);
    });
  }
  $('holdSide').querySelectorAll('.seg-btn').forEach(b => b.addEventListener('click', () => { holdSide = b.dataset.side === 'short' ? 'short' : 'long'; saveHold(); renderHold(); if (lastData) showChartCall(lastData); }));

  function renderLevels(d) {
    const L = d && d.levels;
    if (!L) { $('levelsCard').classList.add('hidden'); return; }
    const ccy = d.currency || '';
    const f = (v) => (+v).toFixed(2);
    const dirWord = L.direction === 'short' ? 'short' : 'long';
    $('levelsSub').textContent = `${dirWord} from ${f(L.entry)} ${ccy} · stop placed by ${L.method === 'structure' ? 'recent swing level' : 'ATR'}`;

    const cell = (name, val, cls, note) =>
      `<div class="lv"><div class="lv-top"><span class="lv-name">${esc(name)}</span><span class="lv-val ${cls || ''}">${esc(val)}</span></div>${note ? `<div class="lv-note">${esc(note)}</div>` : ''}</div>`;

    const rows = [
      cell('Entry (last)', f(L.entry), '', `ATR ${f(L.atr)}, the average daily range this is sized from`),
      cell('Stop loss', f(L.stop), 'stop',
        `${f(L.stopPct)}% away · risk ${f(L.riskPerShare)} ${ccy} per share · ` +
        (L.method === 'structure'
          ? `just beyond the 60-bar ${dirWord === 'long' ? 'low' : 'high'} (ATR method would say ${f(L.stopAtr)})`
          : `${L.atrMult}x ATR (swing level at ${f(L.stopStructure)} was too far to use)`)),
    ];
    // Chance of reaching each level before the stop (see stopTargetOdds).
    const O = d.odds && d.odds.targets ? d.odds : null;
    const oddsFor = (r, structure) => { const o = O && O.targets.find(x => structure ? x.structure : (!x.structure && x.r === r)); return o ? ` · reached before the stop in about ${o.hit} of 100 similar cases within ${O.days} trading days (stop first in ${o.stop})` : ''; };
    for (const t of targetsFor(L)) {
      rows.push(cell(`Take profit ${t.r}R`, f(t.price), 'target', `${f(t.pct)}% away · ${t.r}x the risk taken${oddsFor(t.r)}`));
    }
    rows.push(L.structureTarget
      ? cell('Swing level ahead', f(L.structureTarget.price), 'target',
          `${f(L.structureTarget.pct)}% away · ${f(L.structureTarget.r)}R, the 60-bar ${dirWord === 'long' ? 'high' : 'low'}, where price has turned before${oddsFor(0, true)}`)
      : cell('Swing level ahead', 'none', '',
          `Price is already outside its 60-bar range, so there is no prior level ahead of it to aim at`));

    // Locked levels stay visible and say why, rather than silently vanishing.
    const cap = maxTp();
    const shown = Math.min(tpCount, cap);
    const tpBtns = [1, 2, 3, 4, 5].map(n => {
      const locked = n > cap;
      return `<button type="button" class="tp-btn${n === shown ? ' active' : ''}${locked ? ' locked' : ''}" data-tp="${n}"`
        + `${locked ? ' title="More take-profit levels are part of Pro"' : ''}>${n}</button>`;
    }).join('');
    $('levelsBody').innerHTML =
      `<div class="tp-row"><span class="tp-label">Take-profit levels</span><div class="tp-group">${tpBtns}</div></div>` +
      `<div class="levels-grid">${rows.join('')}</div>`
      + (O ? `<p class="lv-odds-note">The chances are simulated from this symbol's own past daily moves at today's volatility. They measure distance, not direction: a far target is reached less often. Checked on 2016 to 2026 prices, the stated chances matched what happened to within 3 points. Past moves do not guarantee future ones.</p>` : '')
      + `<p class="lv-links"><a href="/practice" class="lv-practice" id="lvPractice">Practice this trade with pretend money &rarr;</a>`
      + `<span>New to stops and R? <a href="/learn/risk" data-lesson="risk">Risk Management</a> · <a href="/learn/technical" data-lesson="technical">Indicators and Patterns</a></span></p>`;
    const t1 = targetsFor(L)[0];
    practicePlan = { symbol: d.symbol, side: dirWord, stop: f(L.stop), target: t1 ? f(t1.price) : null };
    $('levelsBody').querySelectorAll('.tp-btn').forEach(b => b.addEventListener('click', () => {
      const n = parseInt(b.dataset.tp, 10);
      if (n > maxTp()) { showView('pricing'); return; }
      tpCount = n;
      try { localStorage.setItem(TP_KEY, String(tpCount)); } catch (e) {}
      renderLevels(d); drawChart();
    }));
    $('levelsCard').classList.remove('hidden');
  }

  // ---- Feedback prompt ----
  // Shown once a signed-in person has had five readings on this browser, and
  // never again after Send or Not now. The quote box starts unticked.
  const FB_AFTER = 5;
  let fbRating = null, fbSymbol = null;
  const fbKey = (k) => 'cg_fb_' + k + '_' + (currentUser ? currentUser.id : 'anon');
  function countReading(symbol) {
    if (!currentUser) return;
    let n = 0, done = false;
    try { n = (parseInt(localStorage.getItem(fbKey('n')), 10) || 0) + 1; localStorage.setItem(fbKey('n'), String(n)); done = !!localStorage.getItem(fbKey('done')); } catch (e) { return; }
    fbSymbol = symbol;
    if (!done && n >= FB_AFTER) $('fbCard').classList.remove('hidden');
  }
  function fbClose(msg) {
    try { localStorage.setItem(fbKey('done'), '1'); } catch (e) {}
    if (msg) { $('fbMsg').textContent = msg; setTimeout(() => $('fbCard').classList.add('hidden'), 2500); }
    else $('fbCard').classList.add('hidden');
  }
  document.querySelectorAll('#fbCard .fb-n').forEach(b => b.addEventListener('click', () => {
    fbRating = parseInt(b.dataset.r, 10);
    document.querySelectorAll('#fbCard .fb-n').forEach(x => x.setAttribute('aria-checked', String(x === b)));
  }));
  $('fbQuote').addEventListener('change', () => $('fbNameRow').classList.toggle('hidden', !$('fbQuote').checked));
  $('fbLater').addEventListener('click', () => fbClose());
  $('fbSend').addEventListener('click', async () => {
    const body = $('fbBody').value.trim();
    if (!fbRating && !body) { $('fbMsg').textContent = 'Pick a number or write a few words first.'; return; }
    $('fbSend').disabled = true;
    try {
      const r = await fetch('/api/feedback', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rating: fbRating, body, mayQuote: $('fbQuote').checked, quoteName: $('fbName').value.trim(), symbol: fbSymbol }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { $('fbMsg').textContent = j.error || 'That did not send. Please try again.'; return; }
      fbClose('Thank you. It goes straight to the person who builds ChartGauge.');
    } catch (e) { $('fbMsg').textContent = 'That did not send. Please try again.'; }
    finally { $('fbSend').disabled = false; }
  });

  // Lesson links and "Practice this trade" inside the reading open in place.
  $('view-analyze').addEventListener('click', (e) => {
    const a = e.target.closest('a[data-lesson], #lvPractice');
    if (!a || e.metaKey || e.ctrlKey || e.shiftKey || e.button > 0) return;
    e.preventDefault();
    if (a.id === 'lvPractice') {
      practicePending = practicePlan;
      return showView('practice');
    }
    try { history.pushState({ view: 'learn' }, '', '/learn/' + a.dataset.lesson); } catch (err) {}
    showView('learn', { fromUrl: true });
    if (typeof openLesson === 'function') openLesson(a.dataset.lesson);
  });

  const EXAMPLES = ['AAPL', 'TSLA', 'MSFT', 'NVDA', 'AMZN', 'GOOGL'];
  $('examples').innerHTML = EXAMPLES.map(s => `<button class="chip" data-s="${s}">${s}</button>`).join('');
  $('examples').querySelectorAll('.chip').forEach(b => b.addEventListener('click', () => { $('symbol').value = b.dataset.s; run(b.dataset.s); }));

  // The analyze page is never blank (Dec 3 2026): with no stock chosen it
  // offers popular ones with their prices, and while a stock loads it shows
  // the page's shape in grey.
  const POPULAR = [['AAPL', 'Apple'], ['TSLA', 'Tesla'], ['MSFT', 'Microsoft'], ['NVDA', 'NVIDIA'],
    ['AMZN', 'Amazon'], ['GOOGL', 'Alphabet'], ['META', 'Meta'], ['SPY', 'S&P 500 fund']];
  let analyzeBusy = false, popularAt = 0;
  function syncAnalyzeEmpty() {
    const shown = !$('result').classList.contains('hidden');
    $('analyzeEmpty').hidden = shown || analyzeBusy;
    $('analyzeSkel').hidden = shown || !analyzeBusy;
    $('view-analyze').classList.toggle('picking', !$('analyzeEmpty').hidden);
    if (!shown && !analyzeBusy) loadPopular();
  }
  async function loadPopular() {
    const g = $('analyzeGrid');
    if (!g.children.length) g.innerHTML = POPULAR.map(([s, n]) => `<button type="button" class="an-card" data-s="${s}"><span class="an-sym">${s}</span><span class="an-name">${n}</span><span class="an-px" data-px="${s}"></span></button>`).join('');
    // Prices need an account; a visitor sees the cards without them.
    if (!isSignedIn() || Date.now() - popularAt < 60e3) return;
    popularAt = Date.now();
    try {
      const j = await (await fetch('/api/quotes?symbols=' + POPULAR.map(x => x[0]).join(','))).json();
      (j.quotes || []).forEach(q => {
        const el = g.querySelector(`[data-px="${q.symbol}"]`);
        if (!el || q.price == null || !Number.isFinite(+q.price)) return;
        const up = Number(q.changePct) >= 0;
        el.innerHTML = `${(+q.price).toFixed(2)} <span class="${up ? 'up' : 'down'}">${up ? '+' : ''}${(+q.changePct || 0).toFixed(2)}%</span>`;
      });
    } catch (e) { popularAt = 0; /* the cards still work without prices; tried again next time */ }
  }
  $('analyzeGrid').addEventListener('click', (e) => { const b = e.target.closest('.an-card'); if (!b) return; $('symbol').value = b.dataset.s; run(b.dataset.s); });

  // ---- Ticker autocomplete ----
  // Twelve Data quotes crypto as a pair. Listed here so the picker surfaces
  // them the same way it does equities.
  const CRYPTO = [
    ['BTC/USD', 'Bitcoin'], ['ETH/USD', 'Ethereum'], ['SOL/USD', 'Solana'], ['XRP/USD', 'XRP'],
    ['ADA/USD', 'Cardano'], ['DOGE/USD', 'Dogecoin'], ['AVAX/USD', 'Avalanche'], ['LINK/USD', 'Chainlink'],
    ['DOT/USD', 'Polkadot'], ['MATIC/USD', 'Polygon'], ['LTC/USD', 'Litecoin'], ['BCH/USD', 'Bitcoin Cash'],
    ['UNI/USD', 'Uniswap'], ['ATOM/USD', 'Cosmos'], ['ETC/USD', 'Ethereum Classic'], ['XLM/USD', 'Stellar'],
  ];

  // The short list is hand-written so the names read well; tickers.js, built
  // by tools/build-tickers.mjs from the exchange listings, adds every other
  // US-listed stock behind it (biggest first) so a name like Aveanna
  // Healthcare is offered rather than needing its symbol known in advance.
  const CURATED = [
    ['AAPL', 'Apple'], ['MSFT', 'Microsoft'], ['GOOGL', 'Alphabet (Class A)'], ['GOOG', 'Alphabet (Class C)'],
    ['AMZN', 'Amazon'], ['NVDA', 'NVIDIA'], ['META', 'Meta Platforms'], ['TSLA', 'Tesla'],
    ['BRK.B', 'Berkshire Hathaway'], ['JPM', 'JPMorgan Chase'], ['V', 'Visa'], ['MA', 'Mastercard'],
    ['UNH', 'UnitedHealth'], ['HD', 'Home Depot'], ['PG', 'Procter & Gamble'], ['JNJ', 'Johnson & Johnson'],
    ['XOM', 'Exxon Mobil'], ['CVX', 'Chevron'], ['KO', 'Coca-Cola'], ['PEP', 'PepsiCo'],
    ['BAC', 'Bank of America'], ['WMT', 'Walmart'], ['DIS', 'Walt Disney'], ['NFLX', 'Netflix'],
    ['ADBE', 'Adobe'], ['CRM', 'Salesforce'], ['ORCL', 'Oracle'], ['INTC', 'Intel'],
    ['AMD', 'Advanced Micro Devices'], ['QCOM', 'Qualcomm'], ['CSCO', 'Cisco'], ['IBM', 'IBM'],
    ['TXN', 'Texas Instruments'], ['AVGO', 'Broadcom'], ['MU', 'Micron'], ['PYPL', 'PayPal'],
    ['SHOP', 'Shopify'], ['UBER', 'Uber'], ['ABNB', 'Airbnb'], ['COIN', 'Coinbase'],
    ['PLTR', 'Palantir'], ['SNOW', 'Snowflake'], ['BABA', 'Alibaba'], ['NKE', 'Nike'],
    ['SBUX', 'Starbucks'], ['MCD', "McDonald's"], ['T', 'AT&T'], ['VZ', 'Verizon'],
    ['TMUS', 'T-Mobile'], ['F', 'Ford'], ['GM', 'General Motors'], ['BA', 'Boeing'],
    ['CAT', 'Caterpillar'], ['GE', 'GE Aerospace'], ['MMM', '3M'], ['HON', 'Honeywell'],
    ['UPS', 'United Parcel Service'], ['FDX', 'FedEx'], ['LMT', 'Lockheed Martin'], ['RTX', 'RTX'],
    ['GS', 'Goldman Sachs'], ['MS', 'Morgan Stanley'], ['WFC', 'Wells Fargo'], ['C', 'Citigroup'],
    ['AXP', 'American Express'], ['BLK', 'BlackRock'], ['NOW', 'ServiceNow'], ['INTU', 'Intuit'],
    ['AMAT', 'Applied Materials'], ['LRCX', 'Lam Research'], ['ASML', 'ASML'], ['ARM', 'Arm Holdings'],
    ['MRVL', 'Marvell'], ['SMCI', 'Super Micro'], ['DELL', 'Dell'], ['DDOG', 'Datadog'],
    ['NET', 'Cloudflare'], ['CRWD', 'CrowdStrike'], ['PANW', 'Palo Alto Networks'], ['ABT', 'Abbott'],
    ['PFE', 'Pfizer'], ['MRK', 'Merck'], ['LLY', 'Eli Lilly'], ['TMO', 'Thermo Fisher'],
    ['BMY', 'Bristol Myers Squibb'], ['AMGN', 'Amgen'], ['GILD', 'Gilead'], ['CVS', 'CVS Health'],
    ['COST', 'Costco'], ['TGT', 'Target'], ['LOW', "Lowe's"], ['CMCSA', 'Comcast'],
    ['SPY', 'SPDR S&P 500 ETF'], ['QQQ', 'Invesco QQQ (Nasdaq-100)'], ['DIA', 'SPDR Dow Jones ETF'],
    ['IWM', 'iShares Russell 2000'], ['VTI', 'Vanguard Total Market'], ['VOO', 'Vanguard S&P 500'],
  ];
  // Loaded on demand: a script is fetched once, the first time it is needed.
  const scriptLoads = {};
  function loadScript(src) {
    return scriptLoads[src] ||= new Promise((ok, fail) => {
      const el = document.createElement('script'); el.src = src; el.async = true;
      el.onload = ok; el.onerror = () => { delete scriptLoads[src]; fail(new Error('load ' + src)); };
      document.head.appendChild(el);
    });
  }
  // The curated list works at once; the full list of ~5,000 US stocks
  // (tickers.js, 115 KB) is fetched when someone first touches a search box,
  // or once the page is idle, instead of before the page can draw.
  let TICKERS = CURATED.slice();
  let tickersReady = null;
  function ensureTickers() {
    return tickersReady ||= loadScript('/tickers.js').then(() => {
      const seen = new Set(CURATED.map(t => t[0]));
      const extra = (Array.isArray(window.TICKER_LIST) ? window.TICKER_LIST : []).filter(t => Array.isArray(t) && t[0] && !seen.has(t[0]));
      TICKERS = CURATED.concat(extra);
      try { for (const t of extra) if (!(t[0] in nameOf)) nameOf[t[0]] = t[1]; } catch (e) {}
    }).catch(() => { tickersReady = null; });
  }
  // On real intent (a tap or a keystroke in a text box), not on focus: a
  // box can be focused by the page itself. Once loaded, the box being typed
  // in is asked to suggest again, so the fuller list shows straight away.
  const isTextBox = (t) => t && t.matches && t.matches('input[type="text"], input[type="search"], input:not([type])');
  const wantTickers = (e) => {
    if (!isTextBox(e.target) || tickersReady) return;
    ensureTickers().then(() => { const a = document.activeElement; if (isTextBox(a) && a.value) a.dispatchEvent(new Event('input', { bubbles: true })); });
  };
  document.addEventListener('pointerdown', wantTickers, true);
  document.addEventListener('input', wantTickers, true);
  const idle = window.requestIdleCallback || ((f) => setTimeout(f, 2500));
  window.addEventListener('load', () => idle(() => ensureTickers(), { timeout: 5000 }));
  // One matcher for both pickers, so the hero search and the practice ticket
  // can never offer different things for the same letters.
  //
  // The name is matched on WORD STARTS, not anywhere inside it. Matching
  // anywhere made "ea" return UnitedHealth, Lam Research and Gilead, and "on"
  // return Amazon, Johnson, Exxon and Chevron — which reads as the picker
  // showing random stocks. camelCase counts as a word boundary, so UnitedHealth
  // is United + Health and "health" still finds it.
  // Cached: with a few thousand names the split would otherwise run for every
  // one of them on every keystroke.
  const wordCache = new Map();
  function nameWords(n) {
    let w = wordCache.get(n);
    if (!w) {
      w = n.split(/[^A-Za-z0-9]+/)
        .flatMap(x => x.split(/(?=[A-Z])/))
        .filter(Boolean)
        .map(x => x.toUpperCase());
      wordCache.set(n, w);
    }
    return w;
  }
  function matchTickers(qRaw, limit) {
    const q = (qRaw || '').trim().toUpperCase();
    if (!q) return [];
    const starts = [], byName = [];
    for (const t of TICKERS.concat(CRYPTO)) {
      // "BTC" should find BTC/USD, so match the base of a pair as well.
      if (t[0].startsWith(q) || t[0].split('/')[0] === q) starts.push(t);
      else if (nameWords(t[1]).some(w => w.startsWith(q))) byName.push(t);
    }
    return starts.concat(byName).slice(0, limit || 8);
  }

  const suggestBox = $('suggest');
  let sugItems = [], sugIdx = -1;

  function renderSuggest(qRaw) {
    sugItems = matchTickers(qRaw, 8);
    if (!sugItems.length) return hideSuggest();
    sugIdx = -1;
    suggestBox.innerHTML = sugItems.map(([sym, name], i) =>
      `<div class="suggest-item" role="option" data-sym="${esc(sym)}" data-i="${i}"><span class="suggest-sym">${esc(sym)}</span><span class="suggest-name">${esc(name)}</span></div>`).join('');
    suggestBox.classList.remove('hidden');
    $('symbol').setAttribute('aria-expanded', 'true');
    suggestBox.querySelectorAll('.suggest-item').forEach(el =>
      el.addEventListener('mousedown', (e) => { e.preventDefault(); pick(el.dataset.sym); }));
  }
  function hideSuggest() { suggestBox.classList.add('hidden'); suggestBox.innerHTML = ''; sugItems = []; sugIdx = -1; $('symbol').setAttribute('aria-expanded', 'false'); }
  function pick(sym) { $('symbol').value = sym; hideSuggest(); run(sym); }
  function highlight(idx) { suggestBox.querySelectorAll('.suggest-item').forEach((el, i) => el.classList.toggle('active', i === idx)); sugIdx = idx; }

  $('symbol').addEventListener('input', () => renderSuggest($('symbol').value));
  $('symbol').addEventListener('focus', () => { if ($('symbol').value) renderSuggest($('symbol').value); });
  $('symbol').addEventListener('keydown', (e) => {
    if (suggestBox.classList.contains('hidden')) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); highlight(Math.min(sugIdx + 1, sugItems.length - 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); highlight(Math.max(sugIdx - 1, 0)); }
    else if (e.key === 'Enter' && sugIdx >= 0) { e.preventDefault(); pick(sugItems[sugIdx][0]); }
    else if (e.key === 'Escape') hideSuggest();
  });
  document.addEventListener('click', (e) => { if (!e.target.closest('.search-box')) hideSuggest(); });

  let lastData = null;
  // Each strategy opens on the candle size it is actually about: day trading on
  // 5-minute candles, long-term on daily ones. Switching strategy moves the
  // candle size with it, since a 50/200-day trend read off 5-minute candles is
  // not the thing the tab is offering.
  // Day trading is gone (Dec 2 2026): one view, on daily candles.
  const STRATEGY_INTERVAL = { longterm: '1day' };
  const INTRADAY = new Set(['1min', '5min', '15min', '30min', '1h', '4h']);
  // Days to months by default (Dec 2 2026): the tested ranges and odds are
  // on daily prices, and the site recommends against day trading.
  let strategy = 'longterm';
  let direction = 'long';
  let interval = STRATEGY_INTERVAL[strategy];   // candle size (1min … 1month)
  let rangeDays = 126;      // active range button, in trading days (0 = All)
  let view = null;          // {start, end} indices into prices for zoom/pan
  const DEFAULT_CANDLES = 90; // zoomed-in default when the interval changes
  // Intraday opens zoomed to a readable number of candles; a 126-day range of
  // 5-minute bars would otherwise arrive as a wall of them.
  let viewCandles = INTRADAY.has(interval) ? DEFAULT_CANDLES : null;
  let chartType = 'candle'; // 'candle' | 'line'
  // Overlay visibility. The chart opens on price alone: the moving averages
  // and the projection are readings laid over it, and someone learning to
  // read a chart should see the bars before anything is drawn on them.
  const show = { fast: false, slow: false, proj: false, levels: false, volume: false };
  const showAll = show;

  // Display mode. Simple keeps the chart and the exit levels and hides the rest;
  // it changes what is rendered, never what is computed.
  // ---- Display preferences ----
  // Replaces the old Simple/Advanced pair. Two presets could never match what
  // any particular reader wanted; these are the same switches, individually.
  // Advanced switch (Dec 2 2026): off by default, remembered per browser.
  let advOn = false;
  try { advOn = localStorage.getItem('cg_adv') === '1'; } catch (e) {}
  const applyAdv = () => {
    document.documentElement.classList.toggle('adv-off', !advOn);
    const t = $('advToggle'); if (t) { t.setAttribute('aria-checked', advOn ? 'true' : 'false'); t.classList.toggle('on', advOn); }
  };
  applyAdv();
  if ($('advToggle')) $('advToggle').addEventListener('click', () => {
    advOn = !advOn; try { localStorage.setItem('cg_adv', advOn ? '1' : '0'); } catch (e) {}
    applyAdv();
    if (typeof drawChart === 'function' && lastData) { try { drawChart(); } catch (e) {} }
  });
  const PREFS_KEY = 'chartgauge_prefs';
  const PREF_DEFS = [
    { k: 'levels',       on: true,  sel: '#levelsCard',     name: 'Stop loss and take profit',
      desc: 'Exit levels derived from ATR and recent swing highs and lows.' },
    { k: 'tiles',        on: false, sel: '.tiles',          name: 'Key figures',
      desc: 'The row of headline numbers above the indicator grid.' },
    { k: 'tech',         on: true,  sel: '#techCard',       name: 'Technical readings',
      desc: 'All thirteen indicators in a grid, each with a one-line read.' },
    { k: 'patterns',     on: true,  sel: '#patCard',        name: 'Patterns on this chart',
      desc: 'Candlestick, gap, breakout and chart patterns on the latest bars, with what happened after each in our own test.' },
    { k: 'projection',   on: true,  sel: '#bandsCard',      name: 'Likely price range',
      desc: 'Where the price is likely to be, as a range that has held 8 times in 10. It says how far the price may move, not which way.' },
    { k: 'fundamentals', on: true,  sel: '#fundCard',       name: 'Fundamentals',
      desc: 'Revenue, margins, valuation ratios and company profile.' },
    { k: 'news',         on: true,  sel: '#newsCard',       name: 'News',
      desc: 'Recent headlines for the symbol.' },
    { k: 'summary',      on: true,  sel: '.ai-card', name: 'Written summary',
      desc: 'Two sentences on where the price will likely land and what could move it more.' },
    { k: 'overlays',     on: true,  sel: '#overlays',       name: 'Chart layer buttons',
      desc: 'The Candles / SMA / Projection toggles above the chart.' },
    { k: 'ranges',       on: true,  sel: '.tf-group',       name: 'Candle size and history',
      desc: 'The interval and history buttons under the chart.' },
  ];
  let prefs = {};
  PREF_DEFS.forEach(d => { prefs[d.k] = d.on; });
  try {
    const saved = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
    PREF_DEFS.forEach(d => { if (typeof saved[d.k] === 'boolean') prefs[d.k] = saved[d.k]; });
  } catch (e) {}
  const savePrefs = () => { try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch (e) {} };

  function applyPrefs() {
    PREF_DEFS.forEach(d => {
      document.querySelectorAll(d.sel).forEach(el => el.classList.toggle('pref-off', !prefs[d.k]));
    });
    // With the whole right-hand column off, the grid should not leave a gap
    // where it used to be.
    const sideOff = !prefs.summary && !prefs.upload;
    document.body.classList.toggle('no-sidebar', sideOff);
    const side = document.querySelector('.sidebar');
    if (side) side.classList.toggle('pref-off', sideOff);
  }

  function renderSettings(hostId) {
    const host = $(hostId || 'settingsHost');
    if (!host) return;
    host.innerHTML = PREF_DEFS.map(d =>
      `<label class="set-row"><span class="set-text"><span class="set-name">${esc(d.name)}</span>`
      + `<span class="set-desc">${esc(d.desc)}</span></span>`
      + `<input type="checkbox" class="set-box" data-k="${d.k}"${prefs[d.k] ? ' checked' : ''} />`
      + `<span class="set-switch" aria-hidden="true"></span></label>`).join('');
    host.querySelectorAll('.set-box').forEach(b => b.addEventListener('change', () => {
      prefs[b.dataset.k] = b.checked;
      savePrefs(); applyPrefs();
      // The same switches exist in two places; keep the other one honest.
      syncSettingBoxes();
    }));
  }
  // Reflects the current prefs into every rendered switch without re-rendering,
  // so toggling in the drawer does not rebuild the settings page under you.
  function syncSettingBoxes() {
    document.querySelectorAll('.set-box').forEach(b => {
      if (typeof prefs[b.dataset.k] === 'boolean') b.checked = prefs[b.dataset.k];
    });
  }

  function setAllPrefs(on) {
    PREF_DEFS.forEach(d => { prefs[d.k] = on; });
    savePrefs(); applyPrefs(); syncSettingBoxes();
  }
  function resetPrefs() {
    PREF_DEFS.forEach(d => { prefs[d.k] = d.on; });
    savePrefs(); applyPrefs(); syncSettingBoxes();
  }

  // Axis gutters, TradingView-style: price scale down the right edge, time
  // scale along the bottom. Dragging either one rescales that axis.
  let AXIS_W = 58;            // price gutter, re-measured per draw
  const AXIS_H = 26;
  // Decimals that suit the magnitude: 2dp is noise on BTC and far too few on
  // a sub-cent coin.
  const pxFmt = (v) => {
    const a = Math.abs(v);
    return a >= 1000 ? v.toFixed(0) : a >= 1 ? v.toFixed(2) : a >= 0.01 ? v.toFixed(4) : v.toFixed(6);
  };
  // The price axis auto-fits the visible bars until you scale or drag it
  // vertically; from then on it holds an explicit window, like TradingView,
  // until a double-click hands it back to auto-fit.
  let yManual = null;       // {lo, hi} in price units, or null for auto-fit
  let lastY = null;         // last drawn {lo, hi, plotH, top} so drags can do maths

  // Watchlist rows live up here because the renderer below reads them to draw
  // the entry/stop/target lines. They were declared further down, guarded with
  // `typeof wlRow === 'function'`, which is not the guard it looks like: a
  // const in its temporal dead zone throws on typeof rather than reporting
  // undefined, so the guard would have raised the very error it was avoiding.
  // Up here because the renderer draws the open position on the chart.
  let paperState = null;
  let watchRows = [];            // [{symbol, created, entry, stop, target}]
  let wlSym = null, wlQuote = null;
  const wlRow = (sym) => watchRows.find(r => r.symbol === sym) || null;
  // Filled by the renderer each frame: where the watchlist levels landed,
  // so a pointer can be matched to one.
  let wlLevelBands = [];
  let hover = null;         // {x, y} in CSS px for the crosshair, or null
  let liveBar = null;       // index of the bar currently being formed by ticks

  // How many take-profit levels to show. Each is a multiple of the risk the
  // stop implies, so they are derived here rather than refetched — changing
  // the count is instant.
  const TP_KEY = 'chartgauge_tp_count';
  let tpCount = 3;
  try { const n = parseInt(localStorage.getItem(TP_KEY), 10); if (n >= 1 && n <= 6) tpCount = n; } catch (e) {}
  // Filled from /api/auth/me. Until it arrives, assume the free ceiling so the
  // interface never briefly offers something it will then take away.
  let limits = { pro: false, takeProfits: 1, aiPerDay: 3, aiUsed: 0, watchMax: 10, alertMax: 3 };
  let launch = { free: false, until: null };
  // Formatted in UTC from the last free day, so the date shown is the date
  // promised rather than shifting a day backwards in western timezones.
  const launchDate = () => launch.lastFree
    ? new Date(launch.lastFree).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })
    : '';
  const maxTp = () => (limits.pro ? 5 : Math.max(1, limits.takeProfits || 1));
  // A 402 from the server means the feature is Pro-only. One shape for the
  // message everywhere, with a link that actually goes to the Plans page.
  const isProGate = (j) => j && j.error === 'pro_required';
  const proGateHtml = (j) => `<p class="pro-gate">${esc(j.message || 'This is part of Pro.')}`
    + ` <button type="button" class="link-btn" data-goto-pricing>See plans</button></p>`;
  document.addEventListener('click', (e) => {
    const b = e.target.closest && e.target.closest('[data-goto-pricing]');
    if (b) { e.preventDefault(); showView('pricing'); }
  });
  function targetsFor(L) {
    if (!L || !(L.riskPerShare > 0)) return [];
    const long = L.direction !== 'short';
    return Array.from({ length: Math.min(tpCount, maxTp()) }, (_, i) => {
      const r = i + 1;
      const price = long ? L.entry + r * L.riskPerShare : L.entry - r * L.riskPerShare;
      return { r, price, pct: Math.abs(price - L.entry) / L.entry * 100 };
    });
  }

  // Candle colours are user-adjustable per element (body / border / wick) and
  // persist locally. Unset entries fall back to the theme's up/down colours.
  const CANDLE_KEY = 'chartgauge_candle_colors';
  let candleOverrides = null;
  try { candleOverrides = JSON.parse(localStorage.getItem(CANDLE_KEY) || 'null'); } catch (e) {}
  function defaultCandleColors() {
    const g = col('--good'), b = col('--bad');
    return { upBody: g, upBorder: g, upWick: g, downBody: b, downBorder: b, downWick: b };
  }
  const candleColors = () => Object.assign(defaultCandleColors(), candleOverrides || {});

  // Approx bars per trading day per interval, so a range like "6M" spans ~6
  // months of history regardless of the candle size.
  const BARS_PER_DAY = { '1min': 390, '5min': 78, '15min': 26, '30min': 13, '1h': 7, '4h': 2, '1day': 1, '1week': 0.2, '1month': 1 / 21 };
  // How long one bar covers, so a live tick can tell "still this candle" from
  // "a new candle has started".
  const INTERVAL_MS = { '1min': 60e3, '5min': 300e3, '15min': 900e3, '30min': 1800e3, '1h': 3600e3, '4h': 144e5, '1day': 864e5, '1week': 6048e5, '1month': 26298e5 };
  // API dates are "YYYY-MM-DD" or "YYYY-MM-DD HH:MM:SS"; parse as local time so
  // bucket maths lines up with the series already on screen.
  function barTime(dateStr) {
    const m = String(dateStr || '').match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/);
    if (!m) return NaN;
    return new Date(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0)).getTime();
  }
  const fmtBarDate = (ms, iv) => {
    const d = new Date(ms), p2 = (n) => String(n).padStart(2, '0');
    const day = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
    return (INTERVAL_MS[iv] || 864e5) < 864e5 ? `${day} ${p2(d.getHours())}:${p2(d.getMinutes())}:00` : day;
  };

  // Strategy tabs (Day trading / Long-term). Long-term is long-only, so the
  // Long/Short toggle only shows for day trading.
  // One view since day trading was removed (Dec 2 2026). Old links that end
  // in /day-trading or /long-term still open, on the daily chart.
  function setStrategy() {
    strategy = 'longterm';
    const iv = STRATEGY_INTERVAL.longterm;
    if (iv !== interval) {
      interval = iv;
      viewCandles = INTRADAY.has(interval) ? DEFAULT_CANDLES : null;
      syncIntervalButtons();
      $('range').querySelectorAll('.range-btn').forEach(x => x.classList.remove('active'));
      syncPressed('range');
    }
  }
  const SLUG_MODE = { 'day-trading': 'longterm', 'long-term': 'longterm' };
  const stockPath = (sym) => '/stock/' + sym;
  // The markup ships one interval marked active; this is what keeps that
  // marker true after the state changes it.
  // aria-pressed follows the active class, so a screen reader hears which
  // interval and range are chosen.
  function syncPressed(id) {
    $(id).querySelectorAll('.range-btn').forEach(x => x.setAttribute('aria-pressed', x.classList.contains('active') ? 'true' : 'false'));
  }
  function syncIntervalButtons() {
    $('interval').querySelectorAll('.range-btn').forEach(x =>
      x.classList.toggle('active', x.dataset.iv === interval));
    syncPressed('interval');
  }
  syncIntervalButtons();
  syncPressed('range');
  // Chart range buttons (how far back to view)
  $('range').querySelectorAll('.range-btn').forEach(b => b.addEventListener('click', () => {
    $('range').querySelectorAll('.range-btn').forEach(x => x.classList.remove('active'));
    b.classList.add('active');
    syncPressed('range');
    rangeDays = parseInt(b.dataset.days, 10);
    viewCandles = null;               // an explicit history range overrides the candle default
    resetView(); drawChart();
  }));
  // Candle interval buttons (each candle = this much time; refetches, resets to a zoomed-in view)
  $('interval').querySelectorAll('.range-btn').forEach(b => b.addEventListener('click', () => {
    $('interval').querySelectorAll('.range-btn').forEach(x => x.classList.remove('active'));
    b.classList.add('active');
    syncPressed('interval');
    interval = b.dataset.iv;
    viewCandles = DEFAULT_CANDLES;    // reset zoom to a sensible in-view amount on every interval change
    $('range').querySelectorAll('.range-btn').forEach(x => x.classList.remove('active'));
    syncPressed('range');
    if (lastData) run(lastData.symbol);
  }));
  // Overlay toggles: candles/line, each SMA, projection (redraw only, no refetch)
  $('overlays').querySelectorAll('.ov').forEach(b => b.addEventListener('click', () => {
    const k = b.dataset.k;
    if (!k) return;                   // the Colors pill opens a panel instead
    if (k === 'type') {
      chartType = chartType === 'candle' ? 'line' : 'candle';
      $('ovType').textContent = chartType === 'candle' ? 'Candles' : 'Line';
    } else {
      show[k] = !show[k];
      b.classList.toggle('active', show[k]);
    }
    drawChart();
  }));

  // Candle colour controls (body / border / wick, per direction)
  const cpInputs = () => $('colorPanel').querySelectorAll('input[data-c]');
  function syncColorInputs() {
    const c = candleColors();
    cpInputs().forEach(i => { if (/^#[0-9a-f]{6}$/i.test(c[i.dataset.c] || '')) i.value = c[i.dataset.c]; });
  }
  $('ovColors').addEventListener('click', () => {
    const open = $('colorPanel').classList.toggle('hidden') === false;
    $('ovColors').classList.toggle('active', open);
    if (open) syncColorInputs();
  });
  cpInputs().forEach(i => i.addEventListener('input', () => {
    candleOverrides = Object.assign(candleColors(), { [i.dataset.c]: i.value });
    try { localStorage.setItem(CANDLE_KEY, JSON.stringify(candleOverrides)); } catch (e) {}
    if (chartType !== 'candle') { chartType = 'candle'; $('ovType').textContent = 'Candles'; }
    drawChart();
  }));
  $('cpReset').addEventListener('click', () => {
    candleOverrides = null;
    try { localStorage.removeItem(CANDLE_KEY); } catch (e) {}
    syncColorInputs(); drawChart();
  });

  // ---- Slide-out menu ----
  // Thirteen destinations plus fourteen display switches is too much to sit
  // across the top, so everything that changes what you see lives behind one
  // control. The top strip stays on wide screens, where there is room for it.
  const drawer = $('drawer'), scrim = $('drawerScrim');
  let drawerOpen = false, lastFocus = null;

  // The destinations, with a line each saying what they are for. This is now
  // the only navigation, so a label alone is not enough — someone opening
  // "Movers" for the first time should not have to guess.
  const DESTINATIONS = [
    { v: 'home', t: 'Home',      d: 'Look up any stock, and see where the major indices sit today.' },
    { v: 'analyze', t: 'Analyze',   d: 'The full read on one symbol: candlestick chart, thirteen indicators, exit levels and the measured base rate.' },
    { v: 'markets', t: 'Markets',   d: 'Live quotes for the major US indices and the most active stocks.' },
    { v: 'movers', t: 'Movers',    d: 'What is moving right now, ranked by how unusual the volume and the day\u2019s range are.' },
    { v: 'watchlist', t: 'Watchlist', d: 'The stocks you follow, with live prices and one-click analysis.' },
    { v: 'alerts', t: 'Alerts',    d: 'Set a target above or below the current price and get flagged when a stock crosses it.', badge: 'alertBadge' },
    { v: 'practice', t: 'Practice',  d: 'A practice account with pretend money, so you can rehearse position sizing against your own risk limits. Nothing here touches a broker.' },
    { v: 'learn', t: 'Learn',     d: 'Twenty-six short lessons with quizzes, from protecting your money first to what the evidence says about charts and trading.' },
    { v: 'compare', t: 'Compare',   d: 'Put two or more companies side by side on valuation, margins, growth and debt.' },
    { v: 'screener', t: 'Screener',  d: 'Filter a curated list of stocks by sector, market capitalization and price.' },
    { v: 'pricing', t: 'Billing',   d: 'What a free account includes, what Pro adds, and what each billing period works out to per month.' },
    { v: 'settings', t: 'Settings',  d: 'Turn any part of the analysis on or off: the score, the indicators, the price range, the summary.' },
    { v: 'admin', t: 'Admin',     d: 'Registered accounts, service status, usage and recent errors.', admin: true },
  ];

  function buildDrawerNav() {
    const host = $('drawerNav');
    if (!host) return;
    const isAdmin = !!(currentUser && currentUser.admin);
    host.innerHTML = '';
    DESTINATIONS.forEach(dst => {
      if (dst.admin && !isAdmin) return;
      const a = document.createElement('a');
      a.className = 'drawer-link' + (dst.v === currentView ? ' active' : '');
      a.dataset.view = dst.v;
      a.href = dst.v === 'home' ? '/' : '/' + dst.v;
      a.innerHTML = `<span class="drawer-link-top"><span class="dl-dot" aria-hidden="true"></span>`
        + `<span class="drawer-link-name">${esc(dst.t)}</span>`
        + (dst.badge ? `<span class="nav-badge hidden" id="${dst.badge}"></span>` : '')
        + `</span><span class="drawer-link-desc">${esc(dst.d)}</span>`;
      a.addEventListener('click', (e) => { e.preventDefault(); showView(dst.v); closeDrawer(); });
      host.appendChild(a);
    });
    // The badge element is rebuilt with the menu, so restore what it was showing.
    if (typeof lastAlertCount === 'number') updateAlertBadge(lastAlertCount);
  }

  function openDrawer() {
    if (!drawer) return;
    buildDrawerNav();
    lastFocus = document.activeElement;
    drawerOpen = true;
    document.body.classList.add('drawer-open');
    drawer.setAttribute('aria-hidden', 'false');
    scrim.hidden = false;
    $('navToggle').setAttribute('aria-expanded', 'true');
    if ($('navMore')) $('navMore').setAttribute('aria-expanded', 'true');
    if ($('tabMore')) $('tabMore').setAttribute('aria-expanded', 'true');
    const first = drawer.querySelector('.drawer-close');
    if (first) first.focus();
  }
  function closeDrawer() {
    if (!drawer) return;
    drawerOpen = false;
    document.body.classList.remove('drawer-open');
    drawer.setAttribute('aria-hidden', 'true');
    scrim.hidden = true;
    $('navToggle').setAttribute('aria-expanded', 'false');
    if ($('navMore')) $('navMore').setAttribute('aria-expanded', 'false');
    if ($('tabMore')) $('tabMore').setAttribute('aria-expanded', 'false');
    if (lastFocus && lastFocus.focus) lastFocus.focus();
  }
  if ($('navToggle')) $('navToggle').addEventListener('click', () => drawerOpen ? closeDrawer() : openDrawer());
  if ($('navMore')) $('navMore').addEventListener('click', () => drawerOpen ? closeDrawer() : openDrawer());
  if ($('tabMore')) $('tabMore').addEventListener('click', () => drawerOpen ? closeDrawer() : openDrawer());
  if ($('drawerClose')) $('drawerClose').addEventListener('click', closeDrawer);
  if (scrim) scrim.addEventListener('click', closeDrawer);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && drawerOpen) closeDrawer(); });

  if ($('setAllOn')) $('setAllOn').addEventListener('click', () => setAllPrefs(true));
  if ($('setAllOff')) $('setAllOff').addEventListener('click', () => setAllPrefs(false));
  if ($('setReset')) $('setReset').addEventListener('click', resetPrefs);
  applyPrefs();

  window.addEventListener('resize', drawChart);

  // ---- Light and dark mode ----
  // theme.js set the starting theme in <head>. The button flips it and
  // remembers the choice; the chart is redrawn because canvas colors are
  // read from the CSS tokens at draw time.
  const THEME_KEY = 'chartgauge_theme';
  const themeNow = () => document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
  function syncThemeUi() {
    const t = themeNow(), next = t === 'light' ? 'dark' : 'light';
    const b = $('themeToggle');
    if (b) { b.setAttribute('aria-label', `Switch to ${next} mode`); b.title = `Switch to ${next} mode`; }
    const m = document.querySelector('meta[name="theme-color"]');
    if (m) m.setAttribute('content', t === 'light' ? '#fbfbfc' : '#08090a');
  }
  function applyTheme(t, remember) {
    const root = document.documentElement;
    // A short cross-fade, only while switching (never on page load).
    if (!lessMotion()) { root.classList.add('theme-anim'); clearTimeout(applyTheme.t); applyTheme.t = setTimeout(() => root.classList.remove('theme-anim'), 400); }
    root.setAttribute('data-theme', t);
    if (remember) { try { localStorage.setItem(THEME_KEY, t); } catch (e) {} }
    syncThemeUi();
    try { drawChart(); } catch (e) {}
  }
  if ($('themeToggle')) $('themeToggle').addEventListener('click', () => {
    const next = themeNow() === 'light' ? 'dark' : 'light';
    applyTheme(next, true);
    announce(`${next === 'light' ? 'Light' : 'Dark'} mode on.`);
  });
  window.addEventListener('themechange', () => { syncThemeUi(); try { drawChart(); } catch (e) {} });
  syncThemeUi();

  function lessMotionNow() { return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); }
  // ---- Page motion (Nov 8 2026, after resend.com's) ----
  // The header's bottom line appears once the page has scrolled.
  const topbarEl = document.querySelector('.topbar');
  const markScrolled = () => { if (topbarEl) topbarEl.classList.toggle('scrolled', (document.body.scrollTop || document.documentElement.scrollTop || window.scrollY || 0) > 8); };
  document.addEventListener('scroll', markScrolled, { capture: true, passive: true });
  // While scrolling, styles.css drops the header refraction and pauses the
  // background drift (the two costliest effects); they return at rest.
  let scrollIdle = 0;
  document.addEventListener('scroll', () => {
    if (!scrollIdle) document.documentElement.classList.add('is-scrolling');
    clearTimeout(scrollIdle);
    scrollIdle = setTimeout(() => { scrollIdle = 0; document.documentElement.classList.remove('is-scrolling'); }, 160);
  }, { capture: true, passive: true });
  markScrolled();
  // The hero drawing is decoration shown only on wide screens, so it lives in
  // a <template> and is added to the page only there: on a phone its ~90
  // elements never exist.
  (function heroArt() {
    const tpl = $('heroArtTpl'); if (!tpl || !window.matchMedia) return;
    const mq = matchMedia('(min-width: 1180px)');
    const add = () => { if (mq.matches && !document.querySelector('.hero-art')) tpl.after(tpl.content.cloneNode(true)); };
    add(); if (mq.addEventListener) mq.addEventListener('change', add);
  })();
  // The hero search types its examples, with a caret, until someone uses it.
  (function typePlaceholder() {
    const el = $('heroInput');
    if (!el || lessMotionNow()) return;
    const words = ['Apple', 'NVDA', 'BTC/USD', 'Tesla', 'Microsoft', 'ETH/USD'];
    let w = 0, i = 0, del = false, stopped = false, timer = 0;
    const stop = () => { stopped = true; clearTimeout(timer); el.placeholder = 'Apple, NVDA, BTC/USD'; };
    el.addEventListener('focus', stop, { once: true });
    el.addEventListener('input', stop, { once: true });
    const tick = () => {
      if (stopped) return;
      const word = words[w];
      // Paused while the page is hidden or the home view is not on screen.
      if (document.hidden || (typeof currentView !== 'undefined' && currentView !== 'home')) { timer = setTimeout(tick, 600); return; }
      i += del ? -1 : 1;
      el.placeholder = word.slice(0, i) + (i % 2 || del ? '|' : ' |');
      if (!del && i === word.length) { del = true; timer = setTimeout(tick, 1400); return; }
      if (del && i === 0) { del = false; w = (w + 1) % words.length; timer = setTimeout(tick, 350); return; }
      timer = setTimeout(tick, del ? 45 : 95);
    };
    // Starts once the page has finished loading, so it does not compete with it.
    const begin = () => { timer = setTimeout(tick, 1400); };
    if (document.readyState === 'complete') begin(); else window.addEventListener('load', begin, { once: true });
  })();

  // ---- Scroll reveal ----
  // Home page only. Sections and cards rise into place every time they scroll into sight,
  // and are quietly reset once they are fully off screen, so scrolling back
  // plays them again. The motion follows the scroll: scrolling down, a block
  // comes up from below on an ease-in (slow, then faster); scrolling up, it
  // comes down from above on an ease-out (fast, then settling). Whatever is
  // already in sight when first seen is left alone, so the first view never
  // flickers and live quotes re-rendering in place never replay.
  const REVEAL_SEL = '.start-card, .home-chart, .record-h, .record-line, .home-h, .steps > li, .tool, .plan2, .faq, .home-end, .card, .learn-card, .plan-card, .quote-card, .wl-card';
  const canReveal = ('IntersectionObserver' in window) && !matchMedia('(prefers-reduced-motion: reduce)').matches;
  let scrollUp = false, lastScrollY = 0;
  const scrollY = () => document.body.scrollTop || document.documentElement.scrollTop || window.scrollY || 0;
  if (canReveal) document.addEventListener('scroll', () => {
    const y = scrollY();
    if (y !== lastScrollY) { scrollUp = y < lastScrollY; lastScrollY = y; }
  }, { capture: true, passive: true });
  // Phones and tablets: each block plays once, then stays put. Replaying on
  // every flick made content blink in and out under the thumb.
  const revealOnce = !!(window.CG_DEVICE && window.CG_DEVICE.touch);
  const revealPlayed = new WeakSet();
  function revealArm(el) {
    if (revealOnce && revealPlayed.has(el)) return;
    if (el.classList.contains('rv') && !el.classList.contains('in')) return;
    const i = el.parentElement ? Array.prototype.indexOf.call(el.parentElement.children, el) % 4 : 0;
    el.style.setProperty('--rd', (i * 80) + 'ms');
    el.classList.remove('in', 'rv-up');
    el.classList.add('rv');
  }
  function revealPlay(el) {
    if (!el.classList.contains('rv') || el.classList.contains('in')) return;
    revealPlayed.add(el);
    el.classList.toggle('rv-up', scrollUp && !revealOnce);
    void el.offsetWidth;  // commit the start position before moving
    el.addEventListener('transitionend', function done(ev) {
      if (ev.target !== el || ev.propertyName !== 'opacity') return;
      el.removeEventListener('transitionend', done);
      // Landed: drop the classes so its own hover transitions are in charge.
      if (el.classList.contains('in')) el.classList.remove('rv', 'in', 'rv-up');
    });
    el.classList.add('in');
  }
  // Out: fully off screen re-arms it (it is out of sight, so no flash).
  const revealOutIO = canReveal ? new IntersectionObserver((entries) => entries.forEach(e => {
    if (!e.boundingClientRect.height) return;  // in a hidden view
    if (!e.isIntersecting) revealArm(e.target);
  }), { threshold: 0 }) : null;
  // In: a little way into the screen, it plays.
  const revealInIO = canReveal ? new IntersectionObserver((entries) => entries.forEach(e => {
    if (e.isIntersecting && e.boundingClientRect.height) revealPlay(e.target);
  }), { rootMargin: '-6% 0px -6% 0px', threshold: 0 }) : null;
  const revealIO = revealOutIO;
  let revealQueued = false;
  // Live quotes and the marquee change the DOM many times a second, so a
  // DOM change only arms blocks not seen before; showing a view (full=true)
  // re-arms everything on it.
  const revealSeen = new WeakSet();
  let revealFull = false;
  function revealScan(full) {
    if (full === true) revealFull = true;
    if (!canReveal || revealQueued) return;
    revealQueued = true;
    requestAnimationFrame(() => {
      revealQueued = false;
      const all = revealFull; revealFull = false;
      document.querySelectorAll('#view-home ' + REVEAL_SEL.split(', ').join(', #view-home ')).forEach(el => {
        if (!all && revealSeen.has(el)) return;
        if (!el.getClientRects().length) return;
        revealSeen.add(el);
        // Re-observing asks for a fresh first report, which matters after a
        // view is shown: its blocks below the fold get armed then.
        revealOutIO.unobserve(el); revealOutIO.observe(el);
        revealInIO.unobserve(el); revealInIO.observe(el);
      });
    });
  }
  if (revealIO) new MutationObserver(() => revealScan()).observe($('main'), { childList: true, subtree: true });

  // Home headline: each word rises in on load, one after another. The words
  // stay plain text with spaces between, so wrapping and reading are unchanged.
  (function splitHero() {
    const h = document.querySelector('#view-home .hero-h');
    if (!h || h.querySelector('.hw') || h.children.length) return;
    const words = h.textContent.trim().split(/\s+/);
    h.textContent = '';
    words.forEach((w, i) => {
      const s = document.createElement('span');
      s.className = 'hw'; s.textContent = w; s.style.setProperty('--wi', i);
      h.appendChild(s);
      if (i < words.length - 1) h.appendChild(document.createTextNode(' '));
    });
    h.classList.add('hero-split');
  })();

  function sma(a, n) { return a.map((_, i) => i >= n - 1 ? a.slice(i - n + 1, i + 1).reduce((x, y) => x + y, 0) / n : null); }

  function resetView() {
    yManual = null;
    if (!lastData) { view = null; return; }
    const len = lastData.prices.length;
    let n;
    if (viewCandles) n = Math.min(viewCandles, len);
    else if (rangeDays > 0) n = Math.min(Math.max(Math.round(rangeDays * (BARS_PER_DAY[interval] || 1)), 10), len);
    else n = len;
    view = { start: len - Math.max(n, 10), end: len };
  }

  function drawChart() {
    // Layers whose buttons live under Advanced are not drawn while it is off.
    const show = advOn ? showAll : Object.assign({}, showAll, { fast: false, slow: false, volume: false });
    const d = lastData; if (!d || !view) return;
    const canvas = $('chart');
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth, h = canvas.clientHeight || 440;
    canvas.width = w * dpr; canvas.height = h * dpr;
    const ctx = canvas.getContext('2d'); ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);

    const prices = d.prices, len = prices.length;
    let start = Math.max(0, Math.floor(view.start));
    let end = Math.min(len, Math.ceil(view.end));
    if (end - start < 3) return;
    const bars = prices.slice(start, end);
    const showForecast = show.proj && end >= len;
    const fc = showForecast ? (d.forecast || []) : [];

    const fastN = d.maFast ? d.maFast.period : 20;
    const slowN = d.maSlow ? d.maSlow.period : 50;
    const closes = prices.map(p => p.close);
    const visFast = show.fast ? sma(closes, fastN).slice(start, end) : [];
    const visSlow = show.slow ? sma(closes, slowN).slice(start, end) : [];

    // y-range from visible highs/lows, visible SMA values, and forecast
    const vals = [];
    bars.forEach(p => { vals.push(p.high, p.low); });
    visFast.concat(visSlow).forEach(v => { if (v != null) vals.push(v); });
    fc.forEach(v => vals.push(v));
    // On the front page the exits are the point, so the stop and the first
    // target are always inside the frame.
    if (currentView === 'home' && show.levels && d.levels) {
      vals.push(d.levels.stop);
      const t0 = targetsFor(d.levels)[0]; if (t0) vals.push(t0.price);
    }
    const min = Math.min(...vals), max = Math.max(...vals);
    const pad = (max - min) * 0.08 || 1;
    // Auto-fit the visible bars unless the user has taken manual control of
    // the price axis by scaling or dragging it.
    let lo = min - pad, hi = max + pad;
    if (yManual && yManual.hi > yManual.lo) { lo = yManual.lo; hi = yManual.hi; }
    const AXF0 = '11.5px ui-sans-serif, system-ui, -apple-system, sans-serif';
    ctx.font = AXF0;
    let widest = Math.max(ctx.measureText(pxFmt(hi)).width, ctx.measureText(pxFmt(lo)).width);
    // The open position's running result sits in this gutter rather than over
    // the candles, so the gutter has to be measured wide enough to take it.
    const posNow = (paperState && paperState.account && lastData)
      ? paperState.account.positions.find(p => p.symbol === lastData.symbol) : null;
    if (posNow) widest = Math.max(widest, ctx.measureText('+$000,000.00').width);
    AXIS_W = Math.round(Math.max(56, Math.min(132, widest + 26)));
    const padL = 8, padR = AXIS_W, padT = 12, padB = AXIS_H;
    // Volume gets its own pane below the price, so turning it on shortens the
    // candles rather than drawing bars across them.
    const volH = show.volume ? Math.max(28, Math.round((h - padT - AXIS_H) * 0.18)) : 0;
    const volGap = show.volume ? 8 : 0;
    const plotW = w - padL - padR, plotH = h - padT - padB - volH - volGap;
    const total = bars.length + fc.length;
    // Breathing room between the newest candle and the price scale. Without
    // it the last bar lands hard against the gutter and the price and P&L
    // tags sit on top of exactly the candles being watched. The scale itself
    // does not move: only the bars are laid out inside the narrower span.
    const RIGHT_GAP = Math.max(16, Math.min(96, plotW * 0.07));
    const barsW = Math.max(1, plotW - RIGHT_GAP);
    const X = (i) => padL + (barsW * i) / (total - 1);
    const Y = (v) => padT + plotH * (1 - (v - lo) / (hi - lo));
    const axX = padL + plotW, axY = padT + plotH;
    // The time axis belongs under everything, not under the price plot:
    // with a volume pane between them, axY is the top of the volume.
    const timeY = axY + volH + volGap;
    lastY = { lo, hi, plotH, top: padT };

    const AXF = '11px ui-sans-serif, system-ui, -apple-system, sans-serif';
    const NUMF = '11.5px ui-sans-serif, system-ui, -apple-system, sans-serif';
    ctx.font = NUMF; ctx.lineWidth = 1;

    // A rounded tag on an axis, which is how prices and times read on a modern
    // chart — far quieter than text floating over the plot.
    const roundRect = (x, y, rw, rh, r) => {
      if (ctx.roundRect) { ctx.beginPath(); ctx.roundRect(x, y, rw, rh, r); return; }
      ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + rw, y, x + rw, y + rh, r);
      ctx.arcTo(x + rw, y + rh, x, y + rh, r); ctx.arcTo(x, y + rh, x, y, r); ctx.arcTo(x, y, x + rw, y, r); ctx.closePath();
    };
    const axisTagY = [];   // centres of tags already placed in the price gutter
    const priceTag = (text, y, bg, fg) => {
      ctx.font = NUMF;
      const tw = Math.min(ctx.measureText(text).width, AXIS_W - 14);
      const bw = tw + 11, bh = 16, bx = axX + 4, by = Math.max(padT, Math.min(axY - bh, y - bh / 2));
      ctx.fillStyle = bg; roundRect(bx, by, bw, bh, 4); ctx.fill();
      ctx.fillStyle = fg; ctx.fillText(text, bx + 5.5, by + 11.5);
      axisTagY.push(by + bh / 2);
      return by;
    };

    // Horizontal grid only, and faint: vertical rules made it read as paper.
    // The numbers are drawn last, once tags have claimed their positions.
    const gridLabels = [];
    ctx.strokeStyle = col('--border');
    for (let g = 0; g <= 4; g++) {
      const val = lo + (hi - lo) * g / 4, y = Y(val);
      ctx.globalAlpha = .55;
      ctx.beginPath(); ctx.moveTo(padL, Math.round(y) + .5); ctx.lineTo(axX, Math.round(y) + .5); ctx.stroke();
      ctx.globalAlpha = 1;
      gridLabels.push({ text: pxFmt(val), y });
    }

    // Dates sit in the gutter with no tick marks.
    const ticks = Math.max(2, Math.min(6, Math.floor(barsW / 130)));
    ctx.font = AXF; ctx.fillStyle = col('--muted');
    for (let t = 0; t < ticks; t++) {
      const j = Math.round((bars.length - 1) * t / (ticks - 1));
      const lbl = bars[j].date, lw = ctx.measureText(lbl).width;
      ctx.fillText(lbl, Math.max(padL, Math.min(axX - lw, X(j) - lw / 2)), timeY + 18);
    }
    function line(arr, offset, color, dashed) {
      ctx.beginPath(); ctx.strokeStyle = color; ctx.lineWidth = 2; ctx.setLineDash(dashed ? [5, 4] : []);
      let started = false;
      arr.forEach((v, i) => { if (v == null) return; const x = X(i + offset), y = Y(v); if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y); });
      ctx.stroke(); ctx.setLineDash([]);
    }

    if (chartType === 'candle') {
      const cw = Math.max(1, (barsW / total) * 0.68);
      const cc = candleColors();
      if (show.volume && volH > 0) {
        // Scaled to the largest bar in view, so the shape of activity reads the
        // same whether the window is a week or five years.
        const vTop = padT + plotH + volGap, vBase = vTop + volH;
        let maxV = 0;
        bars.forEach(p => { const v = Number(p.volume) || 0; if (v > maxV) maxV = v; });
        if (maxV > 0) {
          ctx.save();
          bars.forEach((p, j) => {
            const v = Number(p.volume) || 0;
            if (!v) return;
            const rise = p.close >= p.open;
            const bh = Math.max(1, (v / maxV) * (volH - 2));
            ctx.globalAlpha = 0.42;
            ctx.fillStyle = rise ? cc.upBody : cc.downBody;
            ctx.fillRect(X(j) - cw / 2, vBase - bh, Math.max(1, cw), bh);
          });
          ctx.restore();
          ctx.strokeStyle = col('--border'); ctx.lineWidth = 1;
          ctx.beginPath(); ctx.moveTo(padL, Math.round(vBase) + .5);
          ctx.lineTo(padL + plotW, Math.round(vBase) + .5); ctx.stroke();
          ctx.fillStyle = col('--muted');
          ctx.font = '10px ui-monospace, SFMono-Regular, monospace';
          ctx.textAlign = 'left'; ctx.textBaseline = 'top';
          ctx.fillText('Volume', padL + 3, vTop + 2);
        }
      }
      bars.forEach((p, j) => {
        const x = X(j), up = p.close >= p.open;
        ctx.lineWidth = Math.min(2, Math.max(1, cw * 0.16));
        ctx.strokeStyle = up ? cc.upWick : cc.downWick;
        ctx.beginPath(); ctx.moveTo(Math.round(x) + .5, Y(p.high)); ctx.lineTo(Math.round(x) + .5, Y(p.low)); ctx.stroke();
        const yO = Y(p.open), yC = Y(p.close);
        const top = Math.min(yO, yC), hgt = Math.max(1.5, Math.abs(yC - yO));
        ctx.fillStyle = up ? cc.upBody : cc.downBody;
        ctx.fillRect(x - cw / 2, top, cw, hgt);
        if (cw >= 5 && hgt >= 4) {
          ctx.strokeStyle = up ? cc.upBorder : cc.downBorder; ctx.lineWidth = 1;
          ctx.strokeRect(Math.round(x - cw / 2) + .5, Math.round(top) + .5, Math.round(cw) - 1, Math.round(hgt) - 1);
        }
        if (liveBar != null && start + j === liveBar && cw >= 3) {
          ctx.strokeStyle = col('--accent'); ctx.lineWidth = 1;
          ctx.strokeRect(Math.round(x - cw / 2) - 1.5, Math.round(top) - 1.5, Math.round(cw) + 3, Math.round(hgt) + 3);
        }
      });
    } else {
      // Area fill under the line, fading out — the single biggest visual
      // difference between a plotted line and a chart people expect today.
      const cl = bars.map(p => p.close);
      const grad = ctx.createLinearGradient(0, padT, 0, axY);
      grad.addColorStop(0, 'rgba(76,158,255,.26)');
      grad.addColorStop(1, 'rgba(76,158,255,0)');
      ctx.beginPath();
      cl.forEach((v, i) => { const x = X(i), y = Y(v); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
      ctx.lineTo(X(cl.length - 1), axY); ctx.lineTo(X(0), axY); ctx.closePath();
      ctx.fillStyle = grad; ctx.fill();
      line(cl, 0, col('--accent'));
    }

    // Stop / target lines, drawn across the plot with a label in the gutter.
    if (show.slow) line(visSlow, 0, col('--sma50'));
    if (show.fast) line(visFast, 0, col('--sma20'));
    if (fc.length) line([bars[bars.length - 1].close].concat(fc), bars.length - 1, col('--forecast'), true);

    if (show.levels && d.levels) {
      const L = d.levels;
      const usedY = [];
      const mark = (price, color, label, dashed) => {
        if (!Number.isFinite(price) || price < lo || price > hi) return;
        const y = Y(price);
        ctx.save();
        ctx.strokeStyle = color; ctx.globalAlpha = .75; ctx.lineWidth = 1;
        ctx.setLineDash(dashed ? [5, 5] : []);
        ctx.beginPath(); ctx.moveTo(padL, Math.round(y) + .5); ctx.lineTo(axX, Math.round(y) + .5); ctx.stroke();
        ctx.restore();
        // Tag sits on the axis; nudge it clear of tags already placed.
        let ty = y;
        for (let g = 0; g < 14 && usedY.some(u => Math.abs(u - ty) < 17); g++) ty -= 17;
        if (ty < padT + 8) return;
        usedY.push(ty);
        priceTag(label, ty, color, '#121211');
      };
      mark(L.stop, col('--bad'), pxFmt(L.stop), false);
      targetsFor(L).forEach(t => mark(t.price, col('--good'), pxFmt(t.price), true));
      if (L.structureTarget && currentView !== 'home') mark(L.structureTarget.price, col('--sma20'), pxFmt(L.structureTarget.price), true);
    }

    // The latest price in the data, not the last one that happens to be in
    // view. `bars` is the visible slice, so reading its final close made the
    // marker -- and the position's result below -- change every time the
    // chart was dragged sideways, as though panning back through history
    // moved the market.
    const lastClose = prices[len - 1].close;
    if (lastClose >= lo && lastClose <= hi) {
      const ly = Y(lastClose);
      ctx.save();
      ctx.strokeStyle = col('--muted'); ctx.globalAlpha = .5; ctx.setLineDash([2, 4]);
      ctx.beginPath(); ctx.moveTo(padL, Math.round(ly) + .5); ctx.lineTo(axX, Math.round(ly) + .5); ctx.stroke();
      ctx.restore();
    }

    // Crosshair + OHLC readout for the bar under the cursor.
    // The levels the user set on this symbol from the watchlist. Drawn on
    // whichever view the panel is mounted in, and draggable by the handle on
    // the right. wlLevelBands is read by the pointer handlers.
    wlLevelBands = [];
    const wlR = lastData ? wlRow(lastData.symbol) : null;
    if (wlR) {
      [['entry', wlR.entry, col('--muted'), 'entry'],
       ['stop', wlR.stop, col('--bad'), 'stop'],
       ['target', wlR.target, col('--good'), 'target']].forEach(([key, v, c, label]) => {
        if (!Number.isFinite(v) || v < lo || v > hi) return;
        const y = Y(v);
        ctx.save();
        ctx.setLineDash([6, 4]); ctx.strokeStyle = c; ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.moveTo(padL, Math.round(y) + .5); ctx.lineTo(axX, Math.round(y) + .5); ctx.stroke();
        ctx.restore();
        ctx.font = '10px ui-monospace, SFMono-Regular, monospace';
        const t = label + ' ' + v.toFixed(2);
        const tw = ctx.measureText(t).width;
        ctx.fillStyle = c; ctx.globalAlpha = .16;
        roundRect(padL + 4, y - 8, tw + 10, 16, 4); ctx.fill();
        ctx.globalAlpha = 1; ctx.fillStyle = c;
        ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
        ctx.fillText(t, padL + 9, y);
        // a grab handle on the price gutter
        ctx.fillStyle = c; ctx.globalAlpha = .9;
        roundRect(axX + 2, y - 6, 10, 12, 3); ctx.fill();
        ctx.globalAlpha = 1;
        wlLevelBands.push({ key, y, price: v });
      });
    }

    // The open practice position, drawn the way a broker draws it: a line at
    // what you paid, and what it is worth right now against that line.
    const pos = (paperState && paperState.account && lastData)
      ? paperState.account.positions.find(p => p.symbol === lastData.symbol) : null;
    if (pos && Number.isFinite(pos.avgPrice) && pos.avgPrice >= lo && pos.avgPrice <= hi) {
      const short = pos.qty < 0;
      // Priced at the market, which panning does not move.
      const mark = Number.isFinite(lastClose) ? lastClose : pos.mark;
      const live = Number.isFinite(mark)
        ? (short ? (pos.avgPrice - mark) : (mark - pos.avgPrice)) * Math.abs(pos.qty)
        : pos.pnl;
      const good = live >= 0;
      const y = Y(pos.avgPrice);
      // Thin, dashed and faint. A solid rule at full strength cut the candles
      // in half and the price action could not be read through it.
      ctx.save();
      ctx.strokeStyle = col('--accent'); ctx.globalAlpha = .55;
      ctx.lineWidth = 1; ctx.setLineDash([4, 5]);
      ctx.beginPath(); ctx.moveTo(padL, Math.round(y) + .5); ctx.lineTo(axX, Math.round(y) + .5); ctx.stroke();
      ctx.restore();
      // The side and size sit above the line in plain text, with no filled
      // box behind them, so they label the line instead of hiding a candle.
      ctx.font = '600 ' + NUMF;
      ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
      ctx.fillStyle = col('--accent'); ctx.globalAlpha = .9;
      ctx.fillText((short ? 'SHORT ' : 'LONG ') + Math.abs(pos.qty) + ' @ ' + pxFmt(pos.avgPrice),
                   padL + 3, y - 5);
      ctx.globalAlpha = 1;
      // The running result goes in the price gutter, where the other tags
      // live, rather than over the newest candles.
      const money = (good ? '+' : '\u2212') + '$' + Math.abs(live)
        .toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      priceTag(money, y, good ? col('--good') : col('--bad'), '#121211');
    }

    if (hover && hover.x > padL && hover.x < axX && hover.y > padT && hover.y < axY) {
      const j = Math.max(0, Math.min(bars.length - 1, Math.round((hover.x - padL) / barsW * (total - 1))));
      const b = bars[j], hx = X(j);
      ctx.save();
      ctx.strokeStyle = col('--border-strong'); ctx.setLineDash([3, 3]); ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(Math.round(hx) + .5, padT); ctx.lineTo(Math.round(hx) + .5, axY); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(padL, Math.round(hover.y) + .5); ctx.lineTo(axX, Math.round(hover.y) + .5); ctx.stroke();
      ctx.restore();
      const atCursor = lo + (1 - (hover.y - padT) / plotH) * (hi - lo);
      priceTag(pxFmt(atCursor), hover.y, col('--border-strong'), col('--text'));
      // date tag on the time axis
      ctx.font = AXF;
      const dl = b.date, dw = ctx.measureText(dl).width + 12;
      const dx = Math.max(padL, Math.min(axX - dw, hx - dw / 2));
      ctx.fillStyle = col('--border-strong'); roundRect(dx, timeY + 5, dw, 17, 4); ctx.fill();
      ctx.fillStyle = col('--text'); ctx.fillText(dl, dx + 6, timeY + 17);
      // floating OHLC panel
      const up = b.close >= b.open;
      const rows = [['O', b.open], ['H', b.high], ['L', b.low], ['C', b.close]];
      ctx.font = NUMF;
      ctx.font = NUMF;
      const widestVal = Math.max(...rows.map(r => ctx.measureText(pxFmt(+r[1])).width));
      const bw = Math.max(112, Math.round(widestVal + 46)), bh = 26 + rows.length * 15;
      const bx = hx < padL + plotW / 2 ? Math.min(axX - bw - 8, hx + 14) : Math.max(padL + 8, hx - bw - 14);
      const by = padT + 8;
      ctx.globalAlpha = .96; ctx.fillStyle = col('--card-hi'); roundRect(bx, by, bw, bh, 8); ctx.fill(); ctx.globalAlpha = 1;
      ctx.fillStyle = col('--muted'); ctx.font = AXF; ctx.fillText(b.date, bx + 10, by + 15);
      ctx.font = NUMF;
      rows.forEach((r, i) => {
        const ry = by + 32 + i * 15;
        ctx.fillStyle = col('--muted'); ctx.fillText(r[0], bx + 10, ry);
        const t = pxFmt(+r[1]);
        ctx.fillStyle = i === 3 ? (up ? col('--good') : col('--bad')) : col('--text');
        ctx.fillText(t, bx + bw - 10 - ctx.measureText(t).width, ry);
      });
    }

    // Axis numbers last, and only where no tag has taken the space — a pill
    // half-covering a number was the messiest thing on the old axis.
    ctx.font = NUMF; ctx.fillStyle = col('--muted');
    gridLabels.forEach(g => {
      if (axisTagY.some(t => Math.abs(t - g.y) < 11)) return;
      ctx.fillText(g.text, axX + 9, g.y + 4);
    });
  }

  // ---- Interactive zoom / pan ----
  // Three zones, as in TradingView: the plot pans, the right gutter scales
  // price, the bottom gutter scales time.
  (function setupChartInteraction() {
    const canvas = $('chart');
    const PAD_L = 8;
    const zoneOf = (e) => {
      const r = canvas.getBoundingClientRect();
      if (e.clientX - r.left >= r.width - AXIS_W) return 'price';
      if (e.clientY - r.top >= r.height - AXIS_H) return 'time';
      return 'plot';
    };
    const plotWidth = (r) => {
      const inner = Math.max(1, r.width - AXIS_W - PAD_L);
      return Math.max(1, inner - Math.max(16, Math.min(96, inner * 0.07)));
    };
    // Leaving auto-fit: seed the manual window from whatever is on screen now,
    // so the first pixel of a drag doesn't make the chart jump.
    const ensureManual = () => {
      if (!yManual && lastY) yManual = { lo: lastY.lo, hi: lastY.hi };
      return !!yManual;
    };
    // Shared with the touch handlers below so both input paths behave alike.
    const panBy = (dxPx, dyPx, r) => {
      const len = lastData.prices.length, span = view.end - view.start;
      view = clampView(view.start - (dxPx / plotWidth(r)) * span, view.end - (dxPx / plotWidth(r)) * span, len);
      if (dyPx && lastY && lastY.plotH > 0 && ensureManual()) {
        const shift = dyPx * (yManual.hi - yManual.lo) / lastY.plotH;
        yManual = { lo: yManual.lo + shift, hi: yManual.hi + shift };
      }
    };
    const scaleTime = (factor, pinEnd) => {
      const len = lastData.prices.length;
      const newSpan = Math.max(10, Math.min(len, (view.end - view.start) * factor));
      view = pinEnd ? clampView(view.end - newSpan, view.end, len)
                    : clampView(view.start, view.start + newSpan, len);
    };
    const scaleY = (factor) => {
      if (!ensureManual()) return;
      const mid = (yManual.lo + yManual.hi) / 2;
      const half = Math.max(1e-6, ((yManual.hi - yManual.lo) / 2) * factor);
      yManual = { lo: mid - half, hi: mid + half };
    };
    const clampView = (start, end, len) => {
      const span = end - start;
      if (start < 0) { start = 0; end = Math.min(len, span); }
      if (end > len) { end = len; start = Math.max(0, len - span); }
      return { start, end };
    };

    // Wheel deltas vary wildly by device (a line-mode mouse reports 3, a
    // trackpad reports hundreds), so normalise to pixels, clamp momentum
    // spikes, and scale exponentially — ~6% per notch instead of the old 15%.
    canvas.addEventListener('wheel', (e) => {
      if (!lastData || !view) return;
      // On the front page the wheel belongs to the page; a pinch, or the
      // wheel with Ctrl or Cmd held, still zooms.
      if (currentView === 'home' && !e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const raw = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * 400 : e.deltaY;
      const step = Math.max(-60, Math.min(60, raw));
      if (zoneOf(e) === 'price') { scaleY(Math.pow(1.0009, step)); drawChart(); return; }
      const len = lastData.prices.length, r = canvas.getBoundingClientRect();
      const frac = Math.min(1, Math.max(0, (e.clientX - r.left - PAD_L) / plotWidth(r)));
      const span = view.end - view.start;
      const newSpan = Math.max(10, Math.min(len, span * Math.pow(1.0006, step)));
      const anchor = view.start + frac * span;
      view = clampView(anchor - frac * newSpan, anchor - frac * newSpan + newSpan, len);
      drawChart();
    }, { passive: false });

    let drag = null;
    // Grabbing a level takes priority over panning: the handles sit in the
    // price gutter, which is also the zoom zone.
    function levelAt(e) {
      if (!wlLevelBands.length) return null;
      const r = canvas.getBoundingClientRect();
      const y = e.clientY - r.top;
      let best = null;
      wlLevelBands.forEach(b => {
        const d = Math.abs(b.y - y);
        if (d <= 7 && (!best || d < best.d)) best = { key: b.key, d };
      });
      return best;
    }
    canvas.addEventListener('mousedown', (e) => {
      if (!lastData || !view) return;
      e.preventDefault();
      const lv = levelAt(e);
      if (lv && lastY) { drag = { level: lv.key }; return; }
      drag = { zone: zoneOf(e), x: e.clientX, y: e.clientY, span: view.end - view.start,
               man: yManual ? { lo: yManual.lo, hi: yManual.hi } : null };
    });
    window.addEventListener('mousemove', (e) => {
      if (!drag || !lastData || !view) return;
      if (drag.level) {
        // Convert the pointer back into a price using the same mapping the
        // renderer used for this frame.
        const r0 = canvas.getBoundingClientRect();
        const y = e.clientY - r0.top;
        const f = (y - lastY.top) / lastY.plotH;
        const price = lastY.hi - f * (lastY.hi - lastY.lo);
        if (Number.isFinite(price) && price > 0) {
          const row = wlRow(lastData.symbol);
          if (row) {
            row[drag.level] = price;
            // The P&L readout belongs to the panel's symbol, not the chart's.
            if (lastData.symbol === wlSym) wlRenderPl();
            drawChart();
          }
        }
        return;
      }
      const len = lastData.prices.length, r = canvas.getBoundingClientRect();
      if (drag.zone === 'price') {                    // drag down = zoom out
        if (!drag.man) { ensureManual(); drag.man = yManual ? { lo: yManual.lo, hi: yManual.hi } : null; }
        if (drag.man) {
          const f = Math.pow(1.005, e.clientY - drag.y);
          const mid = (drag.man.lo + drag.man.hi) / 2;
          const half = Math.max(1e-6, ((drag.man.hi - drag.man.lo) / 2) * f);
          yManual = { lo: mid - half, hi: mid + half };
        }
        drawChart(); return;
      }
      if (drag.zone === 'time') {                     // drag left = more history
        const newSpan = Math.max(10, Math.min(len, drag.span * Math.pow(1.005, drag.x - e.clientX)));
        view = clampView(view.end - newSpan, view.end, len);
        drawChart(); return;
      }
      // Pan both axes; dragging down raises the price window, moving bars down.
      panBy(e.clientX - drag.x, e.clientY - drag.y, r);
      drag.x = e.clientX; drag.y = e.clientY;
      drawChart();
    });
    window.addEventListener('mouseup', () => {
      if (drag && drag.level) {
        const sym = lastData && lastData.symbol;
        const row = wlRow(sym);
        // Round to cents: a dragged level should read like a price.
        if (row && Number.isFinite(row[drag.level])) {
          const v = Math.round(row[drag.level] * 100) / 100;
          row[drag.level] = v;
          // The boxes show the panel's symbol, so only write to them when the
          // line that was dragged is that symbol's.
          if (sym === wlSym) {
            const box = $('wl' + drag.level.charAt(0).toUpperCase() + drag.level.slice(1));
            if (box) box.value = v;
          }
          saveWatchLevels({ [drag.level]: v }, sym);
        }
        drag = null;
        return;
      } drag = null; });
    let raf = 0;
    canvas.addEventListener('mousemove', (e) => {
      const z = zoneOf(e);
      // A level line can be dragged from anywhere along it, which is invisible
      // unless the cursor says so — and without the cue it just reads as the
      // chart refusing to pan.
      if (!drag) canvas.style.cursor = levelAt(e) ? 'grab'
        : z === 'price' ? 'ns-resize' : z === 'time' ? 'ew-resize' : 'crosshair';
      const r = canvas.getBoundingClientRect();
      hover = drag ? null : { x: e.clientX - r.left, y: e.clientY - r.top };
      if (!raf) raf = requestAnimationFrame(() => { raf = 0; drawChart(); });
    });
    canvas.addEventListener('mouseleave', () => { hover = null; drawChart(); });
    canvas.addEventListener('dblclick', (e) => {
      if (zoneOf(e) === 'price') yManual = null; else resetView();   // back to auto-fit
      drawChart();
    });

    // ---- Touch ----
    // One finger pans (or scales, if it starts on a gutter); two fingers pinch
    // — horizontal spread zooms time, vertical spread zooms price, so the same
    // gesture does whichever the user actually meant. Double-tap re-fits.
    const spread = (t) => ({
      x: Math.abs(t[0].clientX - t[1].clientX),
      y: Math.abs(t[0].clientY - t[1].clientY),
    });
    let touch = null, lastTap = 0;
    canvas.addEventListener('touchstart', (e) => {
      if (!lastData || !view) return;
      // One finger on the front page scrolls the page; two still pinch.
      if (currentView === 'home' && e.touches.length === 1) { touch = null; return; }
      if (e.touches.length === 1) {
        const t = e.touches[0], now = Date.now();
        if (now - lastTap < 300) {                       // double-tap
          if (zoneOf(t) === 'price') yManual = null; else resetView();
          drawChart(); lastTap = 0; touch = null; e.preventDefault(); return;
        }
        lastTap = now;
        const zone = zoneOf(t);
        touch = { mode: 'one', zone, x: t.clientX, y: t.clientY, x0: t.clientX, y0: t.clientY,
                  // On the plot, wait for the first move: sideways pans the
                  // chart, up or down scrolls the page (the chart fills most
                  // of a phone screen, so taking every drag trapped the page).
                  axis: zone === 'plot' ? null : 'chart',
                  span: view.end - view.start, man: yManual ? { lo: yManual.lo, hi: yManual.hi } : null };
        if (touch.axis) e.preventDefault();
        return;
      } else if (e.touches.length === 2) {
        touch = { mode: 'pinch', s0: spread(e.touches) };
        lastTap = 0;
      }
      e.preventDefault();
    }, { passive: false });

    canvas.addEventListener('touchmove', (e) => {
      if (!touch || !lastData || !view) return;
      if (touch.mode === 'one' && !touch.axis && e.touches.length === 1) {
        const t0 = e.touches[0], dx = Math.abs(t0.clientX - touch.x0), dy = Math.abs(t0.clientY - touch.y0);
        if (dx < 6 && dy < 6) return;                 // not decided yet
        if (dy > dx || !e.cancelable) { touch = null; return; }   // the page scrolls
        touch.axis = 'chart';
      }
      if (e.cancelable) e.preventDefault();
      const r = canvas.getBoundingClientRect();
      if (touch.mode === 'pinch' && e.touches.length === 2) {
        const s = spread(e.touches);
        if (touch.s0.x > 12 && s.x > 12) scaleTime(touch.s0.x / s.x, false);
        if (touch.s0.y > 12 && s.y > 12) scaleY(touch.s0.y / s.y);
        touch.s0 = s;
        drawChart(); return;
      }
      if (touch.mode !== 'one' || !e.touches.length) return;
      const t = e.touches[0];
      if (touch.zone === 'price') {
        if (!touch.man) { ensureManual(); touch.man = yManual ? { lo: yManual.lo, hi: yManual.hi } : null; }
        if (touch.man) {
          const f = Math.pow(1.005, t.clientY - touch.y);
          const mid = (touch.man.lo + touch.man.hi) / 2;
          const half = Math.max(1e-6, ((touch.man.hi - touch.man.lo) / 2) * f);
          yManual = { lo: mid - half, hi: mid + half };
        }
      } else if (touch.zone === 'time') {
        const len = lastData.prices.length;
        const newSpan = Math.max(10, Math.min(len, touch.span * Math.pow(1.005, touch.x - t.clientX)));
        view = clampView(view.end - newSpan, view.end, len);
      } else {
        panBy(t.clientX - touch.x, t.clientY - touch.y, r);
        touch.x = t.clientX; touch.y = t.clientY;
      }
      drawChart();
    }, { passive: false });

    const endTouch = () => { touch = null; };
    canvas.addEventListener('touchend', endTouch);
    canvas.addEventListener('touchcancel', endTouch);
  })();

  // Fundamentals + news (Financial Modeling Prep) — only refetched per ticker.
  let lastFundSymbol = null;
  // Runs fn once the element comes within about a screen of view, so the
  // fundamentals and news (two API calls) load only for readers who scroll
  // that far. A newer reading cancels the wait of the one before.
  let nearObs = null;
  function whenNear(el, fn) {
    if (nearObs) { nearObs.disconnect(); nearObs = null; }
    if (!el || !('IntersectionObserver' in window)) return fn();
    nearObs = new IntersectionObserver((entries, obs) => {
      if (entries.some(e => e.isIntersecting)) { obs.disconnect(); if (nearObs === obs) nearObs = null; fn(); }
    }, { rootMargin: '0px 0px 900px 0px' });
    nearObs.observe(el);
  }
  async function loadFundamentals(symbol) {
    symbol = (symbol || '').toUpperCase();
    if (symbol === lastFundSymbol) return;
    lastFundSymbol = symbol;
    $('fundCard').classList.add('hidden'); $('newsCard').classList.add('hidden');
    try {
      const d = await (await fetch('/api/fundamentals?symbol=' + encodeURIComponent(symbol))).json();
      if (symbol !== lastFundSymbol) return;      // a newer ticker superseded this
      if (!d.available) return;                   // no FMP key → stay hidden
      if (d.metrics && d.metrics.length) {
        $('fundGrid').innerHTML = d.metrics.map(m => `<div class="tech-item"><div class="tech-top"><span class="tech-name">${esc(m.label)}</span><span class="tech-val">${esc(m.value)}</span></div></div>`).join('');
        $('fundProfile').textContent = d.profile ? [d.profile.sector, d.profile.industry].filter(Boolean).join(' · ') : '';
        $('fundCard').classList.remove('hidden');
      }
      // Third-party URLs: esc() can't stop a javascript: scheme, so allow only http(s)
      const safeNews = (d.news || []).filter(n => /^https?:\/\//i.test(String(n.url || '')));
      if (safeNews.length) {
        $('newsList').innerHTML = safeNews.map(n => `<a class="news-item" href="${esc(n.url)}" target="_blank" rel="noopener noreferrer"><div class="news-title">${esc(n.title)}</div><div class="news-meta">${esc(n.site || '')}${n.date ? ' · ' + esc(String(n.date).slice(0, 10)) : ''}</div></a>`).join('');
        $('newsCard').classList.remove('hidden');
      }
    } catch (e) { /* leave hidden on error */ }
  }

  // Live updating: poll the latest quote every 20s and update the last candle + header.
  let liveTimer = null;
  // 8s: fast enough that the forming candle visibly moves, slow enough to stay
  // inside the upstream rate limit once the server-side quote cache absorbs
  // repeats. A new ticker resets the forming-bar marker.
  // Three seconds, matching how long the server holds a single symbol's
  // quote. Asking faster than that only re-reads the same number.
  function startLive() {
    ensureStream();
    if (!liveTimer) liveTimer = setInterval(liveTick, 3000);
  }
  // The chart panel is one element that moves between analyze, practice and
  // the watchlist, so the forming candle should keep forming in all three
  // rather than only on the page it started on.
  const chartOnScreen = () => {
    const panel = $('chartPanel');
    if (!panel) return false;
    const host = panel.closest('.view');
    return !!host && !host.classList.contains('hidden');
  };
  // One price in, the forming candle updated. Shared by the three-second
  // poll and the live trade stream so a tick does the same thing whichever
  // way it arrived.
  function applyTick(price) {
    if (!lastData) return false;
    const prices = lastData.prices; if (!prices.length) return false;
    const last = prices[prices.length - 1];
    // A tick more than 25% from the last close is mismatched data, not a move.
    if (!Number.isFinite(price) || price <= 0) return false;
    if (last.close > 0 && Math.abs(price - last.close) / last.close > 0.25) return false;

    // If the clock has moved past the end of the last bar, the tick opens a new
    // one rather than stretching the old one forever.
    const step = INTERVAL_MS[interval] || 864e5;
    const lastT = barTime(last.date);
    const rolled = Number.isFinite(lastT) && Date.now() >= lastT + step;
    if (rolled) {
      const startedAt = lastT + Math.floor((Date.now() - lastT) / step) * step;
      const atEnd = view && view.end >= prices.length;          // following the right edge?
      prices.push({ date: fmtBarDate(startedAt, interval), open: last.close,
                    high: Math.max(last.close, price), low: Math.min(last.close, price),
                    close: price, volume: 0 });
      if (atEnd) { view = { start: view.start + 1, end: prices.length }; }
      liveBar = prices.length - 1;
    } else {
      last.close = price;
      if (price > last.high) last.high = price;
      if (price < last.low) last.low = price;
      if (liveBar == null) liveBar = prices.length - 1;
    }
    lastData.latest = price;
    setLive('price', price.toFixed(2) + ' ' + lastData.currency, price);
    if ($('homeLast') && lastData.symbol === HOME_SYMBOL) setLive('homeLast', price.toFixed(2), price);
    if ($('cLast') && chartSym === lastData.symbol) $('cLast').textContent = pMoney(price);
    if ($('wlLast') && wlSym === lastData.symbol) $('wlLast').textContent = pMoney(price);
    drawChart();
    return true;
  }

  let pollSkips = 0;
  async function liveTick() {
    if (!lastData || document.hidden || !chartOnScreen()) return;
    // Trades are arriving, so the price is already live. Poll once in seven
    // -- about every twenty seconds -- purely to refresh the change figures,
    // which a trade tick cannot supply. Asking every three seconds as well
    // spends the upstream budget twice over for the same number, and when
    // that budget runs out the chart stops loading entirely.
    if (streaming() && (++pollSkips % 7) !== 0) return;
    const sym = lastData.symbol;
    let q; try { q = (await getQuotes([sym]))[0]; } catch { return; }
    if (!q || !lastData || lastData.symbol !== sym) return;
    if (q.source && lastData.source && q.source !== lastData.source) return;   // demo vs live
    if (!applyTick(Number(q.price))) return;
    // The change figures only come from a quote: a trade tick carries a price
    // and nothing to measure it against, so the poll keeps these honest.
    const up = q.changePct >= 0;
    $('chg').textContent = (up ? '▲ ' : '▼ ') + Math.abs(q.change).toFixed(2) + ' (' + q.changePct.toFixed(2) + '%)';
    $('chg').className = 'chg ' + (up ? 'up' : 'down');
  }

  // ---- Live trade stream ----
  // Every trade as it prints, rather than a snapshot every few seconds. The
  // server holds one socket upstream and fans it out over SSE, so the key
  // stays on the server and the browser only listens. If the stream is not
  // available -- no key, an old runtime, a proxy that will not hold the
  // connection -- nothing breaks: the poll underneath carries on.
  let tickStream = null, tickStreamSym = null, lastTickAt = 0;
  // True while trades are actually arriving. The poll exists to carry the
  // change figures and to stand in when there is no stream; while the stream
  // is feeding, polling three times a minute is plenty and the rest of the
  // upstream budget is better spent elsewhere.
  const streaming = () => Date.now() - lastTickAt < 20000;
  function closeStream() {
    if (tickStream) { try { tickStream.close(); } catch (e) {} }
    tickStream = null; tickStreamSym = null; lastTickAt = 0;
  }
  function ensureStream() {
    if (typeof EventSource === 'undefined') return;
    const sym = lastData && lastData.symbol;
    if (!sym || lastData.source === 'demo') { closeStream(); return; }
    // The stream needs an account; asking without one only logs a refusal.
    if (!currentUser) { closeStream(); return; }
    if (tickStreamSym === sym && tickStream) return;        // already on it
    closeStream();
    tickStreamSym = sym;
    let es;
    try { es = new EventSource('/api/stream?symbol=' + encodeURIComponent(sym)); }
    catch (e) { tickStreamSym = null; return; }
    tickStream = es;
    es.onmessage = (ev) => {
      if (!lastData || lastData.symbol !== sym) return;
      let t; try { t = JSON.parse(ev.data); } catch (e) { return; }
      if (!t || String(t.symbol).toUpperCase() !== sym) return;
      lastTickAt = Date.now();
      if (document.hidden || !chartOnScreen()) return;      // hold the socket, skip the paint
      applyTick(Number(t.price));
    };
    es.onerror = () => {
      // EventSource reconnects on its own after a dropped connection. Closed
      // means the server refused -- no live feed to give -- so stop asking
      // and leave it to the poll.
      if (es.readyState === EventSource.CLOSED) closeStream();
    };
  }

  // Shown over the chart panel wherever it is mounted, so a failure is
  // legible on the page the reader is actually on.
  function chartFailed(msg) {
    const panel = $('chartPanel');
    if (!panel) return;
    let el = $('chartErr');
    if (!el) {
      el = document.createElement('div');
      el.id = 'chartErr'; el.className = 'chart-err';
      panel.insertBefore(el, panel.firstChild);
    }
    el.textContent = msg || 'Could not load this chart.';
    el.hidden = false;
  }
  function chartOk() { const el = $('chartErr'); if (el) el.hidden = true; }

  function tiles(d) {
    const r = d.indicators.rsi;
    const rsiCls = r == null ? '' : r >= 70 ? 'hot' : r <= 30 ? 'down' : '';
    const month = (d.bands || []).find(b => b.days === 21);
    const fmt = (v) => v == null ? '—' : v.toFixed(2);
    const fastLbl = d.maFast ? d.maFast.label : 'SMA 20';
    const slowLbl = d.maSlow ? d.maSlow.label : 'SMA 50';
    $('tiles').innerHTML = `
      <div class="tile"><div class="tile-val ${rsiCls}">${r == null ? '—' : r}</div><div class="tile-lbl">RSI (${d.indicators.rsiPeriod})</div></div>
      <div class="tile"><div class="tile-val">${fmt(d.indicators.maFast)}</div><div class="tile-lbl">${fastLbl}</div></div>
      <div class="tile"><div class="tile-val">${fmt(d.indicators.maSlow)}</div><div class="tile-lbl">${slowLbl}</div></div>
      <div class="tile"><div class="tile-val">${month ? `${month.low.toFixed(2)}–${month.high.toFixed(2)}` : '—'}</div><div class="tile-lbl">1-month range (8 in 10)</div></div>`;
  }

  let runSeq = 0;           // guards against a slow request landing after a newer one
  // Numbers that arrive count up, briefly, so a fresh reading is seen to
  // arrive rather than found. Skipped when the visitor asked for less motion.
  // Loading states are the shape of what is coming, not a word.
  const skelCards = (n) => Array.from({ length: n }, () => '<div class="skel skel-card"></div>').join('');
  const skelRows = (n) => `<div class="skel-rows" aria-hidden="true">${Array.from({ length: n }, () => '<div class="skel-row"><span class="skel"></span><span class="skel"></span><span class="skel"></span><span class="skel"></span></div>').join('')}</div>`;
  const skelLines = (n) => Array.from({ length: n }, (_, i) => `<div class="skel skel-line${i % 2 ? ' short' : ''}"></div>`).join('');
  const lessMotion = () => !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  function countUp(id, target, fmt, ms) {
    const el = $(id); if (!el) return;
    if (target == null || !Number.isFinite(target)) { el.textContent = '—'; return; }
    if (lessMotion()) { el.textContent = fmt(target); return; }
    const t0 = performance.now(); ms = ms || 700;
    const step = (t) => {
      const p = Math.min(1, (t - t0) / ms), e = 1 - Math.pow(1 - p, 3);
      el.textContent = fmt(target * e);
      if (p < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }
  // The chart draws in from the left when a new series lands.
  function revealChart() {
    const cv = $('chart'); if (!cv) return;
    cv.classList.remove('reveal'); void cv.offsetWidth; cv.classList.add('reveal');
  }

  // opts.quiet: a chart the page loaded on its own (the front page), so it is
  // not counted as something the visitor asked for and the URL is left alone.
  async function run(symbol, opts) {
    const quiet = !!(opts && opts.quiet);
    symbol = (symbol || $('symbol').value || '').trim().toUpperCase();
    if (!symbol) return;
    // The server-rendered intro describes the stock the page was opened on;
    // it goes once another one is analyzed.
    const ssr = document.getElementById('ssrStock');
    if (ssr && ssr.dataset.sym !== symbol) { ssr.remove(); const h = $('analyzeH'); if (h) h.textContent = 'Chart analysis'; }
    $('error').classList.add('hidden');
    $('goBtn').disabled = true; $('goBtn').textContent = 'Analyzing…';
    analyzeBusy = true; syncAnalyzeEmpty();
    $('chartPanel').classList.add('loading');
    const seq = ++runSeq;
    try {
      const r = await fetch(`/api/stock?symbol=${encodeURIComponent(symbol)}&strategy=${encodeURIComponent(strategy)}&direction=${encodeURIComponent(direction)}&interval=${encodeURIComponent(interval)}`);
      const d = await r.json();
      if (seq !== runSeq) return;                    // superseded by a newer ticker
      $('result').classList.remove('pre');
      if (!r.ok) throw new Error(d.error || 'Could not load');
      lastData = d; liveBar = null;
      chartOk();
      // The activation moment: a chart the visitor asked for actually drew.
      // After the ok-check and the sequence guard, so a failed lookup or a
      // superseded request is never counted as one.
      if (!quiet) track('analyze', { symbol: d.symbol, strategy, interval, locked: !!d.locked });
      if (!quiet && !d.locked) countReading(d.symbol);
      lastVals.price = d.latest; lastVals.homeLast = d.latest;
      // The server just extended the streak; pick the new number up so the
      // badge moves on the visit that earned it, not the next page load.
      if (!d.locked) refreshStreak();
      $('modeTag').textContent = d.source !== 'live' ? 'Demo data' : d.staleAt ? 'Delayed prices' : 'Live prices';
      // Saved prices served while the data provider is out (Dec 3 2026).
      { const sn = $('staleNote'); if (sn) { sn.classList.toggle('hidden', !d.staleAt);
        if (d.staleAt) sn.textContent = `Prices as of ${new Date(d.staleAt).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}. Live prices are paused for now.`; } }
      $('modeTag').classList.toggle('demo', d.source !== 'live' || !!d.staleAt);
      $('symName').textContent = d.symbol + (d.name && d.name !== d.symbol ? ' · ' + d.name : '');
      updateWatchBtn(d.symbol);
      $('price').textContent = d.latest.toFixed(2) + ' ' + d.currency;
      const up = d.change >= 0;
      $('chg').textContent = (up ? '▲ ' : '▼ ') + Math.abs(d.change).toFixed(2) + ' (' + d.changePct.toFixed(2) + '%)';
      $('chg').className = 'chg ' + (up ? 'up' : 'down');
      try {
        const want = stockPath(d.symbol);
        // Only when analyze is the view on screen. The practice page loads
        // symbols through this same function, and rewriting the URL to
        // /stock/XXXX there would send a refresh to the wrong page.
        if (currentView === 'analyze' && location.pathname !== want) {
          history.replaceState({ view: 'analyze' }, '', want);
        }
      } catch (e) {}
      $('result').classList.toggle('locked', !!d.locked);
      // A free account's second stock of the day: the chart only, with the
      // reading's place held by blank blocks (Dec 3 2026).
      const daily = !!d.locked && d.lockReason === 'daily';
      $('result').classList.toggle('daily-lock', daily);
      if (daily) {
        const used = d.freeRead && d.freeRead.symbol;
        $('proWallH').textContent = used ? `You used today’s free reading on ${used}.` : 'This reading is part of Pro.';
        ['vAction', 'vKicker', 'vMeta', 'cbAct', 'cbSub'].forEach(id => { $(id).textContent = ''; });
      }
      if (d.locked) {
        // No session. The server sent the bars and the last price and nothing
        // else, so this is all there is to draw: candles and volume, with the
        // overlays that would read something off them switched off, and the
        // sign-in card where the reading would have been.
        withheld = true;
        lockOverlays();
        $('note').textContent = d.note || '';
        $('result').classList.remove('hidden');
        resetView(); drawChart(); revealChart(); startLive();
        return;
      }
      const rt = d.rating || {};
      const v = d.verdict || {};
      const call = d.call;
      // The range shows as soon as the data lands (Dec 3 2026).
      showChartCall(d);
      $('reason').textContent = ratingReason(d);
      const GAUGE_C = 2 * Math.PI * 52;
      const arc = $('gaugeArc');
      arc.style.strokeDasharray = GAUGE_C;
      // Sweeps from empty to the reading on every load, tinted the way the
      // reading leans: the same green and red the verdict chip uses, so the
      // colour still means direction and nothing else.
      arc.style.transition = 'none'; arc.style.strokeDashoffset = GAUGE_C; void arc.getBoundingClientRect(); arc.style.transition = '';
      arc.style.strokeDashoffset = GAUGE_C * (1 - (rt.score || 0) / 100);
      arc.style.stroke = rt.tone === 'bullish' ? 'var(--good)' : rt.tone === 'bearish' ? 'var(--bad)' : 'var(--ai)';
      countUp('gScore', rt.score, (v) => String(Math.round(v)));
      $('aiLead').textContent = 'Indicator score';
      $('leanFactors').classList.add('hidden');
      $('aiRec').textContent = rt.label || '—';
      $('aiRec').className = 'ai-rec ' + (rt.tone || 'neutral');
      const conf = agreePct(rt.agreeing, rt.groupCount);
      $('aiConf').textContent = conf != null ? conf + '%' : (rt.confidence != null ? rt.confidence + '%' : '—');
      renderSignal(d.call);
      renderEdge(d.edge, rt, d.tradeSignal);
      $('aiRisk').textContent = rt.risk || '—';
      $('aiRisk').className = 'risk-' + String(rt.risk || 'neutral').split(' ')[0];
      $('ovFast').textContent = d.maFast ? d.maFast.label : 'SMA 20';
      $('ovSlow').textContent = d.maSlow ? d.maSlow.label : 'SMA 50';
      if (d.risk) { $('risk').textContent = d.risk; $('risk').className = 'risk' + (d.direction === 'short' ? ' danger' : ''); }
      else $('risk').className = 'risk hidden';
      $('note').textContent = d.note || '';
      $('result').classList.remove('hidden');
      resetView(); drawChart(); revealChart(); tiles(d); renderTech(d.tech); renderPatterns(d.patterns); renderBands(d.bands, d.earnings); renderHold(d); renderLevels(d);
      { const v = $("verdict"); if (v) { v.classList.remove("cg-settle"); void v.offsetWidth; v.classList.add("cg-settle"); } }
      announce(`Analysis loaded for ${d.symbol || symbol}.`);
      setAnalysisPending();
      loadAnalysis(d);
      // The last symbol's cards must not sit under this one while it waits.
      $('fundCard').classList.add('hidden'); $('newsCard').classList.add('hidden'); lastFundSymbol = '';
      whenNear($('fundSentinel'), () => loadFundamentals(d.symbol));
      startLive();
    } catch (e) {
      if (seq !== runSeq) return;                    // a newer request owns the UI now
      $('error').textContent = e.message; $('error').classList.remove('hidden'); $('result').classList.add('hidden'); $('result').classList.remove('pre');
      // #error lives inside the analyze view. The chart panel also hangs in
      // practice and the watchlist, and on those a failed load wrote the
      // reason into a hidden element: the chart just went blank and said
      // nothing. Put it where the chart actually is.
      chartFailed(e.message);
    } finally { if (seq === runSeq) { $('goBtn').disabled = false; $('goBtn').textContent = 'Analyze'; $('chartPanel').classList.remove('loading'); analyzeBusy = false; syncAnalyzeEmpty(); } }
  }

  // ---- Front page chart and record ----
  // The index fund on daily bars, whatever interval the analyze page was last
  // on: the front page shows the market's day, and daily series are the ones
  // a half-hour cache makes nearly free.
  const HOME_SYMBOL = 'SPY';
  function loadHomeChart() {
    if (interval !== '1day') { interval = '1day'; viewCandles = null; syncIntervalButtons(); }
    // The exits are the point of the example, so they are drawn here.
    show.levels = true;
    const lvBtn = document.querySelector('.ov[data-k="levels"]'); if (lvBtn) lvBtn.classList.add('active');
    if (lastData && lastData.symbol === HOME_SYMBOL && lastData.interval === '1day') {
      fillHomeHead();
      requestAnimationFrame(() => { try { drawChart(); } catch (e) {} });
      return;
    }
    run(HOME_SYMBOL, { quiet: true }).then(fillHomeHead);
  }
  function fillHomeHead() {
    if (!lastData || lastData.symbol !== HOME_SYMBOL) return;
    $('homeName').textContent = (lastData.name && lastData.name !== lastData.symbol ? lastData.name : 'S&P 500') + ' · daily';
    $('homeLast').textContent = lastData.latest.toFixed(2);
    const up = lastData.change >= 0;
    $('homeChg').textContent = (up ? '▲ ' : '▼ ') + Math.abs(lastData.change).toFixed(2) + ' (' + lastData.changePct.toFixed(2) + '%)';
    $('homeChg').className = 'chart-chg ' + (up ? 'up' : 'down');
    // Where SPY will likely be in a week, and the exits, from the same data
    // the chart is drawing. No up/down call (Dec 2 2026).
    const L = lastData.levels, H = lastData.hold, f = (v) => (+v).toFixed(2);
    const r5 = H && H.ranges && H.ranges.find(x => x.days === 5 && x.levels), a5 = accFor(r5);
    const rg = a5 ? leanOf(levelAt(r5, a5), 'long') : null;
    if (lastData.locked || !rg) { $('homeCall').classList.add('hidden'); return; }
    $('homeCallV').textContent = `${f(rg.low)} to ${f(rg.high)}`;
    $('homeCallV').className = 'home-call-v neutral';
    const t = L ? targetsFor(L)[0] : null;
    $('homeCallLv').innerHTML = L
      ? `<span><i class="lv-dot bad"></i>Stop <b>${esc(pxFmt(L.stop))}</b></span>`
        + (t ? `<span><i class="lv-dot good"></i>Target <b>${esc(pxFmt(t.price))}</b></span>` : '')
        + `<span class="muted">${L.direction === 'short' ? 'if you sell short' : 'if you buy'}</span>`
      : '';
    $('homeCallWhy').textContent = `${a5}% chance SPY closes in this range ${H && H.dates ? 'on ' + fmtDayLong(H.dates[4]) : 'a week from now'}. It says how far the price may move, not which way.`;
    // First time the call shows, it plays in; live refreshes after that don't.
    const hc = $('homeCall');
    if (hc.classList.contains('hidden') && !hc.dataset.played) { hc.dataset.played = '1'; hc.classList.add('hc-in'); }
    hc.classList.remove('hidden');
  }
  $('homeFull').addEventListener('click', () => goAnalyze(HOME_SYMBOL));



  // The averages, the projection and the levels are each a reading of the
  // chart, so a visitor's chart draws without them. The buttons are hidden by
  // the stylesheet; this keeps the state honest so a later full load does not
  // start with a layer switched on that nobody asked for.
  function lockOverlays() {
    ['fast', 'slow', 'proj', 'levels'].forEach(k => {
      show[k] = false;
      const b = document.querySelector('.ov[data-k="' + k + '"]');
      if (b) b.classList.remove('active');
    });
  }
  $('chartWallSignup').addEventListener('click', () => openAuth('signup'));
  $('chartWallLogin').addEventListener('click', () => openAuth('login'));

  // The summary takes several seconds (indicators, then a Claude call that is
  // waited out in full), so say so rather than showing a bare spinner-word
  // that looks identical to a dead request.
  function setAnalysisPending() {
    $('aiBody').innerHTML = `<span class="sr-only">Writing the summary. This usually takes a few seconds.</span>${skelLines(2)}`;
    $('aiTag').textContent = '';
    const skelLi = '<li class="skel-li" aria-hidden="true"><span class="skel skel-line"></span></li><li class="skel-li" aria-hidden="true"><span class="skel skel-line short"></span></li><li class="skel-li" aria-hidden="true"><span class="skel skel-line"></span></li>';
    $('bullList').innerHTML = skelLi;
    $('bearList').innerHTML = skelLi;
    $('conclusion').textContent = '';
    $('thesisCard').classList.add('hidden');
  }

  // A plain fetch has no deadline, so a stalled request would leave the panel
  // waiting forever with no error and no way back.
  async function fetchTimeout(url, opts, ms) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), ms);
    try { return await fetch(url, Object.assign({}, opts, { signal: ac.signal })); }
    finally { clearTimeout(timer); }
  }

  function analysisFailed(msg, d) {
    $('aiBody').textContent = msg + ' ';
    const retry = document.createElement('button');
    retry.type = 'button'; retry.className = 'link-btn'; retry.textContent = 'Try again';
    retry.addEventListener('click', () => { setAnalysisPending(); loadAnalysis(d); });
    $('aiBody').appendChild(retry);
    $('aiTag').textContent = '';
    $('bullList').innerHTML = ''; $('bearList').innerHTML = ''; $('conclusion').textContent = '';
    // Nothing to show: hide the card instead of leaving two empty columns.
    $('thesisCard').classList.add('hidden');
  }

  // Identity, not symbol: switching strategy re-runs the same symbol with a
  // different rating, and a report started for the old run used to land on
  // the new page, describing a score the page no longer showed.
  const stale = (d) => lastData !== d;

  const SOURCE_LABEL = {
    ai: 'written by Claude',
    'ai-partial': 'written by Claude, reply was cut short',
    rule: 'rule-based fallback, no model key set',
  };
  // The headline reading shows the lean with everything weighed (chart,
  // company news, analysts, market, options, timing) once the report brings
  // it; the chart-only lean moves to the small line beneath.
  // ---- Accuracy tag, per stock (Nov 23 2026) ----
  // How often the lean being shown has been right on this stock: the fair
  // chance of a higher price after setups like this (calibrated, so it is
  // the figure that held up on later years) for "up", or 100 minus it for
  // "down". Under 40: "High risk · likely inaccurate". 40 to 55: a neutral
  // "About a coin flip". Above 55, or a mixed reading (no call): no tag.
  const RISK_BELOW = 40, FLIP_BELOW = 55;
  const dirOf = (label) => /\bup\b/i.test(label || '') ? 'up' : /\bdown\b/i.test(label || '') ? 'down' : null;
  function leanAccuracy(d, label) {
    const f = d && d.call && d.call.freq, dir = dirOf(label);
    if (!f || f.est == null || !dir) return null;
    return dir === 'up' ? f.est : 100 - f.est;
  }
  function markRisk(scope, acc) {
    if (!scope) return;
    const mode = acc == null ? null : acc < RISK_BELOW ? 'risk' : acc < FLIP_BELOW ? 'flip' : null;
    scope.classList.toggle('risk-on', mode === 'risk');
    scope.classList.toggle('flip-on', mode === 'flip');
    scope.querySelectorAll('.conf-tag.risk.dyn').forEach(t => {
      t.classList.toggle('flip', mode === 'flip');
      const base = mode === 'flip' ? 'About a coin flip' : 'High risk · likely inaccurate';
      t.textContent = mode && t.classList.contains('num') ? `${base} (${mode === 'flip' ? '' : 'right about '}${acc} in 100 on this stock)` : base;
      t.title = mode ? `Readings like this have been right about ${acc} times in 100 on this stock.` : '';
    });
  }
  // The headline (Dec 2 2026): where the price will likely land, not which
  // way it goes. Up/down calls tested at about a coin flip, so none is shown.
  // It follows the hold chosen in "Your swing trade"; without one (crypto, or
  // a chart that isn't daily) it uses the 1-week range.
  function landingFor(d) {
    if (!d) return null;
    const H = d.hold, f = (v) => (+v).toFixed(2);
    const r = H && H.ranges && H.ranges.find(x => x.days === holdN && x.levels), acc = accFor(r), x = acc && leanOf(levelAt(r, acc), holdSide);
    if (x) return { k: `By ${fmtDayLong(H.dates[holdN - 1])}`, v: `${f(x.low)} – ${f(x.high)}`, m: `${acc}% chance${UP_RATE[holdN] ? ` · more likely up (${UP_RATE[holdN]}%)` : ''}` };
    const b = (d.bands || []).find(x => x.days === 5 || x.days === 7);
    if (b) return { k: 'In 1 week', v: `${f(b.low)} – ${f(b.high)}`, m: '80% chance' };
    return null;
  }
  function showChartCall(d) {
    markRisk($('result'), null);
    const L = landingFor(d);
    $('vKicker').textContent = L ? L.k : 'Likely landing';
    $('vAction').textContent = L ? L.v : '';
    $('vMeta').textContent = L ? L.m : (d && d.interval !== '1day' ? 'Ranges are measured on the daily chart.' : '');
    $('verdict').className = 'verdict neutral landing';
    showCallBadge(d);
  }
  // Buy or Sell beside the price (Dec 3 2026): which side of today's price the
  // middle of the predicted range sits on, for the hold length chosen. The
  // unleaned range is used, so it does not flip with the buy/short switch.
  function showCallBadge(d) {
    const box = $('callBadge'), H = d && d.hold;
    const r = H && H.ranges && H.ranges.find(x => x.days === holdN && x.levels), acc = accFor(r), lv = acc && levelAt(r, acc);
    const px = d && +d.latest, lo = lv && +lv.low, hi = lv && +lv.high;
    if (!(px > 0 && lo > 0 && hi > 0)) { box.classList.add('hidden'); return; }
    // Within 1% either way the range has no real lean, so it says Hold.
    const mid = Math.sqrt(lo * hi), pct = (mid / px - 1) * 100, up = mid >= px, flat = Math.abs(pct) < 1;
    $('cbAct').textContent = flat ? 'Hold' : up ? 'Buy' : 'Sell';
    $('cbSub').textContent = `Midpoint ${mid.toFixed(2)} (${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%) by ${fmtDayLong(H.dates[holdN - 1])}`;
    box.className = 'call-badge ' + (flat ? 'flat' : up ? 'up' : 'down');
  }
  // Called once the report is settled: if no overall lean came with it, the
  // headline falls back to the chart call rather than sitting on "Weighing".
  function settleLean(d) {
    if (d && !stale(d) && $('vAction').textContent === 'Weighing\u2026') showChartCall(d);
  }
  function applyLean(lean) {
    // Direction is no longer shown (Dec 2 2026); the headline stays the range.
    return;
    const d = lastData;
    if (!lean || !lean.label || !d) return;
    const call = d.call, rt = d.rating || {};
    $('vKicker').textContent = 'Everything weighed';
    $('vAction').textContent = lean.label;
    $('verdict').className = 'verdict ' + (lean.tone || 'neutral');
    markRisk($('result'), leanAccuracy(d, lean.label));
    const chart = (call && call.label) || rt.label;
    $('vMeta').textContent = [lean.gauge != null ? `score ${lean.gauge}/100` : '', chart ? 'chart alone: ' + chart.toLowerCase() : ''].filter(Boolean).join(' · ');
    // The gauge shows the same weighing: company events, analysts, momentum,
    // options, short interest, rates, credit, the market and the rest, with
    // the few strongest pushes each way named underneath.
    if (lean.gauge != null) {
      const GAUGE_C = 2 * Math.PI * 52, arc = $('gaugeArc');
      arc.style.strokeDashoffset = GAUGE_C * (1 - lean.gauge / 100);
      arc.style.stroke = lean.tone === 'bullish' ? 'var(--good)' : lean.tone === 'bearish' ? 'var(--bad)' : 'var(--ai)';
      countUp('gScore', lean.gauge, (x) => String(Math.round(x)));
      $('aiLead').textContent = 'Everything weighed' + (lean.count ? ` (${lean.count} factors)` : '');
      $('aiRec').textContent = lean.label;
      $('aiRec').className = 'ai-rec ' + (lean.tone || 'neutral');
      const cap = (x) => x.replace(/^./, c => c.toUpperCase());
      const parts = [];
      if (lean.up && lean.up.length) parts.push(`<span class="lf-up">Up: ${esc(lean.up.map(cap).join(', '))}</span>`);
      if (lean.down && lean.down.length) parts.push(`<span class="lf-down">Down: ${esc(lean.down.map(cap).join(', '))}</span>`);
      $('leanFactors').innerHTML = parts.join('');
      $('leanFactors').classList.toggle('hidden', !parts.length);
    }
  }
  function applyReport(j) {
    applyLean(j.lean);
    $('aiBody').textContent = j.summary || 'No analysis available.';
    $('aiTag').textContent = SOURCE_LABEL[j.source] || SOURCE_LABEL.rule;
    $('bullList').innerHTML = (j.bull && j.bull.length ? j.bull : ['—']).map(x => `<li>${esc(x)}</li>`).join('');
    $('bearList').innerHTML = (j.bear && j.bear.length ? j.bear : ['—']).map(x => `<li>${esc(x)}</li>`).join('');
    $('conclusion').textContent = j.conclusion || '';
    // The summary is now two sentences and the whole report; the bull and
    // bear columns only show if a report still carries them.
    $('thesisCard').classList.add('hidden');
  }

  // Streams the summary so the panel fills as Claude writes rather than sitting
  // blank for ~8s. Returns false if streaming is unavailable, so the caller can
  // fall back to the buffered endpoint (some proxies will not pass a stream).
  async function streamAnalysis(d) {
    const ac = new AbortController();
    let idle = setTimeout(() => ac.abort(), 45000);
    const touch = () => { clearTimeout(idle); idle = setTimeout(() => ac.abort(), 30000); };
    let started = false, done = null, shown = '';
    try {
      const r = await fetch('/api/analyze-stream', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(d), signal: ac.signal });
      if (!r.ok || !r.body || !r.body.getReader) return false;
      const reader = r.body.getReader(), dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { value, done: fin } = await reader.read();
        if (fin) break;
        touch();
        buf += dec.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
          if (!line) continue;
          let msg; try { msg = JSON.parse(line); } catch { continue; }
          if (stale(d)) { ac.abort(); return true; }        // superseded; stop quietly
          if (msg.t === 'd') { started = true; shown += msg.v; $('aiBody').textContent = shown; }
          else if (msg.t === 'lean') applyLean(msg.lean);
          else if (msg.t === 'done') done = msg;
        }
      }
      if (!done) throw new Error('stream ended early');
      if (!stale(d)) applyReport(done);                     // final parse corrects the stream
      return true;
    } catch (e) {
      if (started || (e && e.name === 'AbortError')) throw e;  // mid-stream: real failure
      return false;                                           // never started: let caller fall back
    } finally { clearTimeout(idle); }
  }

  async function loadAnalysis(d) {
    try { await loadAnalysisInner(d); } finally { settleLean(d); }
  }
  async function loadAnalysisInner(d) {
    try {
      if (await streamAnalysis(d)) return;
      const r = await fetchTimeout('/api/analyze', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(d) }, 45000);
      const j = await r.json();
      if (stale(d)) return;                                 // user moved on; don't clobber
      applyReport(j);
    } catch (e) {
      if (stale(d)) return;                                 // stale failure, ignore
      analysisFailed(e && e.name === 'AbortError'
        ? 'The summary took too long to come back (the server may have been asleep).'
        : 'Analysis unavailable.', d);
    }
  }

  $('searchForm').addEventListener('submit', (ev) => { ev.preventDefault(); hideSuggest(); run(); });

  // WebMCP (Dec 3 2026): lets an AI agent in the browser ask for a reading
  // directly instead of driving the page. Only where the browser supports it.
  try {
    const mc = document.modelContext || navigator.modelContext;
    if (mc && typeof mc.registerTool === 'function') {
      mc.registerTool({
        name: 'get_stock_reading',
        description: 'Analyze a US stock or crypto pair on ChartGauge and return the likely price range for the chosen hold, with its chance, and whether it is more likely up or down. Educational, not financial advice.',
        inputSchema: { type: 'object', properties: { symbol: { type: 'string', description: 'Stock symbol or crypto pair, e.g. AAPL or BTC/USD' } }, required: ['symbol'] },
        async execute({ symbol }) {
          const sym = String(symbol || '').trim().toUpperCase().slice(0, 16);
          if (!sym) return { content: [{ type: 'text', text: 'No symbol given.' }] };
          showView('analyze'); $('symbol').value = sym; await run(sym);
          const t = (id) => { const e = document.getElementById(id); return e ? e.textContent.trim() : ''; };
          const text = [sym, t('price'), [t('vAction'), t('vKicker')].filter(Boolean).join(' '), t('vMeta')].filter(Boolean).join('\n');
          return { content: [{ type: 'text', text: text || ('Could not load ' + sym + '.') }] };
        },
      });
    }
  } catch (e) {}

  // ---- Accounts + watchlist ----
  let currentUser = null, currentStreak = null, watchSymbols = [], authMode = 'login', billingOn = false, billingPlans = {};
  let affiliateInfo = null;   // from /api/auth/me, set only for affiliates
  // Days of trial this visitor would get on a first subscription; 0 for
  // anyone who has subscribed before, so the page never offers one twice.
  let trialDays = 0;
  // true when the visitor is signed out: we cannot know whether they have
  // subscribed before, so the trial is offered with the qualifier attached.
  let trialFirstOnly = false;

  // Cheap and quiet: the streak only ever changes once a day, so a failure
  // here just leaves the badge as it was.
  async function refreshStreak() {
    try {
      const j = await (await fetch('/api/auth/me')).json();
      const before = currentStreak && currentStreak.count;
      currentStreak = j.streak || null;
      if ((currentStreak && currentStreak.count) !== before) renderAcct();
    } catch (e) { /* the badge is decoration */ }
  }

  // ---- Practice account ----
  // Pretend money, real prices. The chart is the analyze chart, moved into this
  // view rather than reimplemented, so its layers, colours, intervals and
  // interactions are the same ones.
  let chartSym = null, chartQuote = null;
  let livePoll = null;            // quote poll, only while this view is on screen

  const pMoney = (n) => (n < 0 ? '-' : '') + '$' + Math.abs(Number(n) || 0)
    .toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const pPct = (n) => (Number(n) || 0).toFixed(1) + '%';
  async function loadPaper() {
    if (!paperState && $('paperSkel')) { $('paperSkel').classList.remove('hidden'); $('paperSetup').classList.add('hidden'); $('paperBook').classList.add('hidden'); }
    try {
      const j = await (await fetch('/api/paper')).json();
      if ($('paperSkel')) $('paperSkel').classList.add('hidden');
      paperState = j;
      paperMsg('');          // clear anything left over from an earlier attempt
      renderPaper();
      if (practicePending) {
        const pp = practicePending; practicePending = null;
        if (j.account) { chartSym = null; selectChart(pp.symbol); planMsg = ''; } else chartSym = pp.symbol;
        planMsg = `Your plan from the reading: ${pp.side} ${pp.symbol}, stop ${pp.stop}${pp.target ? ', first target ' + pp.target : ''}. `
          + 'Practice orders do not place a stop or target for you, so watch those levels yourself.';
        paperMsg(planMsg);
        if (j.account) startPaperLive();
        return;
      }
      if (j.account) {
        const first = (j.account.positions[0] || {}).symbol || chartSym || 'AAPL';
        // The chart panel is shared, so analyze or the watchlist may have
        // loaded a different symbol into it since this view was last open.
        // Without the second branch the header named one stock while the bars
        // under it belonged to another, and the ticket traded the header's.
        if (!chartSym) selectChart(first);
        else if (!lastData || lastData.symbol !== chartSym) selectChart(chartSym);
        else refreshQuote();
        startPaperLive();
      }
    } catch (e) {
      if ($('paperSkel')) $('paperSkel').classList.add('hidden');
      // Before sign-in the shared fetch wrapper rejects every /api call and
      // shows the wall instead. routeFromPath runs again once auth lands, so
      // this first rejection is the wall working, not a failure — reporting it
      // left "Could not load the practice account" sitting on a page that had
      // in fact loaded fine a moment later.
      if (e && e.gated) return;      // the wall is handling it; a retry follows
      console.error('practice: loadPaper failed', e);
      paperMsg('Could not load the practice account: ' + (e && e.message ? e.message : e), true);
    }
  }

  function paperMsg(text, bad) {
    const el = $('pMsg');
    if (!el) return;
    if (!text) { el.hidden = true; el.textContent = ''; return; }
    el.hidden = false; el.textContent = text;
    el.className = 'paper-msg' + (bad ? ' bad' : ' ok');
  }

  // ---- the chart ----
  // The practice view does not draw its own chart. The analyze chart is moved
  // into it, so every layer, colour, interval, range and interaction is the
  // same thing rather than a second implementation that drifts.
  function mountChart(viewName) {
    const panel = $('chartPanel');
    if (!panel) return;
    const slotId = viewName === 'practice' ? 'chartSlotPractice'
      : viewName === 'watchlist' ? 'chartSlotWatchlist'
      : viewName === 'home' ? 'chartSlotHome' : 'chartSlotAnalyze';
    const slot = $(slotId);
    if (!slot || panel.parentElement === slot) return;
    slot.appendChild(panel);
    // The canvas sizes itself from its parent, which just changed.
    requestAnimationFrame(() => { try { drawChart(); } catch (e) {} });
  }

  async function selectChart(sym) {
    sym = String(sym || '').toUpperCase().trim();
    if (!sym) return;
    chartSym = sym;
    $('cSym').textContent = sym;
    $('cName').textContent = '';
    // Keep the ticket on the symbol the chart is showing. They were separate,
    // so the chart opened on a stock while the ticket sat empty: the cost
    // estimate stayed blank and the 25/50/Max buttons had nothing to size
    // against until you retyped the symbol that was already on screen.
    if ($('pSym') && $('pSym').value.trim().toUpperCase() !== sym) $('pSym').value = sym;
    // run() is the analyze pipeline: it loads the bars, sets lastData and
    // draws. Reusing it means the practice chart is the analyze chart.
    try { await run(sym); } catch (e) {}
    if (lastData && lastData.symbol === sym) {
      $('cName').textContent = (lastData.name && lastData.name !== sym) ? lastData.name : '';
    }
    await refreshQuote();
  }

  async function refreshQuote() {
    if (!chartSym) return;
    try {
      const j = await (await fetch('/api/quotes?symbols=' + encodeURIComponent(chartSym))).json();
      const q = (j.quotes || [])[0];
      if (!q || q.price == null || !Number.isFinite(Number(q.price))) return;
      chartQuote = q;
      setLive('cLast', pMoney(q.price), Number(q.price));
      const up = Number(q.changePct) >= 0;
      $('cChg').textContent = (up ? '+' : '') + Number(q.change || 0).toFixed(2)
        + '  (' + (up ? '+' : '') + Number(q.changePct || 0).toFixed(2) + '%)';
      $('cChg').className = 'chart-chg ' + (up ? 'up' : 'down');
      $('cLive').hidden = false;
    } catch (e) { /* a missed poll is not worth surfacing */ }
  }

  // Only poll while the view is on screen. A timer left running in the
  // background would keep hitting the quotes endpoint for nothing.
  // Figures that move get flashed so a change is noticed rather than found.
  const lastVals = {};
  function setLive(id, text, num) {
    const el = $(id);
    if (!el || el.textContent === text) return;
    const before = lastVals[id];
    el.textContent = text;
    if (Number.isFinite(num) && Number.isFinite(before) && num !== before) {
      el.classList.remove('tick-up', 'tick-down');
      void el.offsetWidth;                    // restart the animation
      el.classList.add(num > before ? 'tick-up' : 'tick-down');
    }
    if (Number.isFinite(num)) lastVals[id] = num;
  }

  let paperTick = 0;
  // Named apart from the analyze chart's startLive. Both were called
  // startLive in the same scope, so this one quietly replaced that one and
  // the forming candle on the analyze page stopped updating entirely.
  function startPaperLive() {
    stopPaperLive();
    // The chart's own poll already keeps the header price current, and the
    // stream keeps it current faster than that. This one only needs to cover
    // the case where neither is running, so it goes every third tick.
    livePoll = setInterval(() => {
      if (currentView !== 'practice' || document.hidden) return;
      if (++paperTick % 3 === 0) { refreshQuote(); loadPaperQuiet(); }
    }, 3000);
    if ($('pLive')) $('pLive').hidden = false;
  }
  function stopPaperLive() {
    if (livePoll) { clearInterval(livePoll); livePoll = null; }
    if ($('pLive')) $('pLive').hidden = true;
  }

  async function loadPaperQuiet() {
    try {
      const j = await (await fetch('/api/paper')).json();
      if (j && j.account) { paperState = j; renderPaper(); }
    } catch (e) {}
  }

  function renderPaper() {
    const has = !!(paperState && paperState.account);
    const setup = $('paperSetup'), book = $('paperBook');
    if (!setup || !book) return;
    setup.classList.toggle('hidden', has);
    book.classList.toggle('hidden', !has);
    if (!has) {
      const d = (paperState && paperState.defaults) || {};
      if (d.startBalance) $('paperStart').value = d.startBalance;
      stopPaperLive();
      return;
    }
    const a = paperState.account, r = a.risk, lim = a.limits || { maxPosition: 20, perTrade: 2 };

    setLive('pEquity', pMoney(a.equity), a.equity);
    setLive('pCash', pMoney(a.cash), a.cash);
    setLive('pInvested', pMoney(a.invested), a.invested);
    $('pCount').textContent = a.positions.length;
    const pn = $('pPnl');
    const dir = a.pnl > 0 ? '▲ ' : a.pnl < 0 ? '▼ ' : '';
    pn.textContent = dir + pMoney(Math.abs(a.pnl))
      + '  (' + (a.pnlPct >= 0 ? '+' : '−') + pPct(Math.abs(a.pnlPct)) + ')';
    pn.className = 'pstat-sub ' + (a.pnl > 0 ? 'up' : a.pnl < 0 ? 'down' : '');

    // Every figure says what it is a share of. A balance on its own tells you
    // nothing about whether the account is overcommitted.
    const start = Number(a.startBalance);
    $('pStartNote').textContent = Number.isFinite(start)
      ? 'Started at ' + pMoney(start) : '';
    const shareOf = (v) => a.equity > 0 ? pPct((v / a.equity) * 100) + ' of the account' : '';
    $('pCashNote').textContent = shareOf(a.cash);
    $('pInvNote').textContent = a.invested > 0 ? shareOf(a.invested) : 'Nothing at risk';
    $('pCountNote').textContent = a.positions.length
      ? 'Largest is ' + pPct(r.largestPct)
      : 'Nothing open';
    $('tkCash').textContent = pMoney(a.cash);

    $('pBand').textContent = r.band;
    $('pBand').className = 'risk-band ' + r.band;
    $('pRiskFill').style.width = Math.max(2, r.score) + '%';
    $('pRiskFill').className = r.band;
    $('pInvPct').textContent = pPct(r.investedPct);
    $('pLargest').textContent = pPct(r.largestPct);
    $('pCashPct').textContent = pPct(r.cashPct);
    $('pFlags').innerHTML = (r.flags || []).map(f =>
      '<div class="risk-flag ' + esc(f.level) + '">' + esc(f.text) + '</div>').join('');

    $('rMaxPos').value = lim.maxPosition;
    $('rPerTrade').value = lim.perTrade;
    $('rMaxPosV').textContent = lim.maxPosition + '%';
    $('rPerTradeV').textContent = lim.perTrade + '%';

    $('pPositions').innerHTML = a.positions.length
      ? '<div class="pos-grid">' + a.positions.map(p =>
          '<div class="pos' + (p.symbol === chartSym ? ' on' : '') + (p.short ? ' short' : '') + '" data-sym="' + esc(p.symbol) + '">'
          + '<div class="pos-top"><b>' + esc(p.symbol) + '</b>'
          + (p.short ? '<span class="pos-side short">SHORT</span>' : '')
          + (p.stale ? '<span class="stale" title="No live quote; held at your entry price">stale</span>' : '')
          + '<span class="pos-pnl ' + (p.pnl > 0 ? 'up' : p.pnl < 0 ? 'down' : '') + '">'
          + (p.pnl >= 0 ? '+' : '−') + pMoney(p.pnl).replace('-', '') + '</span></div>'
          + '<div class="pos-mid">' + Math.abs(p.qty) + ' @ ' + pMoney(p.avgPrice) + '</div>'
          + '<div class="pos-bot"><span>' + pMoney(p.value) + '</span>'
          + '<span class="' + (p.pnlPct > 0 ? 'up' : p.pnlPct < 0 ? 'down' : '') + '">'
          + (p.pnlPct >= 0 ? '+' : '−') + pPct(Math.abs(p.pnlPct)) + '</span></div>'
          + '<button type="button" class="pos-close p-close" data-sym="' + esc(p.symbol) + '" data-qty="' + Math.abs(p.qty) + '" data-side="' + (p.short ? 'buy' : 'sell') + '">Close</button>'
          + '<i class="pos-share" style="width:' + (a.equity > 0 ? Math.max(2, Math.min(100, (Math.abs(p.value) / a.equity) * 100)) : 0) + '%"></i>'
          + '</div>').join('') + '</div>'
      : '<p class="muted empty">Nothing open. Buy something to start.</p>';

    const posN = $('pPosN');
    posN.hidden = !a.positions.length;
    posN.textContent = a.positions.length;

    const fills = paperState.fills || [];
    const fillN = $('pFillN');
    fillN.hidden = !fills.length;
    fillN.textContent = fills.length;
    $('pFills').innerHTML = fills.length
      ? '<div class="scroll-x"><table class="ptable"><thead><tr><th>When</th><th>Symbol</th><th>Side</th>'
        + '<th>Qty</th><th>Price</th><th>Realized</th></tr></thead><tbody>'
        + fills.map(f =>
          '<tr><td class="muted">' + new Date(f.ts).toLocaleString() + '</td><td><b>' + esc(f.symbol) + '</b></td>'
          + '<td class="' + (f.side === 'buy' ? 'up' : 'down') + '">' + esc(f.side) + '</td>'
          + '<td>' + f.qty + '</td><td>' + pMoney(f.price) + '</td>'
          + '<td class="' + (f.realized > 0 ? 'up' : f.realized < 0 ? 'down' : '') + '">'
          + (f.realized == null ? '—' : (f.realized >= 0 ? '+' : '−') + pMoney(f.realized).replace('-', '')) + '</td></tr>'
        ).join('') + '</tbody></table></div>'
      : '<p class="muted empty">No fills yet.</p>';

    document.querySelectorAll('.pos').forEach(el => el.addEventListener('click', (ev) => {
      if (ev.target.closest('.p-close')) return;
      $('pSym').value = el.dataset.sym; selectChart(el.dataset.sym); estimate();
    }));
    document.querySelectorAll('.p-close').forEach(b => b.addEventListener('click', (ev) => {
      ev.stopPropagation();
      $('pSym').value = b.dataset.sym; $('pQty').value = b.dataset.qty;
      trade(b.dataset.side || 'sell');            // a short is closed by buying
    }));
  }

  // ---- Symbol picker on the ticket ----
  // Reuses the same TICKERS and CRYPTO lists the main search uses, so the two
  // pickers can never offer different things.
  let tkItems = [], tkIdx = -1;

  function tkSuggest(raw) {
    const box = $('pSuggest'), input = $('pSym');
    if (!box) return;
    tkItems = matchTickers(raw, 7);
    if (!tkItems.length) return tkHide();
    tkIdx = -1;
    box.innerHTML = tkItems.map(([sym, name], i) =>
      '<div class="suggest-item" role="option" aria-selected="false" data-sym="' + esc(sym) + '" data-i="' + i + '">'
      + '<span class="suggest-sym">' + esc(sym) + '</span>'
      + '<span class="suggest-name">' + esc(name) + '</span></div>').join('');
    box.classList.remove('hidden');
    input.setAttribute('aria-expanded', 'true');
    // mousedown, not click: the input's blur would close the list first
    box.querySelectorAll('.suggest-item').forEach(el =>
      el.addEventListener('mousedown', (e) => { e.preventDefault(); tkPick(el.dataset.sym); }));
  }
  function tkHide() {
    const box = $('pSuggest');
    if (!box) return;
    box.classList.add('hidden'); box.innerHTML = '';
    tkItems = []; tkIdx = -1;
    $('pSym').setAttribute('aria-expanded', 'false');
  }
  function tkPick(sym) {
    $('pSym').value = sym;
    tkHide();
    selectChart(sym);
    estimate();
    $('pQty').focus();
  }
  function tkHighlight(i) {
    const box = $('pSuggest');
    box.querySelectorAll('.suggest-item').forEach((el, n) => {
      const on = n === i;
      el.classList.toggle('active', on);
      el.setAttribute('aria-selected', on ? 'true' : 'false');
      if (on && el.scrollIntoView) el.scrollIntoView({ block: 'nearest' });
    });
    tkIdx = i;
  }

  function estimate() {
    const el = $('pEst'); if (!el) return;
    const q = Number($('pQty').value);
    const px = chartQuote && Number(chartQuote.price);
    const sym = ($('pSym').value || '').toUpperCase().trim();
    if (!(q > 0) || !Number.isFinite(px) || sym !== chartSym) { el.textContent = 'Enter a quantity to see what it costs.'; return; }
    const cash = paperState && paperState.account ? paperState.account.cash : 0;
    const cost = q * px;
    el.innerHTML = 'About <b>' + pMoney(cost) + '</b> at ' + pMoney(px)
      + (cost > cash ? ' <span class="over">(more than your cash)</span>' : '');
  }

  // The server checks cash against what it read before fetching a quote, so
  // two trades in flight at once can both pass that check and overdraw the
  // account. One at a time is enough to stop it, and a double-clicked Buy is
  // the only way anyone reached it.
  let tradeBusy = false;
  async function trade(side) {
    if (tradeBusy) return;
    const symbol = ($('pSym').value || '').trim().toUpperCase();
    const qty = Number($('pQty').value);
    if (!symbol) return paperMsg('Enter a symbol.', true);
    if (!(qty > 0)) return paperMsg('Enter a quantity above zero.', true);
    tradeBusy = true;
    if ($('pBuy')) $('pBuy').disabled = true;
    if ($('pSell')) $('pSell').disabled = true;
    paperMsg('Working…');
    try {
      const res = await fetch('/api/paper/trade', { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ symbol, side, qty }) });
      const j = await res.json();
      if (!res.ok) return paperMsg(j.message || j.error || 'That did not go through.', true);
      paperState = { account: j.account, fills: j.fills, defaults: paperState && paperState.defaults };
      renderPaper();
      const f = j.filled;
      paperMsg((f.side === 'buy' ? 'Bought ' : 'Sold ') + f.qty + ' ' + f.symbol + ' at ' + pMoney(f.price));
      track('practice_trade', { side: f.side, symbol: f.symbol });
      $('pQty').value = ''; estimate();
      if (f.symbol !== chartSym) selectChart(f.symbol);
    } catch (e) { paperMsg('That did not go through.', true); }
    finally {
      tradeBusy = false;
      if ($('pBuy')) $('pBuy').disabled = false;
      if ($('pSell')) $('pSell').disabled = false;
    }
  }

  function wirePractice() {
    if (!$('paperOpen')) return;
    const markPreset = () => {
      const v = String(Number($('paperStart').value) || '');
      document.querySelectorAll('.paper-preset').forEach(b => b.classList.toggle('on', b.dataset.amt === v));
    };
    document.querySelectorAll('.paper-preset').forEach(b =>
      b.addEventListener('click', () => { $('paperStart').value = b.dataset.amt; markPreset(); }));
    $('paperStart').addEventListener('input', markPreset);
    markPreset();
    $('paperOpen').addEventListener('click', async () => {
      const startBalance = Number($('paperStart').value);
      try {
        const res = await fetch('/api/paper/open', { method: 'POST',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ startBalance }) });
        const j = await res.json();
        // Without this a rejected open just redrew the setup screen, so the
        // button looked like it had done nothing at all.
        if (!res.ok || !j.account) return paperMsg(j.message || j.error || 'Could not start the account.', true);
        paperState = { account: j.account, fills: j.fills || [], defaults: paperState && paperState.defaults };
        renderPaper(); paperMsg(planMsg); planMsg = '';
        selectChart(chartSym || 'AAPL'); startPaperLive();
      } catch (e) { paperMsg('Could not start the account.', true); }
    });
    // Actually clears the server, which the old one did not.
    // Resetting throws away every position and fill, so it asks first.
    $('paperReset').addEventListener('click', async () => {
      const a = paperState && paperState.account;
      const n = a ? a.positions.length : 0;
      const what = n ? n + (n === 1 ? ' open position' : ' open positions') + ' and every fill' : 'every fill';
      if (!window.confirm('Reset the practice account?\n\nThis clears ' + what
        + ', and lets you pick a new starting balance. It cannot be undone.')) return;
      try {
        const res = await fetch('/api/paper/reset', { method: 'POST' });
        if (!res.ok) return paperMsg('Could not reset the account. Nothing was changed.', true);
      } catch (e) { return paperMsg('Could not reset the account. Nothing was changed.', true); }
      paperState = { account: null, fills: [], defaults: paperState && paperState.defaults };
      stopPaperLive(); renderPaper();
    });
    $('pBuy').addEventListener('click', () => trade('buy'));
    $('pSell').addEventListener('click', () => trade('sell'));
    $('pQty').addEventListener('input', estimate);
    $('pSym').addEventListener('input', () => {
      const el = $('pSym'), at = el.selectionStart;
      el.value = el.value.toUpperCase();
      try { el.setSelectionRange(at, at); } catch (e) {}
      tkSuggest(el.value);
      estimate();
    });
    $('pQty').addEventListener('keydown', (e) => { if (e.key === 'Enter') trade('buy'); });
    $('pSym').addEventListener('change', () => { selectChart($('pSym').value); });
    $('pSym').addEventListener('focus', () => { if ($('pSym').value) tkSuggest($('pSym').value); });
    $('pSym').addEventListener('blur', () => setTimeout(tkHide, 120));
    $('pSym').addEventListener('keydown', (e) => {
      const open = !$('pSuggest').classList.contains('hidden');
      if (open && e.key === 'ArrowDown') { e.preventDefault(); tkHighlight(Math.min(tkIdx + 1, tkItems.length - 1)); return; }
      if (open && e.key === 'ArrowUp') { e.preventDefault(); tkHighlight(Math.max(tkIdx - 1, 0)); return; }
      if (open && e.key === 'Escape') { tkHide(); return; }
      if (e.key === 'Enter') {
        e.preventDefault();
        if (open && tkIdx >= 0) tkPick(tkItems[tkIdx][0]);
        else { tkHide(); selectChart($('pSym').value); }
      }
    });

    // Size by a share of what is actually spendable. When the symbol is one you
    // already hold, Max means the whole position, because at that point the
    // useful question is how much of it to close.
    document.querySelectorAll('#pQuick button').forEach(b => b.addEventListener('click', () => {
      const f = Number(b.dataset.f) || 0;
      const sym = ($('pSym').value || '').toUpperCase().trim();
      const acct = paperState && paperState.account;
      if (!acct) return;
      const held = acct.positions.find(p => p.symbol === sym);
      const px = chartQuote && sym === chartSym ? Number(chartQuote.price) : null;
      let q;
      if (held) {
        q = Math.abs(held.qty) * f;               // a share of what is open
      } else if (Number.isFinite(px) && px > 0) {
        // Nothing open, so size against what the account could carry either
        // way. Buying is limited by cash; selling short is limited by the
        // same two-to-one exposure rule the server applies.
        const room = Math.max(acct.cash, Math.max(0, acct.equity * 2 - (acct.gross || 0)));
        q = Math.floor((room * f) / px * 1e4) / 1e4;
      } else {
        return paperMsg('Pick a symbol first so there is a price to size against.', true);
      }
      q = Math.floor(q * 1e4) / 1e4;
      if (!(q > 0)) return paperMsg('Not enough cash for that share of the account.', true);
      $('pQty').value = q;
      estimate();
    }));

    // The chart's own controls live on the shared panel, so there is nothing
    // extra to wire here, and resize is already handled once for every view.

    const live = (id, label) => {
      const el = $(id);
      el.addEventListener('input', () => { $(label).textContent = el.value + '%'; });
      el.addEventListener('change', saveRiskLimits);
    };
    live('rMaxPos', 'rMaxPosV');
    live('rPerTrade', 'rPerTradeV');
  }

  async function saveRiskLimits() {
    try {
      const res = await fetch('/api/risk', { method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ maxPosition: Number($('rMaxPos').value), perTrade: Number($('rPerTrade').value) }) });
      if (res.ok) loadPaperQuiet();
    } catch (e) { /* the slider already shows the intent */ }
  }

  // Drawn rather than an emoji: the emoji renders a different colour and
  // weight on every platform, and this one has to sit inside a small pill
  // and take its colour from the text.
  const FLAME = '<svg class="streak-i" viewBox="0 0 12 14" aria-hidden="true" focusable="false">'
    + '<path d="M6 0c2.3 2.6 1 4 2.3 4.9.6.4 1.1-.3 1.2-1 1.2 1.5 1.6 2.9 1.6 4.2a5.1 5.1 0 0 1-10.2 0c0-2.7 1.7-4.4 2.9-5.8C4.9 1.6 5.6.7 6 0Z" fill="currentColor"/>'
    + '<path d="M6 13a2.4 2.4 0 0 1-2.4-2.4c0-1.3 1-2 1.7-3 .5.8 1 1.1 1.5 1.4.9.5 1.6 1 1.6 1.9A2.4 2.4 0 0 1 6 13Z" fill="currentColor" opacity=".38"/>'
    + '</svg>';

  function renderAcct() {
    const el = $('acct');
    renderHomePlans();
    if (currentUser) {
      const isPro = currentUser.plan === 'pro';
      const badge = (isPro && currentUser.hasSub)
        ? `<button class="plan pro plan-link" id="planNav" title="Manage or cancel your subscription" aria-label="Pro plan: manage or cancel">PRO</button>`
        : `<span class="plan ${isPro ? 'pro' : ''}">${isPro ? 'PRO' : 'FREE'}</span>`;
      const upgrade = (!isPro && billingOn) ? `<button class="upgrade" id="upgradeNav">Upgrade</button>` : '';
      // Only worth showing once there is one. The tooltip carries the rule,
      // because "why didn't my streak break over the weekend" is the obvious
      // question, and the answer belongs next to the number.
      const st = currentStreak;
      const plural = (st && st.count === 1) ? '' : 's';
      const flame = (st && st.count > 0)
        ? `<span class="streak" data-tip="Streak: ${st.count} trading day${plural} in a row`
          + `${st.best > st.count ? '. Best so far, ' + st.best : ''}.`
          + ` Weekends and market holidays do not break it.">${FLAME}${st.count}</span>`
        : '';
      el.innerHTML = flame + badge + upgrade + `<span class="email">${esc(currentUser.email)}</span><button class="link-btn" id="logoutBtn">Log out</button>`;
      $('logoutBtn').addEventListener('click', logout);
      if ($('upgradeNav')) $('upgradeNav').addEventListener('click', () => showView('pricing'));
      if ($('planNav')) $('planNav').addEventListener('click', () => { showView('pricing'); openManage(); });
    } else {
      el.innerHTML = `<button class="signin" id="signinBtn">Sign in</button><button class="signin ghost" id="signupBtn">Create account</button>`;
      $('signupBtn').addEventListener('click', () => openAuth('signup'));
      $('signinBtn').addEventListener('click', () => openAuth('login'));
    }
  }
  // The Settings card for affiliates: their link, the count, and the way to
  // the payout form. Empty and hidden for everyone else.
  function renderAffiliate() {
    const card = $('affCard');
    if (!card) return;
    const a = currentUser ? affiliateInfo : null;
    card.classList.toggle('hidden', !a);
    if (!a) { card.innerHTML = ''; return; }
    const link = location.origin + '/?ref=' + a.code;
    const pay = a.connect && a.connect.status === 'ready'
      ? `Payments go through Stripe${a.connect.last4 ? ' to the bank account ending ' + a.connect.last4 : ''}.`
      : a.connect ? 'Your Stripe setup is not finished yet.'
      : a.payout
      ? (a.payout.method === 'paypal' ? `Payments go to PayPal, ${a.payout.last4}.` : `Payments go to the bank account ending ${a.payout.last4}.`)
      : 'No payout details yet.';
    const usd = (c) => '$' + (Math.abs(c || 0) / 100).toFixed(2);
    const t = a.totals || { earned: 0, paid: 0, owed: 0 };
    const money = t.earned
      ? `<div class="aff-money"><span><b>${usd(t.earned)}</b> earned</span><span><b>${usd(t.paid)}</b> paid</span><span><b>${usd(t.owed)}</b> owed to you</span></div>`
      : '';
    card.innerHTML = `<div class="aff-kicker">Affiliate</div><h2 class="aff-h">Your referral link</h2>
      <p class="aff-p">Every account created through this link counts as yours. Pro is on the house for as long as you are an affiliate. <a href="/affiliate-terms">The terms</a> say what you earn and when it is paid.</p>
      <div class="aff-link-row"><code>${esc(link)}</code><button type="button" class="btn btn-ghost" id="affCopy">Copy</button></div>
      ${money}
      <div class="aff-row">${a.referrals ? `<span>${a.referrals} ${a.referrals === 1 ? 'account has' : 'accounts have'} signed up through it.</span>` : ''}<span>${esc(pay)}</span>
      <button type="button" class="btn btn-ghost" id="affPayout">${a.connect || a.payout ? 'Manage payouts' : 'Set up payouts'}</button></div>`;
    $('affCopy').onclick = async () => {
      try { await navigator.clipboard.writeText(link); $('affCopy').textContent = 'Copied'; setTimeout(() => { $('affCopy').textContent = 'Copy'; }, 1800); } catch {}
    };
    // A full page of its own, outside the app's router.
    $('affPayout').onclick = () => { location.href = '/affiliate/payout'; };
  }
  // Account analytics events. track() is a no-op without analytics consent,
  // so these only ever reach Google Analytics for visitors who allowed it.
  // Each fires once per account on this browser (a flag in localStorage).
  let accountSince = 0, paidCheckDone = false;
  // Without consent nothing is sent and nothing is marked sent, so allowing
  // analytics later still counts the milestone.
  const once = (key, fn) => { if (typeof window.gtag !== 'function') return; try { if (localStorage.getItem(key)) return; localStorage.setItem(key, '1'); } catch (e) { return; } fn(); };
  const DAY = 864e5;
  function trackAccountMilestones() {
    if (!currentUser || !accountSince) return;
    const age = Date.now() - accountSince, id = currentUser.id;
    // A new account: within its first day.
    if (age < DAY) once('cg_ev_signup_' + id, () => track('sign_up', { method: 'account' }));
    // Back a week or more after signing up.
    if (age >= 7 * DAY) once('cg_ev_r7_' + id, () => track('return_7d', { days: Math.floor(age / DAY) }));
    // A trial that has since turned into a paid subscription.
    let trialPending = false; try { trialPending = !!localStorage.getItem('cg_ev_trial_' + id); } catch (e) {}
    if (trialPending && !paidCheckDone && currentUser.plan === 'pro') {
      paidCheckDone = true;
      fetch('/api/billing/manage').then(r => r.json()).then(d => {
        if (d && !d.error && !d.trialing && d.plan) {
          try { localStorage.removeItem('cg_ev_trial_' + id); } catch (e) {}
          once('cg_ev_paid_' + id, () => { track('pro_paid', { plan: d.plan, from: 'trial' }); track('purchase', { currency: 'USD' }); });
        }
      }).catch(() => {});
    }
  }
  async function checkAuth() {
    try { const j = await (await fetch('/api/auth/me')).json(); currentUser = j.user || null; accountSince = Number(j.since) || 0; affiliateInfo = j.affiliate || null; currentStreak = j.streak || null; billingPlans = j.billing || {}; if (j.limits) limits = j.limits; trialDays = Number(j.trialDays) || 0; trialFirstOnly = !!j.trialFirstOnly; launch = j.launch || launch; showGoogleButtons(!!j.googleAuth); askAge(!!j.needsAge); billingOn = !!(billingPlans.weekly || billingPlans.monthly || billingPlans.yearly); } catch { currentUser = null; currentStreak = null; }
    authResolved = true;
    trackAccountMilestones();
    renderAcct();
    renderAffiliate();
    renderStreakSaver();
    renderStreakMail();
    $('watchBtn').classList.toggle('hidden', !currentUser);
    renderLaunchBar();
    const dz = $('dangerZone');
    if (dz) dz.classList.toggle('hidden', !currentUser);
    // The opening route rendered before this resolved, so whichever view is on
    // screen was drawn without knowing whether there is a session. Settle it
    // now: a signed-in visitor gets the data it already asked for, and anyone
    // else gets the wall in its place.
    if (currentUser) { releasePending(); loadWatchlist(); }
    else {
      watchSymbols = []; renderWatchStrip();
      wallCurrentView();
    }
    // The initial route renders before this resolves, so a direct load of
    // /pricing would otherwise show no price and "Sign in to upgrade" to
    // someone who is already signed in. Re-render once the answer arrives.
    if (!$('view-pricing').classList.contains('hidden')) renderPricing();
    if (!$('view-analyze').classList.contains('hidden')) syncAnalyzeEmpty();
  }
  function openAuth(mode) {
    authMode = mode;
    showAuthForm();
    $('authTitle').textContent = mode === 'signup' ? 'Create your account' : 'Sign in';
    $('authSubmit').textContent = mode === 'signup' ? 'Create account' : 'Sign in';
    $('authToggleText').textContent = mode === 'signup' ? 'Already have an account?' : 'New to ChartGauge?';
    $('authToggle').textContent = mode === 'signup' ? 'Sign in' : 'Create an account';
    $('authAgeRow').classList.toggle('hidden', mode !== 'signup');
    $('authAge').checked = false;
    $('authErr').classList.add('hidden');
    $('authModal').classList.remove('hidden');
    $('authEmail').focus();
  }
  const closeAuth = () => $('authModal').classList.add('hidden');
  // Accounts from before sign-up asked for age are asked once, here.
  function askAge(on) {
    $('ageModal').classList.toggle('hidden', !on);
    if (on) { $('ageAsk').classList.remove('hidden'); $('ageUnder').classList.add('hidden'); $('ageYes').focus(); }
  }
  $('ageYes').addEventListener('click', async () => {
    try {
      const r = await fetch('/api/auth/adult', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ adult: true }) });
      if (!r.ok) throw new Error((await r.json()).error || 'Could not save that.');
      askAge(false);
    } catch (e) { $('ageErr').textContent = e.message; $('ageErr').classList.remove('hidden'); }
  });
  $('ageNo').addEventListener('click', () => { $('ageAsk').classList.add('hidden'); $('ageUnder').classList.remove('hidden'); });
  $('ageBack').addEventListener('click', () => askAge(true));
  $('ageDelete').addEventListener('click', async () => {
    if (!window.confirm('Delete your account permanently? This cannot be undone.')) return;
    try {
      const r = await fetch('/api/auth/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: 'DELETE' }) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || 'Could not delete the account.');
      location.href = '/';
    } catch (e) { $('ageDelErr').textContent = e.message; $('ageDelErr').classList.remove('hidden'); }
  });
  function ageMissing() {
    $('authErr').textContent = 'You must be 18 or older to create an account. Tick the box to confirm.';
    $('authErr').classList.remove('hidden');
    $('authAge').focus();
  }
  // The modal has two faces: the form, and the note that replaces it once a
  // confirmation link has gone out. Nothing is signed in while the note is up.
  let pendingEmail = '';
  // Everything but the face itself goes away, so each face owns the modal.
  function hideFormChrome() {
    ['authTitle', 'authSub', 'authForm', 'authToggleRow', 'authPending'].forEach(id => $(id).classList.add('hidden'));
  }
  // o.again: the address was already registered but never confirmed, and a
  // new link has just gone out, which is worth saying differently.
  function showPending(email, o) {
    o = o || {};
    pendingEmail = email;
    hideFormChrome();
    $('authPendingTitle').textContent = o.title || 'Confirm your email';
    $('authPendingText').textContent = o.again ? 'This address has not been confirmed yet. We just sent a new link to' : 'We sent a confirmation link to';
    $('authPendingEmail').textContent = email;
    $('authPendingSub').textContent = o.sub != null ? o.sub : 'Open it to finish creating your account. The link works once and expires in 24 hours.';
    $('authPendingStatus').textContent = ''; $('authPendingStatus').className = 'auth-status';
    $('authPendingLinks').classList.add('hidden');
    $('authPending').classList.remove('hidden');
  }
  function showConfirmed() {
    showPending('', { title: 'Email confirmed', sub: 'Your address is confirmed and you are signed in.' });
    $('authPendingText').classList.add('hidden'); $('authPendingEmail').classList.add('hidden');
    $('authPendingIcon').classList.add('hidden'); $('authDoneIcon').classList.remove('hidden');
  }
  function showAuthForm() {
    ['authTitle', 'authSub', 'authForm', 'authToggleRow'].forEach(id => $(id).classList.remove('hidden'));
    $('authPending').classList.add('hidden');
    // Undo what showConfirmed hid, so the next pending face is whole.
    $('authPendingText').classList.remove('hidden'); $('authPendingEmail').classList.remove('hidden');
    $('authPendingIcon').classList.remove('hidden'); $('authDoneIcon').classList.add('hidden');
  }
  // ---- The sign-in code page (/verify) ----
  // The second step of a sign-in has its own page: six boxes, one digit each.
  // The server holds the attempt in a short-lived cookie; this page only
  // collects the digits. Where the visitor was is remembered, and they are
  // taken back there once signed in. States, each with its own look: idle,
  // typing, verifying (a wave across the boxes), error (a shake, red),
  // success (green, box by box) and sent (a new code went out).
  const otpEl = $('otp'), otpBoxes = Array.from(document.querySelectorAll('#otp .otp-box'));
  let codeReturn = '/', codeFresh = false, codeBusy = false;
  const codeValue = () => otpBoxes.map(b => b.value).join('');
  function otpState(st) { otpEl.dataset.state = st; }
  function setBox(b, d) {
    const had = b.value;
    b.value = d; b.dataset.v = d;
    b.classList.toggle('filled', !!d);
    // A digit that just arrived pops in.
    if (d && d !== had && !lessMotion()) { b.classList.remove('pop'); void b.offsetWidth; b.classList.add('pop'); }
  }
  function clearCode() { otpBoxes.forEach(b => { setBox(b, ''); b.classList.remove('pop'); }); }
  function fillCodePage(email) {
    $('authCode').classList.remove('done'); $('codeH').textContent = 'Enter the code';
    $('authCodeEmail').textContent = email || 'your email';
    $('codeSub').classList.toggle('hidden', email === null);
    $('authCodeErr').classList.add('hidden');
    $('authCodeStatus').textContent = ''; $('authCodeStatus').className = 'auth-status';
    clearCode(); otpState('idle');
    $('authCodeSubmit').textContent = 'Sign in';
    window.setTimeout(() => otpBoxes[0].focus(), 80);
  }
  function showCode(email) {
    const here = location.pathname + location.search;
    if (!/^\/verify/.test(location.pathname)) codeReturn = here;
    closeAuth();
    codeFresh = true;
    fillCodePage(email);
    showView('verify');
  }
  // Opened by its address (a reload, a bookmark): ask the server which inbox
  // the code went to. With no sign-in waiting, say so and offer the way back.
  async function loadCodePage() {
    if (codeFresh) { codeFresh = false; return; }
    if (currentUser) return leaveCode();
    fillCodePage('');
    try {
      const r = await fetch('/api/auth/challenge');
      const j = await r.json().catch(() => ({}));
      if (r.ok && j.email) { $('authCodeEmail').textContent = j.email; return; }
    } catch (e) {}
    fillCodePage(null);
    $('authCodeErr').textContent = 'No sign-in is waiting for a code. Start over to get one.';
    $('authCodeErr').classList.remove('hidden');
  }
  // Back to wherever the visitor came from, without leaving this page in the
  // history (Back should not return to a spent code).
  function leaveCode() {
    try { history.replaceState({}, '', codeReturn || '/'); } catch (e) {}
    routeFromPath(true);
  }
  function codeRestart(msg) {
    leaveCode();
    openAuth('login');
    if (msg) { $('authErr').textContent = msg; $('authErr').classList.remove('hidden'); }
  }
  function syncCodeState() { otpState(codeValue().length ? 'typing' : 'idle'); }
  function maybeSubmit() { if (codeValue().length === 6 && !codeBusy) $('authCodeForm').requestSubmit(); }
  // Several digits at once (paste, or the phone's autofill into one box):
  // a whole code fills from the first box, a part from where it landed.
  function spread(digits, from) {
    digits = digits.replace(/\D/g, '');
    if (!digits) return;
    const start = digits.length >= 6 ? 0 : from;
    digits.slice(0, 6 - start).split('').forEach((d, k) => setBox(otpBoxes[start + k], d));
    syncCodeState();
    otpBoxes[Math.min(start + digits.length, 5)].focus();
    maybeSubmit();
  }
  function clearErrorLook() {
    if (otpEl.dataset.state === 'error' || otpEl.dataset.state === 'sent') { $('authCodeErr').classList.add('hidden'); syncCodeState(); }
  }
  otpBoxes.forEach((b, i) => {
    b.addEventListener('focus', () => { try { b.select(); } catch (e) {} });
    b.addEventListener('keydown', (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (/^[0-9]$/.test(e.key)) {
        // Typing replaces whatever the box held, then moves on.
        e.preventDefault(); clearErrorLook();
        setBox(b, e.key); syncCodeState();
        if (i < 5) otpBoxes[i + 1].focus();
        maybeSubmit();
      } else if (e.key === 'Backspace') {
        e.preventDefault(); clearErrorLook();
        if (b.value) setBox(b, '');
        else if (i > 0) { setBox(otpBoxes[i - 1], ''); otpBoxes[i - 1].focus(); }
        syncCodeState();
      } else if (e.key === 'Delete') { e.preventDefault(); setBox(b, ''); syncCodeState(); }
      else if (e.key === 'ArrowLeft' && i > 0) { e.preventDefault(); otpBoxes[i - 1].focus(); }
      else if (e.key === 'ArrowRight' && i < 5) { e.preventDefault(); otpBoxes[i + 1].focus(); }
      else if (e.key.length === 1 && e.key !== ' ') e.preventDefault();   // letters never land
    });
    // Keyboards that do not report keys (many phones), autofill and paste.
    b.addEventListener('input', () => {
      clearErrorLook();
      const prev = b.dataset.v || '';
      let digits = b.value.replace(/\D/g, '');
      if (digits.length > 1 && prev && digits.length === 2) digits = digits.replace(prev, '') || digits.slice(-1);
      if (digits.length > 1) { b.value = prev; spread(digits, i); return; }
      setBox(b, digits); syncCodeState();
      if (digits && i < 5) otpBoxes[i + 1].focus();
      maybeSubmit();
    });
    b.addEventListener('paste', (e) => {
      const t = ((e.clipboardData || window.clipboardData).getData('text') || '').replace(/\D/g, '');
      e.preventDefault(); clearErrorLook();
      if (t) spread(t, i);
    });
  });
  // What happens once the server has handed over a session, whichever door
  // it came through.
  function signedIn(user, event, method) {
    currentUser = user; closeAuth(); renderAcct();
    setAgreed();
    track(event, { method });
    $('watchBtn').classList.remove('hidden'); $('authPass').value = '';
    loadWatchlist();
    // Whatever the wall was standing in front of is now allowed.
    releasePending();
    resumePlan();
  }
  const codeErr = (m) => {
    $('authCodeErr').textContent = m; $('authCodeErr').classList.remove('hidden');
    // Restart the shake even when the same error comes back twice.
    otpState('idle'); void otpEl.offsetWidth; otpState('error');
    // The wrong digits go once the shake has played, ready for another try.
    window.setTimeout(() => { if (otpEl.dataset.state === 'error') { clearCode(); otpBoxes[0].focus(); } }, 650);
  };
  $('authCodeForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (codeBusy) return;
    const code = codeValue();
    if (code.length !== 6) { codeErr('Enter all 6 digits.'); return; }
    codeBusy = true;
    $('authCodeErr').classList.add('hidden'); $('authCodeSubmit').disabled = true;
    otpState('verifying'); $('authCodeSubmit').textContent = 'Checking…';
    let ok = false;
    try {
      const r = await fetch('/api/auth/code', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) });
      const j = await r.json();
      if (!r.ok) {
        if (j.restart) { codeRestart(j.error); return; }
        throw new Error(j.error || 'Something went wrong.');
      }
      ok = true;
      // The boxes go green, fold away into a check mark, and then the visitor
      // is taken into the site: back where they started, or home.
      otpState('success'); $('authCodeSubmit').textContent = 'Signed in';
      const calm = lessMotion();
      await new Promise(r => setTimeout(r, calm ? 150 : 550));
      $('codeH').textContent = 'You\u2019re in';
      $('authCode').classList.add('done');
      announce('Code accepted. You are signed in.');
      await new Promise(r => setTimeout(r, calm ? 700 : 1250));
      signedIn(j.user, 'login', 'code');
      if (/^\/verify/.test(codeReturn || '')) codeReturn = '/';
      leaveCode();
      $('authCode').classList.remove('done'); $('codeH').textContent = 'Enter the code';
    } catch (err) { codeErr(err.message); }
    finally {
      codeBusy = false; $('authCodeSubmit').disabled = false;
      if (!ok) $('authCodeSubmit').textContent = 'Sign in';
    }
  });
  $('authCodeResend').addEventListener('click', async () => {
    $('authCodeResend').disabled = true; $('authCodeErr').classList.add('hidden');
    try {
      const r = await fetch('/api/auth/code/resend', { method: 'POST' });
      const j = await r.json();
      if (!r.ok) {
        if (j.restart) { codeRestart(j.error); return; }
        throw new Error(j.error || 'Could not send a new code. Try again in a minute.');
      }
      status('authCodeStatus', 'New code sent.', true);
      clearCode();
      otpState('idle'); void otpEl.offsetWidth; otpState('sent');
      otpBoxes[0].focus();
    } catch (err) { codeErr(err.message); }
    finally { $('authCodeResend').disabled = false; }
  });
  $('authCodeBack').addEventListener('click', () => codeRestart(''));
  const status = (id, text, ok) => { const el = $(id); el.textContent = text; el.className = 'auth-status' + (ok ? ' ok' : ''); };
  $('authResend').addEventListener('click', async () => {
    $('authResend').disabled = true;
    try {
      const r = await fetch('/api/auth/resend', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: pendingEmail }) });
      const j = await r.json();
      status('authPendingStatus', r.ok ? 'Sent again.' : (j.error || 'Could not send it. Try again in a minute.'), r.ok);
    } catch (e) { status('authPendingStatus', 'Could not send it. Try again in a minute.'); }
    finally { $('authResend').disabled = false; }
  });
  $('authBack').addEventListener('click', () => openAuth('signup'));
  $('authClose').addEventListener('click', closeAuth);
  $('authModal').addEventListener('click', (e) => { if (e.target === $('authModal')) closeAuth(); });
  $('authToggle').addEventListener('click', (e) => { e.preventDefault(); openAuth(authMode === 'signup' ? 'login' : 'signup'); });
  $('authForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = $('authEmail').value.trim(), password = $('authPass').value;
    $('authErr').classList.add('hidden');
    if (authMode === 'signup' && !$('authAge').checked) return ageMissing();
    $('authSubmit').disabled = true;
    try {
      const body = { email, password };
      if (authMode === 'signup') { body.adult = true; body.device = await deviceSignals(); }
      const r = await fetch('/api/auth/' + authMode, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const j = await r.json();
      if (j.pending) {
        // The account exists but its inbox has not confirmed it yet. The
        // link is on its way; the modal turns into the note saying so.
        track(authMode === 'signup' ? 'sign_up_pending' : 'login_unconfirmed', { method: 'password' });
        $('authPass').value = '';
        setAgreed();
        showPending(j.email || email, { again: j.error === 'verify_required' });
        return;
      }
      if (!r.ok) throw new Error(j.error || 'Something went wrong.');
      if (j.code_required) {
        // Password accepted; the session waits on the emailed code.
        $('authPass').value = '';
        setAgreed();
        showCode(j.email || email);
        return;
      }
      signedIn(j.user, authMode === 'signup' ? 'sign_up' : 'login', 'password');
    } catch (err) { $('authErr').textContent = err.message; $('authErr').classList.remove('hidden'); }
    finally { $('authSubmit').disabled = false; }
  });
  async function logout() {
    try { await fetch('/api/auth/logout', { method: 'POST' }); } catch {}
    currentUser = null; affiliateInfo = null; watchSymbols = []; currentStreak = null; renderAcct(); renderAffiliate(); renderWatchStrip(); renderStreakSaver(); renderStreakMail();
    $('watchBtn').classList.add('hidden');
    // Whatever is on screen was drawn for an account. Draw it again for a
    // visitor: the chart loses its reading, the data pages get the wall.
    routeFromPath(true);
  }
  function absorbWatch(j) {
    if (!j) return;
    if (Array.isArray(j.rows)) watchRows = j.rows;
    if (Array.isArray(j.symbols)) watchSymbols = j.symbols;
  }
  async function loadWatchlist() {
    try { absorbWatch(await (await fetch('/api/watchlist')).json()); }
    catch { watchSymbols = []; watchRows = []; }
    renderWatchStrip();
    // showView can run before this resolves — at boot the route is decided
    // while auth is still settling — so the list redraws itself once the
    // symbols actually arrive, instead of sitting on "No stocks saved yet".
    if (currentView === 'watchlist') renderWatchView();
    if (lastData) updateWatchBtn(lastData.symbol);
  }
  function renderWatchStrip() {
    const el = $('watchStrip');
    if (!currentUser || !watchSymbols.length) { el.classList.add('hidden'); el.innerHTML = ''; return; }
    el.classList.remove('hidden');
    el.innerHTML = `<span class="wl-label">★ Watchlist</span>` + watchSymbols.map(s => `<span class="wl-chip" data-s="${esc(s)}">${esc(s)}<span class="x" data-x="${esc(s)}">×</span></span>`).join('');
    el.querySelectorAll('.wl-chip').forEach(c => c.addEventListener('click', (e) => {
      if (e.target.dataset.x) { e.stopPropagation(); toggleWatch(e.target.dataset.x, true); }
      else { $('symbol').value = c.dataset.s; run(c.dataset.s); }
    }));
  }
  function updateWatchBtn(symbol) {
    if (!$('watchBtn')) return;
    const on = currentUser && watchSymbols.includes((symbol || '').toUpperCase());
    $('watchBtn').textContent = on ? '★ Watching' : '☆ Watch';
    $('watchBtn').classList.toggle('on', !!on);
  }
  async function toggleWatch(symbol, forceRemove) {
    if (!currentUser) return openAuth('login');
    symbol = (symbol || '').toUpperCase();
    const remove = forceRemove || watchSymbols.includes(symbol);
    try {
      absorbWatch(await (await fetch('/api/watchlist', { method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol, action: remove ? 'remove' : 'add' }) })).json());
    } catch {}
    renderWatchStrip();
    if (lastData) updateWatchBtn(lastData.symbol);
  }
  $('watchBtn').addEventListener('click', () => { if (lastData) toggleWatch(lastData.symbol); });
  wirePractice();
  wireWatchlist();
  checkAuth();

  // ---- Views (Home / Analyze / Markets / Watchlist) ----
  let currentView = 'home';
  const VIEWS = ['home', 'analyze', 'compare', 'screener', 'markets', 'movers', 'watchlist', 'alerts', 'practice', 'learn', 'settings', 'pricing', 'admin', 'legal', 'verify'];
  const LEGAL_PATHS = ['accuracy', 'terms', 'privacy', 'refunds', 'contact', 'affiliate-terms', 'accessibility', 'security', 'copyright',
    'ai-chart-analysis', 'best-ai-trading-apps', 'chartgauge-vs-trendspider', 'chartgauge-vs-trade-ideas', 'tradingview-alternative'];
  // Each view has a real URL now, so navigation updates the address bar and
  // the back button works. pushUrl is skipped when we are *reacting* to a URL
  // (initial load, popstate) to avoid pushing a duplicate entry.
  function urlForView(name) {
    if (name === 'home') return '/';
    if (name === 'legal') return location.pathname;     // already on /terms, /privacy, ...
    if (name === 'analyze' && lastData && lastData.symbol) return stockPath(lastData.symbol);
    return '/' + name;
  }
  function syncUrl(name, replace) {
    const want = urlForView(name);
    try {
      if (location.pathname === want) return;
      history[replace ? 'replaceState' : 'pushState']({ view: name }, '', want);
    } catch (e) {}
  }

  // The page scrolls inside <body> (html and body are height:100%), so
  // window.scrollTo alone does nothing and a new view opened at the old
  // scroll depth. Reset every scroller it could be.
  function toTop() {
    document.body.scrollTop = 0;
    document.documentElement.scrollTop = 0;
    try { window.scrollTo({ top: 0, left: 0, behavior: "instant" }); } catch (e) { window.scrollTo(0, 0); }
  }
  let viewShownOnce = false;
  function showView(name, opts) {
    if (!VIEWS.includes(name)) name = 'home';
    if (!opts || !opts.fromUrl) syncUrl(name, !!(opts && opts.replace));
    VIEWS.forEach(v => $('view-' + v).classList.toggle('hidden', v !== name));
    currentView = name;
    document.body.dataset.view = name;
    document.querySelectorAll('.drawer-link, .nav-link, .tab-link[data-view]').forEach(l => {
      const on = l.dataset.view === name;
      l.classList.toggle('active', on);
      if (on) l.setAttribute('aria-current', 'page'); else l.removeAttribute('aria-current');
    });
    toTop();
    // After a click (not the first load), say where the reader has arrived:
    // the tab title follows the view, and focus moves to its heading so a
    // screen reader announces it instead of staying silent.
    if (viewShownOnce) {
      const h = $('view-' + name).querySelector('h1, h2');
      if (h) {
        document.title = (name === 'home' ? 'ChartGauge' : h.textContent.trim() + ' | ChartGauge');
        h.setAttribute('tabindex', '-1');
        try { h.focus({ preventScroll: true }); } catch (e) {}
      }
    }
    viewShownOnce = true;
    // The chart panel is a single element shared by the views that show a
    // chart, so it moves to whichever one is on screen. Before the wall check,
    // because the front page draws its chart for everyone.
    mountChart(name);
    revealScan(true);
    if (name === 'home') loadHomeChart();
    if (name === 'verify') loadCodePage();
    // Nothing about the data is rendered, and none of the loaders below run,
    // so there is nothing on the page to uncover.
    if (!isSignedIn() && DATA_VIEWS.indexOf(name) !== -1) { showWall(name); return; }
    hideWall(name);
    if (name === 'markets') { loadMarkets(); loadRanked(); }
    if (name === 'movers') loadMovers();
    if (name === 'settings') { renderSettings(); renderStreakMail(); }
    if (name === 'watchlist') renderWatchView();
    if (name === 'learn') renderLearnGrid();
    if (name === 'compare') { renderCompareChips(); if (compareSymbols.length >= 2 && !$('compareResult').innerHTML) loadCompare(); }
    if (name === 'screener' && !$('screenResult').innerHTML) loadScreen();
    if (name === 'alerts') loadAlerts();
    if (name === 'practice') loadPaper();
    if (name === 'admin') loadAdmin();
    if (name === 'pricing') renderPricing();
    if (name === 'analyze') syncAnalyzeEmpty();
  }
  // The front page's sample (SPY on daily bars) is the one reading a visitor
  // sees in full. Arriving at it on any other candle size would only show the
  // sign-in wall, so a visitor without an account lands on the daily bars.
  function sampleDaily(sym) {
    if (currentUser || String(sym).toUpperCase() !== HOME_SYMBOL || interval === '1day') return;
    interval = '1day'; viewCandles = null; syncIntervalButtons();
  }
  function goAnalyze(sym) { showView('analyze'); if (sym) { $('symbol').value = sym; sampleDaily(sym); run(sym); } }
  document.querySelectorAll('[data-view]:not(body)').forEach(el => el.addEventListener('click', (e) => { e.preventDefault(); showView(el.dataset.view); }));

  // The server renders the lesson into the document so it indexes without
  // JavaScript. Once the app is running it renders the same lesson itself, so
  // drop the static copy rather than showing both.
  (function dropServerRenderedLesson() {
    const el = document.getElementById('ssrLesson');
    if (el && el.parentNode) el.parentNode.removeChild(el);
  })();

  // Open whatever the URL asks for, including a ticker or a single lesson.
  function routeFromPath(replace) {
    const parts = decodeURIComponent(location.pathname).replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
    if (!parts.length) return showView('home', { fromUrl: true, replace });
    if (parts[0] === 'stock' && parts[1]) {
      const segs = parts.slice(1);
      const mode = SLUG_MODE[String(segs[segs.length - 1] || '').toLowerCase()];
      if (mode) { segs.pop(); setStrategy(mode); }
      const sym = segs.join('/').toUpperCase();
      if (!sym) return showView('home', { fromUrl: true, replace });
      showView('analyze', { fromUrl: true, replace });
      $('symbol').value = sym;
      sampleDaily(sym);
      run(sym);
      return;
    }
    if (parts[0] === 'learn' && parts[1]) {
      showView('learn', { fromUrl: true, replace });
      if (typeof openLesson === 'function') openLesson(parts[1].toLowerCase());
      return;
    }
    if (LEGAL_PATHS.includes(parts[0])) return showView('legal', { fromUrl: true, replace });
    showView(VIEWS.includes(parts[0]) ? parts[0] : 'home', { fromUrl: true, replace });
  }
  window.addEventListener('popstate', () => routeFromPath(true));

  // Hero
  $('heroForm').addEventListener('submit', (e) => { e.preventDefault(); const s = $('heroInput').value.trim().toUpperCase(); if (s) goAnalyze(s); });

  // Markets + quotes
  const INDICES = [['SPY', 'S&P 500'], ['QQQ', 'Nasdaq 100'], ['DIA', 'Dow Jones'], ['IWM', 'Russell 2000']];
  const TRENDING = ['AAPL', 'NVDA', 'TSLA', 'MSFT', 'AMZN', 'META', 'GOOGL', 'AMD', 'NFLX', 'COIN', 'PLTR', 'AVGO'];
  const nameOf = {}; TICKERS.forEach(t => nameOf[t[0]] = t[1]); INDICES.forEach(i => nameOf[i[0]] = i[1]);
  async function getQuotes(symbols) {
    try {
      const j = await (await fetch('/api/quotes?symbols=' + encodeURIComponent(symbols.join(',')))).json();
      const qs = j.quotes || [];
      qs.forEach(q => { q.source = j.source; });
      return qs;
    } catch { return []; }
  }
  function quoteCard(q) {
    // No real price yet: a dash, never a zero.
    if (q.price == null) return `<div class="quote-card" data-s="${esc(q.symbol)}"><div class="quote-sym">${esc(q.symbol)}</div><div class="quote-name">${esc(nameOf[q.symbol] || '')}</div><div class="quote-price quote-na">—</div><div class="quote-chg">Price not in yet</div></div>`;
    const up = q.changePct >= 0;
    return `<div class="quote-card" data-s="${esc(q.symbol)}"><div class="quote-sym">${esc(q.symbol)}</div><div class="quote-name">${esc(nameOf[q.symbol] || '')}</div><div class="quote-price">${(+q.price).toFixed(2)}</div><div class="quote-chg ${up ? 'up' : 'down'}">${up ? '▲' : '▼'} ${Math.abs(q.changePct).toFixed(2)}%</div></div>`;
  }
  // Home: live prices on the three starter stocks.
  (async function fillStart() {
    const els = document.querySelectorAll('#homeStart [data-px]');
    if (!els.length) return;
    const qs = await getQuotes([...els].map(e => e.dataset.px));
    els.forEach(e => {
      const q = qs.find(x => x.symbol === e.dataset.px);
      // Prices need an account on the live site: signed out, the line goes.
      if (!q || q.price == null) { e.remove(); return; }
      const up = q.changePct >= 0;
      e.innerHTML = `<b>${(+q.price).toFixed(2)}</b> <span class="${up ? 'up' : 'down'}">${up ? '▲' : '▼'} ${Math.abs(q.changePct).toFixed(2)}%</span>`;
    });
  })();
  function bindQuoteCards(el) { el.querySelectorAll('.quote-card').forEach(c => c.addEventListener('click', () => goAnalyze(c.dataset.s))); }
  let marketsLoaded = false;
  async function loadMarkets() {
    if (marketsLoaded) return;
    const [idx, trend] = await Promise.all([getQuotes(INDICES.map(i => i[0])), getQuotes(TRENDING)]);
    $('indicesGrid').innerHTML = idx.length ? idx.map(quoteCard).join('') : '<div class="quote-loading">Unavailable right now.</div>';
    $('trendingGrid').innerHTML = trend.length ? trend.map(quoteCard).join('') : '<div class="quote-loading">Unavailable right now.</div>';
    bindQuoteCards($('indicesGrid')); bindQuoteCards($('trendingGrid'));
    // Prices arrive per symbol as the minute budget allows. Fill the gaps once.
    const gaps = idx.concat(trend).some(q => q.price == null);
    if (idx.length && !gaps) marketsLoaded = true;
    else if (gaps && !loadMarkets.retried) { loadMarkets.retried = true; setTimeout(() => { if (currentView === 'markets') loadMarkets(); }, 20000); }
  }
  // ---- Ranked panel on the home screen ----
  // The labels are this app\u2019s own score, the same one shown on every chart.
  // The note under it is not decoration: the score was measured over 36,524
  // past setups and did not predict direction, and a panel that headlines
  // "Strong Buy" without that sitting next to it would be the site arguing
  // against itself.
  function rankedCard(r) {
    const up = (r.changePct || 0) >= 0;
    // Coloured by the rating, not by which column it landed in: a Hold that
    // happens to be the weakest of six is still a Hold, and printing its score
    // in red would overstate what the score actually says.
    const tint = r.tone === 'bullish' ? 'good' : r.tone === 'bearish' ? 'bad' : '';
    return `<div class="rk" data-s="${esc(r.symbol)}">`
      + `<div class="rk-top"><span class="rk-sym">${esc(r.symbol)}</span>`
      + `<span class="rk-score ${tint}">${r.score}</span></div>`
      + `<div class="rk-label ${esc(r.tone || 'neutral')}">${esc(r.label || '')}</div>`
      + `<div class="rk-meta"><span class="${up ? 'up' : 'down'}">${up ? '+' : ''}${(r.changePct || 0).toFixed(2)}%</span>`
      + ` <span>\u00b7 ${agreePct(r.agreeing, r.groupCount) != null ? agreePct(r.agreeing, r.groupCount) + '% agreement' : '\u2014'}</span></div>`
      + `</div>`;
  }

  async function loadRanked() {
    return;   // the score lists are gone with direction (Dec 2 2026)
    const body = $('rankedBody'), note = $('rankedNote');
    if (!body) return;
    if (body.dataset.loaded) return;
    body.innerHTML = `<div class="ranked-col">${skelCards(3)}</div><div class="ranked-col">${skelCards(3)}</div>`;
    let d;
    try { d = await (await fetch('/api/ranked')).json(); }
    catch { body.innerHTML = ''; note.textContent = ''; return; }
    if (!d.available) {
      body.innerHTML = `<p class="compare-note">${esc(d.message || 'Unavailable.')}</p>`;
      // Still gathering: come back for it rather than leaving a dead panel.
      if (d.building) setTimeout(() => { delete body.dataset.loaded; loadRanked(); }, 20000);
      return;
    }
    body.dataset.loaded = '1';
    body.innerHTML =
      `<div class="ranked-col"><div class="ranked-h good">Scoring highest</div>`
      + d.strong.map(rankedCard).join('') + `</div>`
      + `<div class="ranked-col"><div class="ranked-h bad">Scoring lowest</div>`
      + d.weak.map(rankedCard).join('') + `</div>`;
    note.innerHTML = `Highest and lowest of ${d.scanned || ''} stocks scanned. `
      + `These are ChartGauge\u2019s own indicator scores, not advice. `
      + `Measured across 36,524 past setups, this score did not predict which way price went next. `
      + `Open any symbol to see the base rate for its own history. Nothing here is a recommendation to buy or sell.`;
    body.querySelectorAll('.rk').forEach(el =>
      el.addEventListener('click', () => goAnalyze(el.dataset.s)));
  }

  // ---- Watchlist ----
  // A saved symbol behaves like a position you have not funded: the price it
  // was added at, how it has done since, and your own stop and target. The
  // chart is the shared panel, moved in here.

  async function renderWatchView() {
    const el = $('watchView');
    if (!currentUser) {
      $('wlChartWrap').classList.add('hidden');
      el.innerHTML = `<div class="view-empty">Sign in to build a watchlist that syncs across your devices.<br><button class="btn btn-primary" id="wvSignin">Sign in</button></div>`;
      $('wvSignin').addEventListener('click', () => openAuth('login'));
      return;
    }
    if (!watchSymbols.length) {
      $('wlChartWrap').classList.add('hidden');
      el.innerHTML = `<div class="view-empty">No stocks saved yet.<br>Analyze a stock and tap <b>☆ Watch</b> to add it here.</div>`;
      return;
    }
    el.innerHTML = `<div class="quote-grid" id="wvGrid">${skelCards(4)}</div>`;
    const q = await getQuotes(watchSymbols);
    const byS = {};
    q.forEach(x => { byS[String(x.symbol).toUpperCase()] = x; });

    $('wvGrid').innerHTML = watchSymbols.map(sym => {
      const r = wlRow(sym) || {};
      const quote = byS[sym];
      const px = quote && Number(quote.price);
      const hasEntry = Number.isFinite(r.entry) && r.entry > 0 && Number.isFinite(px);
      const chg = hasEntry ? ((px - r.entry) / r.entry) * 100 : null;
      const cls = chg == null ? '' : chg > 0 ? 'up' : chg < 0 ? 'down' : '';
      return '<div class="wl-card' + (sym === wlSym ? ' on' : '') + '" data-s="' + esc(sym) + '">'
        + '<div class="wl-card-top"><b>' + esc(sym) + '</b>'
        + ((r.stop || r.target) ? '<span class="wl-flag" title="You have levels set">levels</span>' : '')
        + '</div>'
        + '<div class="wl-card-px">' + (Number.isFinite(px) ? pMoney(px) : '—') + '</div>'
        + '<div class="wl-card-chg ' + cls + '">'
        + (chg == null ? '<span class="muted">no entry recorded</span>'
            : (chg >= 0 ? '+' : '−') + Math.abs(chg).toFixed(2) + '% since entry')
        + '</div></div>';
    }).join('');

    document.querySelectorAll('#wvGrid .wl-card').forEach(c =>
      c.addEventListener('click', () => selectWatch(c.dataset.s)));

    if (!wlSym || !watchSymbols.includes(wlSym)) wlSym = watchSymbols[0];
    selectWatch(wlSym);
  }

  async function selectWatch(sym) {
    sym = String(sym || '').toUpperCase();
    if (!sym) return;
    wlSym = sym;
    $('wlChartWrap').classList.remove('hidden');
    $('wlSym').textContent = sym;
    $('wlName').textContent = '';
    document.querySelectorAll('#wvGrid .wl-card').forEach(c =>
      c.classList.toggle('on', c.dataset.s === sym));
    const r = wlRow(sym) || {};
    $('wlEntry').value = Number.isFinite(r.entry) ? r.entry : '';
    $('wlStop').value = Number.isFinite(r.stop) ? r.stop : '';
    $('wlTarget').value = Number.isFinite(r.target) ? r.target : '';
    // run() is the analyze pipeline, so the chart here is the analyze chart.
    try { await run(sym); } catch (e) {}
    if (lastData && lastData.symbol === sym) {
      $('wlName').textContent = (lastData.name && lastData.name !== sym) ? lastData.name : '';
    }
    await wlRefreshQuote();
    drawChart();
  }

  async function wlRefreshQuote() {
    if (!wlSym) return;
    try {
      const j = await (await fetch('/api/quotes?symbols=' + encodeURIComponent(wlSym))).json();
      const q = (j.quotes || [])[0];
      if (q && q.price != null && Number.isFinite(Number(q.price))) {
        wlQuote = q;
        $('wlLast').textContent = pMoney(q.price);
        const up = Number(q.changePct) >= 0;
        $('wlChg').textContent = (up ? '+' : '') + Number(q.change || 0).toFixed(2)
          + '  (' + (up ? '+' : '') + Number(q.changePct || 0).toFixed(2) + '%)';
        $('wlChg').className = 'chart-chg ' + (up ? 'up' : 'down');
      }
    } catch (e) {}
    wlRenderPl();
  }

  function wlRenderPl() {
    const r = wlRow(wlSym) || {};
    const px = wlQuote && Number(wlQuote.price);
    const el = $('wlPl'), rr = $('wlRr');
    if (!el) return;
    if (!Number.isFinite(r.entry) || !Number.isFinite(px)) {
      el.textContent = '—'; el.className = 'wl-pl-v'; rr.textContent = '';
      return;
    }
    const diff = px - r.entry, pct = (diff / r.entry) * 100;
    el.textContent = (diff >= 0 ? '+' : '−') + pMoney(Math.abs(diff))
      + '  (' + (pct >= 0 ? '+' : '−') + Math.abs(pct).toFixed(2) + '%)';
    el.className = 'wl-pl-v ' + (diff > 0 ? 'up' : diff < 0 ? 'down' : '');
    // Reward against risk, which is the number that decides whether the trade
    // was worth taking at all.
    if (Number.isFinite(r.stop) && Number.isFinite(r.target) && r.stop < r.entry && r.target > r.entry) {
      const risk = r.entry - r.stop, reward = r.target - r.entry;
      rr.textContent = 'Risking ' + pMoney(risk) + ' to make ' + pMoney(reward)
        + ' (' + (reward / risk).toFixed(2) + ':1)';
      rr.className = 'wl-rr muted';
    } else if (Number.isFinite(r.stop) && r.stop >= r.entry) {
      // Easy to do by dragging, and the ratio just vanishing explains nothing.
      rr.textContent = 'Your stop is at or above your entry, so there is no risk to measure.';
      rr.className = 'wl-rr warn';
    } else if (Number.isFinite(r.target) && r.target <= r.entry) {
      rr.textContent = 'Your target is at or below your entry.';
      rr.className = 'wl-rr warn';
    } else { rr.textContent = ''; rr.className = 'wl-rr muted'; }
  }

  // null clears a level. `sym` defaults to the symbol the panel is showing,
  // but a level dragged on the chart belongs to whatever the chart is showing,
  // and those are not always the same: analyzing one watchlisted name while
  // the panel sat on another saved the dragged level onto the panel's symbol.
  async function saveWatchLevels(patch, sym) {
    const symbol = String(sym || wlSym || '').toUpperCase();
    if (!symbol) return;
    try {
      const res = await fetch('/api/watchlist', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(Object.assign({ symbol, action: 'levels' }, patch)),
      });
      const j = await res.json();
      if (j.rows) { watchRows = j.rows; watchSymbols = j.symbols || watchSymbols; }
      wlRenderPl();
      drawChart();
    } catch (e) {}
  }

  function wireWatchlist() {
    if (!$('wlStop')) return;
    const read = (el) => {
      if (el.value === '') return null;                  // cleared
      const n = Number(el.value);
      return Number.isFinite(n) && n > 0 ? n : undefined; // nonsense: ignore
    };
    const bind = (id, key) => $(id).addEventListener('change', () => {
      const v = read($(id));
      if (v === undefined) {
        // Put back what is actually stored. Leaving the typed text sitting
        // there made the box disagree with the level on the chart.
        const cur = wlRow(wlSym);
        $(id).value = (cur && Number.isFinite(cur[key])) ? cur[key] : '';
        return;
      }
      const r = wlRow(wlSym); if (r) r[key] = v;
      saveWatchLevels({ [key]: v });
    });
    bind('wlEntry', 'entry'); bind('wlStop', 'stop'); bind('wlTarget', 'target');
    $('wlFull').addEventListener('click', () => { if (wlSym) goAnalyze(wlSym); });
  }

  // ---- Compare ----
  let compareSymbols = ['NVDA', 'AMD'];
  const CMP_ROWS = ['Market cap', 'Revenue (TTM)', 'P/E', 'PEG', 'Net margin', 'Gross margin', 'ROE', 'Debt / Equity', 'Dividend yield', 'Beta'];
  function renderCompareChips() {
    $('compareChips').innerHTML = compareSymbols.map(s => `<span class="wl-chip" data-s="${esc(s)}">${esc(s)}<span class="x" data-x="${esc(s)}">×</span></span>`).join('');
    $('compareChips').querySelectorAll('.wl-chip .x').forEach(x => x.addEventListener('click', () => {
      compareSymbols = compareSymbols.filter(s => s !== x.dataset.x);
      renderCompareChips(); loadCompare();
    }));
  }
  $('compareForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const s = $('compareInput').value.trim().toUpperCase().replace(/[^A-Z0-9.\-\/]/g, '');
    $('compareInput').value = '';
    if (s && !compareSymbols.includes(s) && compareSymbols.length < 4) { compareSymbols.push(s); renderCompareChips(); loadCompare(); }
  });
  function ctRow(label, cells, isHtml) {
    return `<tr><td class="ct-label">${esc(label)}</td>` + cells.map(c => `<td>${isHtml ? c : esc(c)}</td>`).join('') + '</tr>';
  }
  async function loadCompare() {
    if (compareSymbols.length < 2) { $('compareResult').innerHTML = `<p class="compare-note">Add at least two stocks to compare.</p>`; return; }
    $('compareResult').innerHTML = skelLines(5);
    let data;
    try { data = await (await fetch('/api/compare?symbols=' + encodeURIComponent(compareSymbols.join(',')))).json(); } catch { $('compareResult').innerHTML = `<p class="compare-note">Couldn’t load comparison.</p>`; return; }
    if (isProGate(data)) { $('compareResult').innerHTML = proGateHtml(data); return; }
    const rows = (data.compare || []).filter(r => !r.error);
    if (rows.length < 2) { $('compareResult').innerHTML = `<p class="compare-note">Couldn’t load enough data. Check the symbols.</p>`; return; }
    let html = `<div class="compare-scroll"><table class="compare-table"><thead><tr><th></th>` +
      rows.map(r => `<th data-s="${esc(r.symbol)}">${esc(r.symbol)}<span class="ct-name">${esc(r.name || '')}</span></th>`).join('') + `</tr></thead><tbody>`;
    html += ctRow('Price', rows.map(r => '$' + (+r.price).toFixed(2)));
    html += ctRow('Change', rows.map(r => `<span class="${r.changePct >= 0 ? 'up' : 'down'}">${r.changePct >= 0 ? '+' : ''}${r.changePct.toFixed(2)}%</span>`), true);
    html += '';

    html += ctRow('Risk', rows.map(r => esc(r.rating.risk || '—')));
    if (data.hasFundamentals) CMP_ROWS.forEach(label => html += ctRow(label, rows.map(r => r.metrics ? (r.metrics[label] || '—') : '—')));
    html += `</tbody></table></div>`;
    if (!data.hasFundamentals) html += `<p class="compare-note">Valuation, margin and debt rows aren’t available right now.</p>`;
    $('compareResult').innerHTML = html;
    $('compareResult').querySelectorAll('thead th[data-s]').forEach(th => th.addEventListener('click', () => goAnalyze(th.dataset.s)));
  }

  // ---- Screener ----
  // The server sends the whole list once. Filtering and sorting happen here,
  // so each change shows at once without another round trip.
  let screenRows = null, screenMeta = {}, screenTries = 0, screenTimer = null;
  const screenSort = { k: 'marketCap', dir: -1 };
  const SC_COLS = [
    { k: 'symbol', t: 'Stock' },
    { k: 'sector', t: 'Sector', cls: 'sc-sec' },
    { k: 'marketCap', t: 'Market value', num: true, cls: 'sc-mcap' },
    { k: 'price', t: 'Price', num: true },
    { k: 'changePct', t: 'Today', num: true },
  ];
  const fmtCap = (v) => v == null ? '—' : v >= 1e12 ? '$' + (v / 1e12).toFixed(2) + 'T' : '$' + Math.round(v / 1e9) + 'B';
  function screenFiltered() {
    const sec = $('scSector').value, cap = $('scCap').value;
    const lo = parseFloat($('scPriceMin').value), hi = parseFloat($('scPriceMax').value);
    return screenRows.filter(r => (!sec || r.sector === sec) && (!cap || r.cap === cap)
      && (!(lo > 0) || (r.price != null && r.price >= lo))
      && (!(hi > 0) || (r.price != null && r.price <= hi)));
  }
  function screenRow(x) {
    const has = x.price != null, up = (x.changePct || 0) >= 0;
    const chg = has ? `<td class="num ${up ? 'up' : 'down'}">${up ? '+' : '−'}${Math.abs(x.changePct || 0).toFixed(2)}%</td>` : `<td class="num sc-na">—</td>`;
    return `<tr data-s="${esc(x.symbol)}" tabindex="0"><td><span class="sc-sym">${esc(x.symbol)}</span><span class="sc-name">${esc(x.name || '')}</span></td>`
      + `<td class="sc-sec">${esc(x.sector || '')}</td><td class="num sc-mcap">${fmtCap(x.marketCap)}</td>`
      + `<td class="num">${has ? '$' + (+x.price).toFixed(2) : '<span class="sc-na">—</span>'}</td>${chg}</tr>`;
  }
  function drawScreen() {
    const rows = screenFiltered(), { k, dir } = screenSort;
    const text = !SC_COLS.find(c => c.k === k).num;
    // A missing value sorts last whichever way the column runs.
    rows.sort((a, b) => {
      const x = a[k], y = b[k];
      if (x == null || y == null) return (x == null) - (y == null);
      return (text ? String(x).localeCompare(String(y)) : x - y) * dir;
    });
    const filtered = $('scSector').value || $('scCap').value || $('scPriceMin').value || $('scPriceMax').value;
    $('scClear').classList.toggle('hidden', !filtered);
    const head = SC_COLS.map(c => {
      const on = c.k === k;
      return `<th class="${c.num ? 'num' : ''} ${c.cls || ''}" aria-sort="${on ? (dir > 0 ? 'ascending' : 'descending') : 'none'}"><button type="button" data-k="${c.k}">${c.t}<span class="sc-arr">${on ? (dir > 0 ? '↑' : '↓') : ''}</span></button></th>`;
    }).join('');
    const body = rows.length ? rows.map(screenRow).join('')
      : `<tr><td colspan="${SC_COLS.length}" class="sc-empty">No stocks match these filters.</td></tr>`;
    const m = screenMeta;
    const note = m.demo ? 'These are demo prices, generated for testing. They are not real.'
      : m.pending ? `Still fetching prices for ${m.pending} of ${m.universe}. They fill in on their own.`
      : 'Prices refresh every few minutes. This is a fixed list of large US stocks, not the whole market.';
    $('screenResult').innerHTML = `<div class="sc-count">${filtered ? `${rows.length} of ${screenRows.length}` : screenRows.length} stocks</div>`
      + `<div class="sc-wrap"><table class="sc-table"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`
      + `<p class="compare-note">${note}</p>`;
    $('screenResult').querySelectorAll('thead button').forEach(btn => btn.addEventListener('click', () => {
      const c = SC_COLS.find(x => x.k === btn.dataset.k);
      if (screenSort.k === c.k) screenSort.dir = -screenSort.dir;
      else { screenSort.k = c.k; screenSort.dir = c.num ? -1 : 1; }
      drawScreen();
    }));
    $('screenResult').querySelectorAll('tbody tr[data-s]').forEach(tr => {
      tr.addEventListener('click', () => goAnalyze(tr.dataset.s));
      tr.addEventListener('keydown', (e) => { if (e.key === 'Enter') goAnalyze(tr.dataset.s); });
    });
  }
  async function loadScreen(quiet) {
    clearTimeout(screenTimer);
    if (!quiet) { screenTries = 0; if (!screenRows) $('screenResult').innerHTML = skelRows(10); }
    let d;
    try { d = await (await fetch('/api/screen')).json(); }
    catch { if (!screenRows) $('screenResult').innerHTML = `<p class="compare-note">Couldn’t load the screener.</p>`; return; }
    if (isProGate(d)) { $('screenResult').innerHTML = proGateHtml(d); return; }
    if (!d.available) { $('screenResult').innerHTML = `<p class="compare-note">${esc(d.message || 'Screener unavailable.')}</p>`; return; }
    screenRows = d.results;
    screenMeta = { demo: d.demo, pending: d.pending, universe: d.universe };
    drawScreen();
    // Prices arrive a few names at a time. Ask again while some are missing
    // and the page is still open.
    if (d.pending && screenTries++ < 8) screenTimer = setTimeout(() => { if (currentView === 'screener') loadScreen(true); }, 15000);
  }
  ['scSector', 'scCap'].forEach(id => $(id).addEventListener('change', () => { if (screenRows) drawScreen(); }));
  ['scPriceMin', 'scPriceMax'].forEach(id => $(id).addEventListener('input', () => { if (screenRows) drawScreen(); }));
  $('screenForm').addEventListener('reset', () => setTimeout(() => { if (screenRows) drawScreen(); }, 0));
  $('screenForm').addEventListener('submit', (e) => e.preventDefault());

  // ---- Price alerts ----
  let lastAlertCount = 0;
  function updateAlertBadge(n) {
    lastAlertCount = n;
    const b = $('alertBadge');            // only exists while the menu is built
    if (!b) return;
    if (n > 0) { b.textContent = n; b.classList.remove('hidden'); } else b.classList.add('hidden');
  }
  async function loadAlerts() {
    if (!currentUser) { $('alertList').innerHTML = `<div class="view-empty">Sign in to create price alerts that watch your stocks for you.<br><button class="btn btn-primary" id="alSignin">Sign in</button></div>`; $('alSignin').addEventListener('click', () => openAuth('login')); return; }
    $('alertList').innerHTML = skelLines(3);
    let d; try { d = await (await fetch('/api/alerts')).json(); } catch { $('alertList').innerHTML = `<p class="compare-note">Couldn’t load alerts.</p>`; return; }
    const alerts = d.alerts || [];
    updateAlertBadge(alerts.filter(a => a.triggered).length);
    if (!alerts.length) { $('alertList').innerHTML = `<div class="view-empty">No alerts yet. Add one above, for example <b>AAPL rises above 250</b>.</div>`; return; }
    $('alertList').innerHTML = alerts.map(a => {
      const hit = !!a.triggered;
      return `<div class="alert-item ${hit ? 'triggered' : ''}"><span class="alert-sym" data-s="${esc(a.symbol)}">${esc(a.symbol)}</span><span class="alert-cond">${a.direction === 'above' ? 'rises above' : 'falls below'} <b>$${(+a.target).toFixed(2)}</b></span><span class="alert-now">${a.price != null ? 'now $' + (+a.price).toFixed(2) : ''}</span><span class="spacer"></span><span class="alert-status ${hit ? 'hit' : 'active'}">${hit ? '✓ Triggered' : 'Active'}</span><button class="alert-del" data-id="${esc(a.id)}" title="Delete">×</button></div>`;
    }).join('');
    $('alertList').querySelectorAll('.alert-sym').forEach(s => s.addEventListener('click', () => goAnalyze(s.dataset.s)));
    $('alertList').querySelectorAll('.alert-del').forEach(b => { b.setAttribute('aria-label', 'Delete alert'); b.addEventListener('click', async () => {
      try {
        const r = await fetch('/api/alerts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'remove', id: b.dataset.id }) });
        $('alMsg').textContent = r.ok ? 'Alert deleted.' : 'Could not delete that alert. Try again.';
      } catch (err) { $('alMsg').textContent = 'Could not reach the server. Try again.'; }
      loadAlerts();
    }); });
  }
  $('alertForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!currentUser) return openAuth('login');
    const symbol = $('alSymbol').value.trim().toUpperCase().replace(/[^A-Z0-9.\-\/]/g, ''), direction = $('alDir').value, target = +$('alTarget').value;
    const say = (m) => { $('alMsg').textContent = m; };
    if (!symbol) return say('Enter a stock or pair, for example AAPL or BTC/USD.');
    if (!(target > 0)) return say('Enter a target price above 0.');
    try {
      const r = await fetch('/api/alerts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ symbol, direction, target }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || j.error) return say(j.message || j.error || 'Could not add that alert. Try again.');
      say(`Alert set: ${symbol} ${direction === 'above' ? 'rises above' : 'falls below'} $${target.toFixed(2)}.`);
    } catch (err) { return say('Could not reach the server. Check your connection and try again.'); }
    $('alSymbol').value = ''; $('alTarget').value = '';
    loadAlerts();
  });

  // ---- Pricing / Stripe billing ----
  // Every period is shown with what it costs per month, so a yearly price can
  // be compared with a weekly one without doing arithmetic in your head.
  const money = (cents, cur) => {
    try {
      return new Intl.NumberFormat(undefined, { style: 'currency', currency: (cur || 'usd').toUpperCase(),
        minimumFractionDigits: cents % 100 === 0 ? 0 : 2 }).format(cents / 100);
    } catch (e) { return '$' + (cents / 100).toFixed(2); }
  };
  const PERIOD_MONTHS = { week: 12 / 52, month: 1, year: 12 };
  function perMonth(p) {
    const months = (PERIOD_MONTHS[p.interval] || 1) * (p.intervalCount || 1);
    return months ? p.amount / months : null;
  }
  // Each billing period is its own card, sitting beside Free in one row, so
  // the four are read as four choices rather than as options nested inside a
  // fifth thing. Someone already on Pro sees a single Pro card instead.
  const INTERVAL_WORD = { week: 'per week', month: 'per month', year: 'per year' };
  // The day charging begins, for "from <date>" phrasing.
  const launchDateAfter = () => launch.until
    ? new Date(launch.until).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' })
    : '';
  // What the daily allowance becomes once the launch period ends. The server
  // reports null while everything is open, so this cannot be read from limits.
  const AI_FALLBACK_N = 3;
  const PRICING_LEAD_AFTER = 'Every chart comes with a stop, a target and the reason, in plain English. The chart is open to anyone; every indicator, the stop-loss and take-profit levels and the measured base rate are free with an account. Pro starts with a written report on every call, so you understand the reasoning behind it, not just the levels. It also adds tighter price ranges, the screener and side-by-side compare, and more take-profit levels.';
  // The front page's two-plan summary: the allowance and the prices come
  // from the server, so the page never quotes a number Stripe disagrees with.
  function renderHomePlans() {
    if (!$('homePlans')) return;
    $('homeAiN').textContent = limits.aiPerDay || AI_FALLBACK_N;
    $('homeWatchN').textContent = limits.watchMax || 10;
    $('homeAlertN').textContent = limits.alertMax || 3;
    // Monthly and yearly only here: a week is shorter than the 20 trading
    // days a call is graded over. The weekly plan stays on the Plans page.
    const order = [['monthly', 'a month'], ['yearly', 'a year']]
      .filter(([k]) => billingPlans && billingPlans[k] && billingPlans[k].amount != null);
    if (order.length) {
      const [k0, w0] = order[0], p0 = billingPlans[k0];
      $('homeProPrice').innerHTML = `${esc(money(p0.amount, p0.currency))}<small> ${w0}</small>`;
      const others = order.slice(1).map(([k, w]) => `${money(billingPlans[k].amount, billingPlans[k].currency)} ${w}`);
      $('homeTrial').textContent = [others.length ? 'Or ' + others.join(', or ') + '.' : '',
        trialDays > 0 ? `Try it free for ${trialDays} days first.` : '',
        'Full refund within 14 days of any charge.'].filter(Boolean).join(' ');
    }
    const signedIn = !!currentUser;
    $('homeEndCta').textContent = signedIn ? 'Analyze a stock' : 'Get a free reading';
  }
  if ($('homeEndCta')) $('homeEndCta').addEventListener('click', () => currentUser ? showView('analyze') : openAuth('signup'));
  let proPeriod = '';
  // "See Pro" opens Pricing on the monthly plan (Dec 3 2026). Capture phase,
  // so the period is set before the link's own handler renders the page.
  document.addEventListener('click', (e) => { const a = e.target.closest('[data-pro-period]'); if (a) proPeriod = a.dataset.proPeriod; }, true);
  function renderPricing() {
    const paused = !!(currentUser && currentUser.pause_from && Date.now() >= currentUser.pause_from && (!currentUser.pause_until || Date.now() < currentUser.pause_until));
    const pro = !!(currentUser && (currentUser.plan === 'pro' || paused));
    const li = (arr) => arr.map(([t, on]) => `<li class="${on ? '' : 'off'}">${esc(t)}</li>`).join('');
    const aiN = limits.aiPerDay || AI_FALLBACK_N;
    const freeList = [
      ['Charts and every indicator', 1],
      ['Buy, Hold or Sell and the price range', 1],
      ['One full trade plan a day', 1],
      [launch.free ? 'Written reports' : `${aiN} written reports a day`, 1],
      [`Watchlist and ${limits.alertMax || 3} price alerts`, 1],
      ['Every lesson and Practice', 1],
    ];
    const proList = [
      ['Stop, targets and their odds on every stock', 1],
      ['Stop and target alerts in one tap', 1],
      ['Tighter price ranges, down to 50%', 1],
      ['Unlimited written reports', 1],
      ['Screener and compare', 1],
      ['More take-profit levels', 1],
    ];
    const periods = [['weekly', 'Weekly'], ['monthly', 'Monthly'], ['yearly', 'Yearly']].filter(([k]) => billingPlans && billingPlans[k]);
    // Cheapest per month gets the tag, computed rather than hardcoded.
    const priced = periods.map(([k]) => billingPlans[k]).filter(p => p && p.amount != null);
    const best = priced.length ? Math.min(...priced.map(perMonth)) : null;

    const freeCard = `<div class="plan-card"><div class="plan-name">Free</div><div class="plan-price">$0</div>`
      + `<ul class="plan-list">${li(freeList)}</ul>`
      + `${pro ? '' : '<div class="plan-current">Your current plan</div>'}</div>`;

    let proCards;
    if (pro) {
      proCards = `<div class="plan-card pro period"><div class="plan-name">Pro</div>`
        + `<div class="plan-price">${paused ? 'Paused' : 'Active'}</div>`
        + `<div class="period-sub">${paused ? (currentUser.pause_until ? `Pro and billing start again on ${esc(dayFmt(currentUser.pause_until))}.` : 'Paused.') : 'Thank you for supporting ChartGauge.'}</div>`
        + `<button class="btn btn-ghost btn-block" id="manageBtn">Manage subscription</button>`
        + (currentUser.hasSub ? `<button class="btn btn-ghost btn-block plan-cancel" id="cancelNow">Cancel subscription</button>` : '')
        + `</div>`;
    } else if (periods.length) {
      // One Pro card (Dec 3 2026); the billing period is a switch on it.
      if (!periods.some(([k]) => k === proPeriod)) proPeriod = (periods.find(([k]) => k === 'yearly') || periods[0])[0];
      const p = billingPlans[proPeriod];
      const amount = (p && p.amount != null) ? money(p.amount, p.currency) : 'Pro';
      const word = (p && p.amount != null) ? (INTERVAL_WORD[p.interval] || '') : 'billed via Stripe';
      const pm = (p && p.amount != null) ? perMonth(p) : null;
      const sub = (pm != null && !(p.interval === 'month' && (p.intervalCount || 1) === 1)) ? `${esc(money(Math.round(pm), p.currency))} per month` : '';
      const bestK = priced.length > 1 ? periods.find(([k]) => billingPlans[k] && billingPlans[k].amount != null && perMonth(billingPlans[k]) <= best + 0.5) : null;
      const sw = periods.length > 1 ? `<div class="seg plan-seg" role="group" aria-label="Billing period">` + periods.map(([k, label]) =>
        `<button type="button" class="seg-btn${k === proPeriod ? ' active' : ''}" data-period="${k}" aria-pressed="${k === proPeriod}">${esc(label)}${bestK && bestK[0] === k ? ' <span class="pb-best">best value</span>' : ''}</button>`).join('') + `</div>` : '';
      const trial = trialDays > 0 ? `<div class="period-trial">${trialDays} days free${trialFirstOnly ? ' on your first subscription' : ''}, then ${esc(amount)} ${esc(word)}</div>` : '';
      proCards = `<div class="plan-card pro period"><div class="plan-name">Pro</div>` + sw
        + `<div class="plan-price">${esc(amount)}<small>${esc(word)}</small></div>`
        + `<div class="period-sub">${sub}</div>` + trial
        + `<div class="plan-plus">Everything in Free, plus:</div><ul class="plan-list">${li(proList)}</ul>`
        + `<button class="btn btn-ai btn-block plan-btn" data-plan="${proPeriod}">${trialDays > 0 ? `Start ${trialDays}-day free trial` : currentUser ? 'Subscribe' : 'Sign in to subscribe'}</button>`
        + `<p class="plan-refund">Full refund within 14 days of any charge. <a href="/refunds">Refund terms</a></p></div>`;
    } else {
      proCards = `<div class="plan-card pro period"><div class="plan-name">Pro</div>`
        + `<div class="plan-price">Pro <small>billed via Stripe</small></div>`
        + `<div class="period-sub">Billing isn\u2019t set up yet.</div></div>`;
    }

    // During the launch period the page has to be explicit: everything below
    // is open to everyone right now, and exactly what changes, and when.
    $('pricingLead').innerHTML = launch.free
      ? `<strong>Everything is free through ${esc(launchDate())}.</strong>`
      : '';
    $('pricingBody').innerHTML = freeCard + proCards;
    // Two cards (a Pro subscriber, or billing not configured) should not sit in
    // a four-column grid leaving two empty tracks.
    $('pricingBody').style.setProperty('--cards', String($('pricingBody').children.length || 1));
    if ($('manageBtn')) $('manageBtn').addEventListener('click', () => openManage());
    if ($('cancelNow')) $('cancelNow').addEventListener('click', e => cancelNow(e.currentTarget, paused));
    if ($('subManage') && !pro) $('subManage').remove();
    // Signed out, the same button opens the sign-in modal rather than checkout.
    $('pricingBody').querySelectorAll('.plan-seg .seg-btn').forEach(b => b.addEventListener('click', () => { proPeriod = b.dataset.period; renderPricing(); }));
    $('pricingBody').querySelectorAll('.plan-btn').forEach(b => b.addEventListener('click',
      () => { if (currentUser) return startCheckout(b.dataset.plan, b); rememberPlan(b.dataset.plan); openAuth('signup'); }));
  }
  // A plan picked while signed out is remembered (half an hour, this browser)
  // and checkout resumes once the account exists, even after the trip to the
  // confirmation email.
  function rememberPlan(plan) { try { localStorage.setItem('chartgauge_pending_plan', JSON.stringify({ plan, at: Date.now() })); } catch (e) {} }
  function resumePlan() {
    let p = null;
    try { p = JSON.parse(localStorage.getItem('chartgauge_pending_plan') || 'null'); localStorage.removeItem('chartgauge_pending_plan'); } catch (e) {}
    if (p && p.plan && Date.now() - p.at < 30 * 60000 && currentUser) startCheckout(p.plan);
  }
  // ---- Device check for the free trial (see trialguard.js on the server) ----
  // A random id kept in local storage, and a fingerprint: a hash of what this
  // browser reports about itself (screen, time zone, languages, GPU, how it
  // draws a short test image). Only the hash leaves the page.
  async function deviceSignals() {
    const out = { wd: navigator.webdriver === true };
    try {
      let dl = localStorage.getItem('cg_dl');
      if (!dl) { dl = (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2) + Date.now()); localStorage.setItem('cg_dl', dl); }
      out.dl = dl;
    } catch (e) {}
    try {
      const parts = [navigator.userAgent, (navigator.languages || []).join(','), navigator.platform, navigator.hardwareConcurrency, navigator.deviceMemory,
        screen.width + 'x' + screen.height + 'x' + screen.colorDepth, window.devicePixelRatio, navigator.maxTouchPoints,
        (Intl.DateTimeFormat().resolvedOptions() || {}).timeZone, new Date().getTimezoneOffset()];
      try {
        const c = document.createElement('canvas'); c.width = 220; c.height = 40;
        const x = c.getContext('2d');
        x.textBaseline = 'top'; x.font = '15px Arial'; x.fillStyle = '#f60'; x.fillRect(100, 1, 62, 20);
        x.fillStyle = '#069'; x.fillText('ChartGauge \u2696 1.5\u00d7ATR', 2, 15);
        x.fillStyle = 'rgba(102,204,0,.7)'; x.fillText('ChartGauge \u2696 1.5\u00d7ATR', 4, 17);
        parts.push(c.toDataURL());
      } catch (e) {}
      try {
        const g = document.createElement('canvas').getContext('webgl');
        const ext = g && g.getExtension('WEBGL_debug_renderer_info');
        if (ext) parts.push(g.getParameter(ext.UNMASKED_VENDOR_WEBGL), g.getParameter(ext.UNMASKED_RENDERER_WEBGL));
      } catch (e) {}
      const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(parts.join('|')));
      out.fp = [...new Uint8Array(buf)].map(v => v.toString(16).padStart(2, '0')).join('');
    } catch (e) {}
    return out;
  }
  async function startCheckout(plan, b) {
    if (b) { b.disabled = true; b.textContent = 'Redirecting…'; }
    track('begin_checkout', { plan });
    try {
      const device = await deviceSignals();
      const j = await (await fetch('/api/billing/checkout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ plan, device }) })).json();
      if (j.url) {
        // No trial for this account: said before the card form, not after.
        if (j.trialWithheld && !confirm((j.notice || 'A free trial isn\u2019t available for this account.') + '\n\nContinue to checkout?')) { renderPricing(); return; }
        location.href = j.url; return;
      }
      alert(j.error || 'Could not start checkout.');
    } catch (e) { alert('Could not start checkout.'); }
    renderPricing();
  }
  async function openPortal(b) {
    b = b || $('manageBtn'); const was = b ? b.textContent : '';
    if (b) { b.disabled = true; b.textContent = 'Opening…'; }
    try { const j = await (await fetch('/api/billing/portal', { method: 'POST' })).json(); if (j.url) { location.href = j.url; return; } alert(j.error || 'Could not open the billing portal.'); } catch (e) { alert('Could not open the billing portal.'); }
    if (b) { b.disabled = false; b.textContent = was; }
  }
  function dayFmt(ms) { return new Date(ms).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' }); }
  // Manage subscription: pause, switch plan, or cancel, all on one panel.
  // Cancel is a plain button beside the others with one neutral confirm;
  // nothing has to be declined to reach it.
  async function openManage(note) {
    let box = $('subManage');
    if (!box) { box = document.createElement('section'); box.id = 'subManage'; box.className = 'sub-manage'; $('pricingBody').after(box); }
    box.innerHTML = skelLines(4);
    let d; try { d = await (await fetch('/api/billing/manage')).json(); } catch (e) { d = { error: 'Could not load your subscription.' }; }
    if (d.error || d.none) {
      box.innerHTML = `<p class="sub-note">${esc(d.error || 'No active subscription found on this account.')}</p>`
        + (d.portal || d.error ? `<button class="btn btn-ghost" id="smPortal">Billing portal</button>` : '');
      if ($('smPortal')) $('smPortal').addEventListener('click', e => openPortal(e.currentTarget));
      return;
    }
    const label = { weekly: 'Weekly', monthly: 'Monthly', yearly: 'Yearly' }[d.plan] || '';
    let status;
    if (d.paused) status = `Paused. ${d.paused.from > Date.now() ? `Pro stays on until ${dayFmt(d.paused.from)}, then pauses.` : ''} Nothing is charged while paused${d.paused.until ? `; Pro and billing (${esc(d.price)} ${esc(d.every)}) start again on ${dayFmt(d.paused.until)}` : ''}.`;
    else if (d.canceling) status = `Canceled. You keep Pro until ${dayFmt(d.trialEnd || d.periodEnd)}, and nothing more will be charged.`;
    else if (d.trialing) status = `Free trial until ${dayFmt(d.trialEnd)}, then ${esc(d.price)} ${esc(d.every)}.`;
    else status = `${esc(d.price)} ${esc(d.every)}. Renews on ${dayFmt(d.periodEnd)}.`;
    if (d.status === 'past_due') status += ' The last payment failed: update your card in the billing portal.';
    const unit = (n) => `${n} ${d.pauseUnit}${n > 1 ? 's' : ''}`;
    let html = `<h2 class="sub-h">Your subscription${label ? ` · ${label}` : ''}</h2><p class="sub-status">${status}</p>`;
    if (note) html += `<p class="sub-ok" role="status">${esc(note)}</p>`;
    // Cancel comes first, one tap, before any alternative is offered.
    if (!d.canceling) html += `<div class="sub-row"><button class="btn btn-ghost" data-act="cancel">Cancel subscription</button></div>`
      + `<p class="sub-opt-p">${d.trialing ? 'Cancel before the trial ends and nothing is charged. ' : ''}You keep Pro until ${dayFmt(d.trialEnd || d.periodEnd)}. Full refund within 14 days of any charge.</p>`;
    if (d.paused) html += `<div class="sub-row"><button class="btn btn-ai" data-act="resume">Resume now</button></div>`;
    if (d.canceling) html += `<div class="sub-row"><button class="btn btn-ai" data-act="keep">Keep Pro</button></div>`;
    if (d.pauseSteps && d.pauseSteps.length) {
      html += `<div class="sub-opt"><div class="sub-opt-h">Take a break</div><p class="sub-opt-p">Pause instead of canceling. You keep Pro until ${dayFmt(d.periodEnd)}, then nothing is charged until the pause ends. Your watchlist, alerts and streak stay as they are.</p><div class="sub-row">`
        + d.pauseSteps.map(n => `<button class="btn btn-ghost" data-act="pause" data-n="${n}">Pause ${unit(n)}</button>`).join('') + `</div></div>`;
    }
    if (d.switchTo && d.switchTo.length) {
      html += `<div class="sub-opt"><div class="sub-opt-h">Switch plan</div><p class="sub-opt-p">${d.trialing ? 'Your trial carries on; the new price applies when it ends.' : 'The new plan starts today. Unused time on your current plan is credited toward it.'}</p><div class="sub-row">`
        + d.switchTo.map(o => `<button class="btn btn-ghost" data-act="switch" data-plan="${esc(o.plan)}">${esc(o.label)}: ${esc(o.price)} ${esc(o.every)}${o.savePct > 0 ? ` (save ${o.savePct}%)` : ''}</button>`).join('') + `</div></div>`;
    }
    html += `<div class="sub-row sub-foot"><button class="btn btn-ghost" id="smPortal">Card and invoices</button></div>`;
    box.innerHTML = html;
    $('smPortal').addEventListener('click', e => openPortal(e.currentTarget));
    box.querySelectorAll('[data-act]').forEach(b => b.addEventListener('click', () => subAction(b, d)));
    if (!note) box.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  // One tap. Canceling keeps Pro to the end of the trial or paid period and
  // can be undone with Keep Pro, so it needs no confirm. The exception is a
  // pause already under way, where canceling ends it at once.
  async function cancelNow(b, pausedNow) {
    if (pausedNow && !confirm('Cancel your subscription? It ends now and nothing more will be charged.')) return;
    const was = b.textContent; b.disabled = true; b.textContent = 'Canceling\u2026';
    let j; try { j = await (await fetch('/api/billing/cancel', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json(); } catch (e) { j = { error: 'Could not reach the server. Nothing was changed.' }; }
    if (j.error) { alert(j.error); b.disabled = false; b.textContent = was; return; }
    track('subscription_cancel', {});
    await checkAuth(); renderPricing();
    if ($('manageBtn')) openManage(j.message); else alert(j.message);
  }
  async function subAction(b, d) {
    const act = b.dataset.act;
    let ask = '';
    if (act === 'cancel' && d.paused && d.paused.from <= Date.now()) ask = 'Cancel your subscription? It ends now and nothing more will be charged.';
    if (act === 'pause') ask = `Pause for ${b.dataset.n} ${d.pauseUnit}${b.dataset.n > 1 ? 's' : ''}? You keep Pro until ${dayFmt(d.periodEnd)}.`;
    if (act === 'switch') ask = `Switch to ${b.textContent}?` + (d.trialing ? '' : ' The difference is charged to your card today.');
    if (act === 'resume' && d.paused && d.paused.from <= Date.now()) ask = `Resume now? ${d.price} is charged today and Pro comes back straight away.`;
    if (ask && !confirm(ask)) return;
    const box = $('subManage');
    box.querySelectorAll('button').forEach(x => x.disabled = true);
    const body = act === 'pause' ? { periods: Number(b.dataset.n) } : act === 'switch' ? { plan: b.dataset.plan } : {};
    let j; try { j = await (await fetch('/api/billing/' + act, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json(); } catch (e) { j = { error: 'Could not reach the server. Nothing was changed.' }; }
    if (j.error) { alert(j.error); box.querySelectorAll('button').forEach(x => x.disabled = false); return; }
    if (act === 'cancel') track('subscription_cancel', {});
    await checkAuth();
    renderPricing();
    if ($('manageBtn')) openManage(j.message); else alert(j.message);
  }

  // ---- Admin dashboard ----
  // Held outside loadAdmin so the result of a plan change survives the table
  // refresh that follows it — otherwise the answer is wiped by the redraw that
  // proves it worked.
  let adminPlanNote = '', adminAffNote = '';
  async function loadAdmin() {
    // Opened by URL before the session is known: draw the skeleton and mark
    // the page as owed a redraw, which checkAuth gives it once it has an answer.
    if (!authResolved) { withheld = true; $('adminBody').innerHTML = skelLines(6); return; }
    if (!currentUser || !currentUser.admin) { $('adminBody').innerHTML = `<div class="view-empty">Admin access only.</div>`; return; }
    // The heading lives here, not in the document, so a visitor's page never
    // carries the word.
    if (!$('view-admin').querySelector('h1')) $('view-admin').insertAdjacentHTML('afterbegin', '<h1 class="view-h">Admin dashboard</h1>');
    $('adminBody').innerHTML = skelLines(6);
    let d; try { d = await (await fetch('/api/admin')).json(); } catch { $('adminBody').innerHTML = `<p class="compare-note">Couldn’t load.</p>`; return; }
    if (d.error) { $('adminBody').innerHTML = `<div class="view-empty">${esc(d.error)}</div>`; return; }
    const c = d.counts || {};
    let html = `<div class="admin-stats">
      <div class="admin-stat"><div class="n">${c.users || 0}</div><div class="l">Users</div></div>
      <div class="admin-stat"><div class="n">${c.watch || 0}</div><div class="l">Watchlist items</div></div>
      <div class="admin-stat"><div class="n">${c.alerts || 0}</div><div class="l">Alerts</div></div>
      <div class="admin-stat"><div class="n">${(d.usage && d.usage.total) || 0}</div><div class="l">API calls (since restart)</div></div>
    </div>`;
    html += `<div class="admin-sec"><div class="mkt-h">Services</div>` + Object.entries(d.services || {}).map(([k, v]) => `<span class="svc-pill ${v ? 'svc-on' : 'svc-off'}">${esc(k)}: ${v ? 'on' : 'off'}</span>`).join('') + `<span class="svc-pill ${d.store === 'postgres' ? 'svc-on' : 'svc-off'}">store: ${esc(d.store || '')}</span></div>`;
    if (d.dbConfigured && d.store !== 'postgres') {
      html += `<div class="auth-err"><b>The database is unreachable.</b> ${esc(d.dbError || 'No error message was recorded.')}<br>`
        + `Accounts, watchlists and the record are being kept in memory and are lost on every restart. Open the database in the Render dashboard and check its status; the site reconnects on its own once it is back.</div>`;
    }
    const usageEntries = Object.entries(d.usage || {}).filter(([k]) => k !== 'total').sort((a, b) => b[1] - a[1]).slice(0, 12);
    if (usageEntries.length) html += `<div class="admin-sec"><div class="mkt-h">Top endpoints</div><div class="compare-scroll"><table class="admin-table"><thead><tr><th>Endpoint</th><th>Calls</th></tr></thead><tbody>` + usageEntries.map(([k, v]) => `<tr><td>${esc(k)}</td><td>${v}</td></tr>`).join('') + `</tbody></table></div></div>`;
    html += `<div class="admin-sec"><div class="mkt-h">Plan</div>
      <div class="admin-plan">
        <input id="planEmail" class="input" type="email" placeholder="you@email.com" autocomplete="off" spellcheck="false">
        <button id="planPro" class="btn btn-primary">Make Pro</button>
        <button id="planFree" class="btn btn-ghost">Make free</button>
      </div>
      <p class="compare-note">The account has to have signed up already. This writes the plan on the account; it does not start or cancel anything in Stripe.</p>
      <div id="planMsg" class="admin-plan-msg">${esc(adminPlanNote)}</div></div>`;
    const affs = d.affiliates || [];
    html += `<div class="admin-sec"><div class="mkt-h">Affiliates${affs.length ? ` (${affs.length})` : ''}</div>
      <div class="admin-plan">
        <input id="affEmail" class="input" type="email" placeholder="you@email.com" autocomplete="off" spellcheck="false">
        <button id="affAdd" class="btn btn-primary">Make affiliate</button>
        <button id="affRemove" class="btn btn-ghost">Remove affiliate</button>
      </div>
      <p class="compare-note">Gives the account Pro for free and a referral link, and emails them the link to the payout form. Pressing it again for an existing affiliate sends the email again. Remove takes back the link and the free Pro.</p>
      <div id="affMsg" class="admin-plan-msg">${esc(adminAffNote)}</div>`;
    if (!d.payoutsOn) {
      html += `<div class="auth-err"><b>Affiliates cannot save payout details yet.</b> Set PAYOUT_KEY in the Render environment to any long random string (the output of <code>openssl rand -hex 32</code> will do) and redeploy. Making affiliates still works meanwhile: they get Pro and their link, and the form tells them to come back.</div>`;
    }
    const usd = (c) => '$' + (Math.abs(c || 0) / 100).toFixed(2);
    const sy = d.affiliateSync || {};
    const syncLine = !sy.stripe ? 'Stripe is not configured, so commissions cannot be read.'
      : sy.running ? 'Syncing with Stripe…'
      : sy.at ? `Last synced with Stripe ${esc(hms(sy.at))}${sy.error ? ', with an error: ' + esc(sy.error) : ''}.`
      : 'Not synced with Stripe since this restart.';
    const minC = (d.affiliateMin || 0) * 100;
    const anyDue = affs.some(a => a.connect && a.connect.status === 'ready' && a.totals && a.totals.owed >= minC && a.totals.owed > 0);
    const connectLine = !d.stripeOn ? '' : d.connectOn
      ? ' Affiliates who set up on Stripe are paid with the Pay via Stripe button; the rest by hand.'
      : ' Stripe Connect is not enabled on your Stripe account yet, so every payment is made by hand and recorded with Mark paid.';
    html += `<div class="aff-sync"><span>Commission is ${esc(d.affiliateShare || '0')}% of referred payments for ${d.affiliateMonths} months, paid monthly from ${usd(minC)}. ${syncLine}${connectLine}</span><span>`
      + (anyDue ? `<button id="affPayAll" class="btn btn-primary btn-sm">Pay everyone due via Stripe</button> ` : '')
      + (sy.stripe ? `<button id="affSync" class="btn btn-ghost btn-sm"${sy.running ? ' disabled' : ''}>Sync with Stripe</button>` : '') + `</span></div>`;
    // The schedule: when the next automatic run is, and what the last one did.
    const ap = d.autoPay || {};
    if (sy.stripe) {
      const dmy = (t) => new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
      const last = ap.last;
      const lastLine = !last ? ' No run has happened yet.'
        : last.error ? ` The last run on ${dmy(last.at)} stopped with an error: ${esc(last.error)}.`
        : ` Last run ${dmy(last.at)}${last.by && last.by !== 'automatic' ? ' (started by ' + esc(last.by) + ')' : ''}: sent ${usd(last.total)} to ${last.paid.length} affiliate${last.paid.length === 1 ? '' : 's'}`
          + (last.failed.length ? `, ${last.failed.length} failed` : '') + (last.manual.length ? `, ${last.manual.length} to pay by hand` : '') + (last.rolling.length ? `, ${last.rolling.length} rolled over` : '') + '.'
          + (last.emailed === false ? ' The summary email did not send.' : '');
      html += `<div class="aff-sync"><span>${ap.on
        ? `Automatic payouts are on: everyone due is paid through Stripe on the ${ap.day === 1 ? '1st' : ap.day + 'th'} of each month and a summary goes to ${esc(ap.to)}. Next run ${dmy(ap.next)}.`
        : 'Automatic payouts are off (AFFILIATE_AUTOPAY=off), so the monthly run only happens when you press the button.'}${lastLine}</span>`
        + `<span><button id="affRunNow" class="btn btn-ghost btn-sm"${ap.running ? ' disabled' : ''}>${ap.running ? 'Running…' : 'Run the monthly payout now'}</button></span></div>`;
    }
    html += (affs.length
      ? `<div class="compare-scroll"><table class="admin-table"><thead><tr><th>Email</th><th>Link</th><th>Referrals</th><th>Earned</th><th>Paid</th><th>Owed</th><th>Payout to</th><th></th></tr></thead><tbody>` + affs.map(a => {
        const link = location.origin + '/?ref=' + a.code;
        const t = a.totals || { earned: 0, paid: 0, owed: 0 };
        const viaStripe = !!(a.connect && a.connect.status === 'ready');
        const pay = viaStripe ? 'Stripe' + (a.connect.last4 ? ', bank ending ' + a.connect.last4 : '')
          : a.connect ? 'Stripe (not finished)'
          : a.payout ? (a.payout.method === 'paypal' ? 'PayPal, ' + a.payout.last4 : 'bank, ending ' + a.payout.last4) : 'not entered yet';
        const due = t.owed >= minC && t.owed > 0;
        return `<tr><td>${esc(a.email)}</td><td><span class="admin-aff-code">${esc(link)}</span></td><td>${a.referrals}</td>`
          + `<td>${usd(t.earned)}</td><td>${usd(t.paid)}</td><td${due ? ' class="aff-due"' : ''}>${usd(t.owed)}</td><td>${esc(pay)}</td>`
          + `<td><button class="btn btn-ghost btn-sm aff-show" data-email="${esc(a.email)}">Details</button>`
          + (t.owed > 0 && viaStripe && d.connectOn ? ` <button class="btn btn-primary btn-sm aff-transfer" data-email="${esc(a.email)}" data-owed="${t.owed}">Pay via Stripe</button>` : '')
          + (t.owed > 0 ? ` <button class="btn ${viaStripe && d.connectOn ? 'btn-ghost' : 'btn-primary'} btn-sm aff-pay" data-email="${esc(a.email)}" data-owed="${t.owed}">Mark paid</button>` : '') + `</td></tr>`;
      }).join('') + `</tbody></table></div>`
      : '') + `</div>`;
    html += `<div class="admin-sec"><div class="mkt-h">Users (${(d.users || []).length})</div><div class="compare-scroll"><table class="admin-table"><thead><tr><th>Email</th><th>Plan</th><th>Joined</th><th>Trial risk</th></tr></thead><tbody>` + (d.users || []).map(u => {
      const plan = u.comp ? 'pro (comp)' : u.plan !== 'pro' ? 'free' : u.paying ? 'pro (paying)' : u.affiliate_code ? 'pro (affiliate)' : 'pro (granted)';
      const pills = (u.admin ? ' <span class="svc-pill svc-on">admin</span>' : '') + (u.affiliate_code ? ' <span class="svc-pill svc-on">affiliate</span>' : '');
      // The free-trial check: score, what it decided, and why (hover or tap).
      const tr = u.trialRisk;
      const risk = !tr ? '<span class="muted">not checked</span>'
        : `<details class="risk-cell${tr.flagged ? ' risk-flag-hi' : tr.noTrial ? ' risk-flag-mid' : ''}"><summary>${esc(String(tr.score))} \u00b7 ${tr.noTrial ? 'no trial' : 'trial ok'}</summary>`
          + `<ul>${(tr.why || []).map(w => `<li>${esc(w)}</li>`).join('') || '<li>No risk signals.</li>'}</ul></details>`;
      return `<tr><td>${esc(u.email)}${pills}</td><td>${esc(plan)}</td><td>${esc(ymd(u.created))}${u.referred_by ? ` <span class="admin-aff-code">via ${esc(u.referred_by)}</span>` : ''}</td><td>${risk}</td></tr>`;
    }).join('') + `</tbody></table></div></div>`;
    html += `<div class="admin-sec" id="adminFeedback"><div class="mkt-h">Feedback</div><p class="compare-note">Loading…</p></div>`;
    html += `<div class="admin-sec"><div class="mkt-h">Recent errors (${(d.errors || []).length})</div>` + ((d.errors || []).length ? d.errors.map(e => `<div class="err-line">${esc(hms(e.t))}: ${esc(e.msg)}</div>`).join('') : `<p class="compare-note">No errors logged.</p>`) + `</div>`;
    $('adminBody').innerHTML = html;
    // Feedback from the prompt after the fifth reading. "May quote" is only
    // what the person allowed; check the wording with them before using it.
    fetch('/api/admin/feedback').then(r => r.json()).then(fb => {
      const host = $('adminFeedback'); if (!host) return;
      const rows = (fb && fb.feedback) || [];
      host.innerHTML = `<div class="mkt-h">Feedback (${rows.length})</div>` + (rows.length
        ? `<div class="compare-scroll"><table class="admin-table"><thead><tr><th>When</th><th>Who</th><th>Rating</th><th>What they said</th><th>May quote</th></tr></thead><tbody>`
          + rows.map(f => `<tr><td>${esc(ymd(f.created))}</td><td>${esc(f.email || '')}</td><td>${f.rating ? esc(f.rating) + '/5' : ''}</td><td>${esc(f.body || '')}${f.symbol ? ` <span class="admin-aff-code">${esc(f.symbol)}</span>` : ''}</td><td>${f.may_quote ? 'Yes' + (f.quote_name ? ', as ' + esc(f.quote_name) : ', no name given') : 'No'}</td></tr>`).join('')
          + `</tbody></table></div>`
        : `<p class="compare-note">No feedback yet.</p>`);
    }).catch(() => {});

    const setPlan = async (plan) => {
      const email = ($('planEmail').value || '').trim();
      const msg = $('planMsg'), btns = [$('planPro'), $('planFree')];
      if (!email) { msg.textContent = 'Enter an email address.'; return; }
      btns.forEach(b => b.disabled = true);
      msg.textContent = plan === 'pro' ? 'Granting\u2026' : 'Removing\u2026';
      let r;
      try {
        r = await (await fetch('/api/admin/plan', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, plan }),
        })).json();
      } catch { r = { error: 'Couldn\u2019t reach the server.' }; }
      if (r.error) { msg.textContent = r.error; btns.forEach(b => b.disabled = false); return; }
      let note = r.pro ? `${r.email} is Pro.` : `${r.email} is on the free plan.`;
      if (r.wasAlready) note += ' It already was, so nothing changed.';
      // Two ways the plan column can be written and the account not follow it.
      if (r.overriddenBy) note += ` The account is still Pro because the address is listed in ${r.overriddenBy}; take it out of there to finish the job.`;
      if (r.stillBilled) note += ' Stripe is still charging this account. Cancel the subscription there as well.';
      adminPlanNote = note;
      await loadAdmin();
    };
    $('planPro').onclick = () => setPlan('pro');
    $('planFree').onclick = () => setPlan('free');
    $('planEmail').onkeydown = (e) => { if (e.key === 'Enter') setPlan('pro'); };

    const setAff = async (action) => {
      const email = ($('affEmail').value || '').trim();
      const msg = $('affMsg'), btns = [$('affAdd'), $('affRemove')];
      if (!email) { msg.textContent = 'Enter an email address.'; return; }
      btns.forEach(b => b.disabled = true);
      msg.textContent = action === 'remove' ? 'Removing…' : 'Setting up and emailing…';
      let r;
      try {
        r = await (await fetch('/api/admin/affiliate', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, action }),
        })).json();
      } catch { r = { error: 'Couldn’t reach the server.' }; }
      if (r.error) { msg.textContent = r.error; btns.forEach(b => b.disabled = false); return; }
      let note;
      if (action === 'remove') {
        note = r.removed
          ? `${r.email} is no longer an affiliate${r.stillPro ? ' and keeps Pro (paid for, or listed in PRO_EMAILS)' : ' and is back on the free plan'}.`
          : `${r.email} was not an affiliate.`;
      } else {
        note = `${r.email} is an affiliate${r.wasAlready ? ' (already was, so the code is unchanged)' : ', with Pro'}. Link: ${r.link}`;
        if (r.emailed) note += ' The welcome email with the payout form link has been sent.';
        else if (r.payoutUrl) note += ` The email could not be sent${r.mailError ? ' (' + r.mailError + ')' : ''}. Pass them this form link yourself; it works for 7 days: ${r.payoutUrl}`;
        if (!r.payoutsOn) note += ' PAYOUT_KEY is not set, so the form cannot be saved until it is.';
      }
      adminAffNote = note;
      await loadAdmin();
    };
    $('affAdd').onclick = () => setAff('add');
    $('affRemove').onclick = () => setAff('remove');
    $('affEmail').onkeydown = (e) => { if (e.key === 'Enter') setAff('add'); };
    // Payout details and the ledger are fetched only when asked for, one
    // affiliate at a time.
    $('adminBody').querySelectorAll('.aff-show').forEach(b => b.onclick = async () => {
      const tr = b.closest('tr');
      const next = tr.nextElementSibling;
      if (next && next.classList.contains('aff-details')) { next.remove(); b.textContent = 'Details'; return; }
      b.disabled = true;
      const em = encodeURIComponent(b.dataset.email);
      let r, l;
      try { [r, l] = await Promise.all([(await fetch('/api/admin/payout?email=' + em)).json(), (await fetch('/api/admin/affiliate/ledger?email=' + em)).json()]); }
      catch { r = { error: 'Couldn’t reach the server.' }; l = {}; }
      b.disabled = false;
      const p = r.details || {};
      const text = r.error ? r.error : p.method === 'paypal'
        ? `Name: ${p.holder}\nPayPal: ${p.paypal}`
        : `Name: ${p.holder}\nBank: ${p.bankName}\nRouting: ${p.routing}\nAccount: ${p.account} (${p.type})`;
      const rows = (l && l.rows || []).map(x => `${ymd(x.ts)}  ${x.kind === 'payout' ? 'paid out' : x.kind}  ${x.amount < 0 ? '−' : '+'}${usd(x.amount)}${x.note ? '  ' + x.note : ''}`).join('\n');
      tr.insertAdjacentHTML('afterend', `<tr class="aff-details"><td colspan="8"><div class="admin-payout">${esc(text)}</div>`
        + `<div class="admin-payout">${rows ? esc(rows) : 'No commission yet.'}</div></td></tr>`);
      b.textContent = 'Hide';
    });
    // Records a payment the admin has already made by hand.
    $('adminBody').querySelectorAll('.aff-pay').forEach(b => b.onclick = async () => {
      const owed = Number(b.dataset.owed);
      if (!confirm(`Record that you have paid ${b.dataset.email} ${usd(owed)}?\n\nSend the money first, from your bank or PayPal, then confirm. This only writes it down.`)) return;
      b.disabled = true;
      let r;
      try { r = await (await fetch('/api/admin/affiliate/pay', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: b.dataset.email, amount: owed / 100 }) })).json(); }
      catch { r = { error: 'Couldn’t reach the server.' }; }
      adminAffNote = r.error ? r.error : `Recorded ${usd(r.paid)} paid to ${r.email}. Balance is now ${usd(r.totals.owed)}.`;
      await loadAdmin();
    });
    // Sends the money through Stripe and records it in one go.
    const transfer = async (body, label) => {
      let r;
      try { r = await (await fetch('/api/admin/affiliate/transfer', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json(); }
      catch { r = { error: 'Couldn’t reach the server.' }; }
      if (r.results) {
        const ok = r.results.filter(x => !x.error), bad = r.results.filter(x => x.error);
        adminAffNote = (ok.length ? `Sent ${ok.map(x => usd(x.paid) + ' to ' + x.email).join(', ')}.` : 'Nobody was due a Stripe payment.')
          + (bad.length ? ' ' + bad.map(x => x.error).join(' ') : '');
      } else adminAffNote = r.error ? r.error : `Sent ${usd(r.paid)} to ${r.email} through Stripe (${r.transfer}). Balance is now ${usd(r.totals.owed)}.`;
      await loadAdmin();
    };
    $('adminBody').querySelectorAll('.aff-transfer').forEach(b => b.onclick = () => {
      if (!confirm(`Send ${usd(Number(b.dataset.owed))} to ${b.dataset.email} through Stripe now?\n\nThe money leaves your Stripe balance and is recorded as paid.`)) return;
      b.disabled = true;
      transfer({ email: b.dataset.email });
    });
    const payAll = $('affPayAll');
    if (payAll) payAll.onclick = () => {
      if (!confirm(`Send every balance of ${usd(minC)} or more to its affiliate through Stripe now?`)) return;
      payAll.disabled = true; payAll.textContent = 'Sending…';
      transfer({ all: true });
    };
    const runNow = $('affRunNow');
    if (runNow) runNow.onclick = async () => {
      if (!confirm(`Run the monthly payout now?\n\nThis syncs with Stripe, sends every balance of ${usd(minC)} or more to its affiliate through Stripe, and emails you the summary.`)) return;
      runNow.disabled = true; runNow.textContent = 'Running…';
      let r;
      try { r = await (await fetch('/api/admin/affiliate/autopay', { method: 'POST' })).json(); }
      catch { r = { error: 'Couldn’t reach the server.' }; }
      adminAffNote = r.error ? r.error
        : `Monthly run done: sent ${usd(r.total)} to ${r.paid.length} affiliate${r.paid.length === 1 ? '' : 's'}${r.failed.length ? ', ' + r.failed.length + ' failed' : ''}${r.manual.length ? ', ' + r.manual.length + ' to pay by hand' : ''}.${r.emailed ? ' Summary emailed.' : r.emailed === false ? ' The summary email failed: ' + r.emailError : ' Nothing to report, so no email was sent.'}`;
      await loadAdmin();
    };
    const syncBtn = $('affSync');
    if (syncBtn) syncBtn.onclick = async () => {
      syncBtn.disabled = true; syncBtn.textContent = 'Syncing…';
      let r;
      try { r = await (await fetch('/api/admin/affiliate/sync', { method: 'POST' })).json(); }
      catch { r = { error: 'Couldn’t reach the server.' }; }
      const t = r.result || {};
      adminAffNote = r.error ? r.error : `Synced with Stripe: ${t.invoice_credited || 0} new commission${t.invoice_credited === 1 ? '' : 's'}, ${t.refund_debited || 0} refund${t.refund_debited === 1 ? '' : 's'} applied.${r.connectOn ? ' Stripe Connect is on.' : ' Stripe Connect is not enabled yet.'}`;
      await loadAdmin();
    };
  }

  // ---- Movers ----
  // Deliberately reports observations, not a ranking of what to buy. Each row
  // says what is unusual about the symbol right now and links to its chart,
  // where the measured base rate for that setup is shown.
  const relVolWord = (r) => r == null ? '—'
    : r >= 3 ? 'far above normal' : r >= 1.8 ? 'well above normal'
    : r >= 1.2 ? 'above normal' : r >= 0.8 ? 'about normal' : 'below normal';
  const rangeWord = (p) => p == null ? '—'
    : p >= 0.9 ? 'at the day\u2019s high' : p >= 0.66 ? 'upper part of the day\u2019s range'
    : p >= 0.34 ? 'middle of the day\u2019s range' : p > 0.1 ? 'lower part of the day\u2019s range'
    : 'at the day\u2019s low';

  function moverRow(r) {
    const up = (r.changePct || 0) >= 0;
    const pct = r.changePct == null ? '—' : `${up ? '+' : ''}${r.changePct.toFixed(2)}%`;
    const rv = r.relVol == null ? '—' : `${r.relVol.toFixed(1)}\u00d7`;
    return `<div class="mover" data-s="${esc(r.symbol)}">`
      + `<div class="mover-head"><span class="mover-sym">${esc(r.symbol)}</span>`
      + `<span class="mover-pct ${up ? 'up' : 'down'}">${pct}</span></div>`
      + `<div class="mover-facts">`
      + `<span><b>${rv}</b> volume, ${esc(relVolWord(r.relVol))}</span>`
      + `<span>${esc(rangeWord(r.rangePos))}</span>`
      + `<span>day range ${r.rangePct == null ? '—' : r.rangePct.toFixed(1) + '%'}</span>`
      + `</div></div>`;
  }


  // ---- Install as an app ----
  // Two very different platforms. Chrome and Android fire beforeinstallprompt
  // and let a button do it; iOS has no such API at all, so the only honest
  // thing there is to describe the two taps Apple requires.
  let deferredInstall = null;
  const INSTALL_KEY = 'chartgauge_install_dismissed';

  const standalone = () => window.matchMedia('(display-mode: standalone)').matches
    || window.navigator.standalone === true;
  const isIOS = () => /iPad|iPhone|iPod/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);   // iPadOS reports as Mac
  const isSafari = () => /Safari/.test(navigator.userAgent) && !/CriOS|FxiOS|EdgiOS|Chrome/.test(navigator.userAgent);

  // The bar sits above the content, so showing it moves everything down. It
  // waits for the visitor's first tap or keypress (the consent buttons count),
  // when a shift is expected rather than a surprise, and so does not count
  // against the page's layout stability.
  // Off: a bar asking to install is one more thing on arrival that is not
  // the product. The browser's own install control still works.
  const INSTALL_NUDGE = false;
  let interacted = false, pendingInstall = null;
  const onFirstInteraction = () => {
    interacted = true;
    if (pendingInstall) { const p = pendingInstall; pendingInstall = null; showInstallBar(p[0], p[1]); }
  };
  ['pointerdown', 'keydown', 'touchstart'].forEach(ev => window.addEventListener(ev, onFirstInteraction, { once: true, passive: true }));
  function showInstallBar(html, withButton) {
    const bar = $('installBar');
    if (!bar) return;
    try { if (localStorage.getItem(INSTALL_KEY) === '1') return; } catch (e) {}
    if (standalone()) return;                      // already installed
    if (!interacted) { pendingInstall = [html, withButton]; return; }
    if (!INSTALL_NUDGE) return;
    $('installText').innerHTML = html;
    $('installBtn').classList.toggle('hidden', !withButton);
    bar.classList.remove('hidden');
  }

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();                            // we choose when to ask
    deferredInstall = e;
    showInstallBar('<b>Install ChartGauge</b>: add it to your device and it opens like an app, full screen.', true);
  });

  if ($('installBtn')) $('installBtn').addEventListener('click', async () => {
    if (!deferredInstall) return;
    deferredInstall.prompt();
    try { await deferredInstall.userChoice; } catch (e) {}
    deferredInstall = null;
    $('installBar').classList.add('hidden');
  });

  if ($('installClose')) $('installClose').addEventListener('click', () => {
    $('installBar').classList.add('hidden');
    try { localStorage.setItem(INSTALL_KEY, '1'); } catch (e) {}
  });

  window.addEventListener('appinstalled', () => {
    $('installBar').classList.add('hidden');
    try { localStorage.setItem(INSTALL_KEY, '1'); } catch (e) {}
  });

  // iOS never fires the event, so it gets the instructions instead — and only
  // in Safari, since Add to Home Screen does not exist in Chrome on iOS.
  if (isIOS() && isSafari() && !standalone()) {
    setTimeout(() => showInstallBar(
      '<b>Add ChartGauge to your Home Screen</b>: tap the Share button, then <b>Add to Home Screen</b>.', false), 2500);
  }

  // The worker only provides installability and an offline page; it caches no
  // data. Registered after load so it never competes with the first render.
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    });
  }

  // ---- Launch countdown ----
  // Everyone drops to the free tier at the same moment on 18 October. Saying
  // so in advance is the difference between a planned change and a surprise.
  function renderLaunchBar() {
    const bar = $('launchBar');
    if (!bar || !launch.free || !launch.until) return;
    try { if (localStorage.getItem('chartgauge_launch_dismissed') === String(launch.until)) return; } catch (e) {}
    const ms = launch.until - Date.now();
    if (ms <= 0) return;
    const days = Math.floor(ms / 86400000);
    const hours = Math.floor((ms % 86400000) / 3600000);
    const left = days >= 2 ? `${days} days left`
      : days === 1 ? `1 day, ${hours} hours left`
      : hours >= 1 ? `${hours} hours left` : 'less than an hour left';
    const until = new Date(launch.lastFree || launch.until)
      .toLocaleDateString('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' });
    $('launchText').innerHTML = `<b>Everything is free until ${esc(until)}</b>, ${esc(left)}. `
      + `After that, written reports, chart reading, the screener and compare become part of Pro.`;
    bar.classList.remove('hidden');
  }
  if ($('launchClose')) $('launchClose').addEventListener('click', () => {
    $('launchBar').classList.add('hidden');
    // Keyed to this deadline, so a future promotion is not silently suppressed.
    try { localStorage.setItem('chartgauge_launch_dismissed', String(launch.until)); } catch (e) {}
  });

  // ---- Delete account ----
  async function deleteAccount() {
    const err = $('delErr'), btn = $('delBtn');
    err.classList.add('hidden');
    const confirmText = ($('delConfirm').value || '').trim();
    if (confirmText.toUpperCase() !== 'DELETE') {
      err.textContent = 'Type DELETE in the box to confirm.'; err.classList.remove('hidden'); return;
    }
    if (!window.confirm('Delete your account permanently? This cannot be undone.')) return;
    btn.disabled = true; btn.textContent = 'Deleting…';
    try {
      const r = await fetch('/api/auth/delete', { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: confirmText }) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || 'Could not delete the account.');
      alert('Your account has been deleted.');
      location.href = '/';
    } catch (e) {
      err.textContent = e.message; err.classList.remove('hidden');
      btn.disabled = false; btn.textContent = 'Delete my account';
    }
  }
  if ($('delBtn')) $('delBtn').addEventListener('click', deleteAccount);

  let lastMoversAsOf = 0;
  async function loadMovers() {
    const body = $('moversBody'), status = $('moversStatus');
    body.innerHTML = `<span class="sr-only">Scanning…</span><div class="movers-grid" aria-hidden="true">${skelCards(6)}</div>`;
    let d;
    try { d = await (await fetch('/api/movers')).json(); }
    catch { body.innerHTML = `<p class="compare-note">Couldn\u2019t run the scan.</p>`; return; }
    if (isProGate(d)) { body.innerHTML = proGateHtml(d); return; }
    if (!d.available) { body.innerHTML = `<p class="compare-note">${esc(d.message || 'Scan unavailable.')}</p>`; return; }
    if (!d.rows.length) { body.innerHTML = `<p class="compare-note">Nothing to show.</p>`; return; }
    // The scan is shared and cached, so Refresh often returns the same reading.
    // Saying how old it is, and that a repeat press changed nothing, is better
    // than a button that appears to do nothing at all.
    const age = Math.round((Date.now() - d.asOf) / 60000);
    const same = lastMoversAsOf === d.asOf;
    lastMoversAsOf = d.asOf;
    status.textContent = (d.marketOpen ? 'Market open' : 'Market closed, showing the last session')
      + ' · ' + (age < 1 ? 'just updated' : `updated ${age} min ago`)
      + (same ? ' · already current, the scan refreshes every 15 minutes' : '');
    body.innerHTML = `<div class="movers-grid">` + d.rows.map(moverRow).join('') + `</div>`;
    body.querySelectorAll('.mover').forEach(el =>
      el.addEventListener('click', () => goAnalyze(el.dataset.s)));
  }
  if ($('moversRefresh')) $('moversRefresh').addEventListener('click', loadMovers);

  // ---- Learn center ----
  // lessons.js (49 KB) is fetched the first time a lesson or the Learn page
  // is opened, not on every page load.
  let LESSONS = window.LESSONS || [];
  let lessonsReady = null;
  function ensureLessons() {
    return lessonsReady ||= loadScript('/lessons.js').then(() => { LESSONS = window.LESSONS || []; }).catch(() => { lessonsReady = null; });
  }
  // Which style of investing a lesson is for. A filter asks "what applies to
  // me", so picking Day trading includes the lessons marked for both — the
  // point is relevance, not exclusivity.
  const APPLIES_LABEL = { day: 'Swing trading', long: 'Long-term', both: 'Both' };
  let learnFilter = 'all';
  try { const f = localStorage.getItem('chartgauge_learn_filter'); if (f) learnFilter = f; } catch (e) {}
  const lessonMatches = (l) => learnFilter === 'all' || l.applies === 'both' || l.applies === learnFilter;

  function renderLearnGrid() {
    if (!LESSONS.length) { $('learnHost').innerHTML = skelLines(6); ensureLessons().then(() => { if (LESSONS.length) renderLearnGrid(); else $('learnHost').innerHTML = `<p class="compare-note">Couldn\u2019t load the lessons. Check your connection and reload.</p>`; }); return; }
    const shown = LESSONS.filter(lessonMatches);
    const tabs = [['all', 'All lessons'], ['day', 'Swing trading'], ['long', 'Long-term']].map(([k, label]) => {
      const n = LESSONS.filter(l => k === 'all' || l.applies === 'both' || l.applies === k).length;
      return `<button type="button" class="learn-tab${k === learnFilter ? ' active' : ''}" data-f="${k}">${esc(label)} <span class="learn-tab-n">${n}</span></button>`;
    }).join('');
    $('learnHost').innerHTML = `<div class="learn-tabs">${tabs}</div>`
      + `<div class="learn-grid">` + shown.map(l =>
      `<a class="learn-card" href="/learn/${encodeURIComponent(l.id)}" data-id="${l.id}">`
      + `<div class="learn-title">${esc(l.title)}</div>`
      + `<div class="learn-meta">${esc(l.level)} · ${l.minutes} min</div></a>`).join('') + `</div>`;
    $('learnHost').querySelectorAll('.learn-tab').forEach(b => b.addEventListener('click', () => {
      learnFilter = b.dataset.f;
      try { localStorage.setItem('chartgauge_learn_filter', learnFilter); } catch (e) {}
      renderLearnGrid();
    }));
    $('learnHost').querySelectorAll('.learn-card').forEach(c => c.addEventListener('click', (e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.button > 0) return;   // let the browser open it
      e.preventDefault();
      try { history.pushState({ view: 'learn' }, '', '/learn/' + c.dataset.id); } catch (err) {}
      openLesson(c.dataset.id);
    }));
  }
  function openLesson(id) {
    if (!LESSONS.length) { $('learnHost').innerHTML = skelLines(6); ensureLessons().then(() => LESSONS.length ? openLesson(id) : renderLearnGrid()); return; }
    id = ({ levels: 'technical', growth: 'styles', value: 'styles' })[id] || id;
    const l = LESSONS.find(x => x.id === id); if (!l) return renderLearnGrid();
    toTop();
    let html = `<div class="learn-detail"><button type="button" class="link-btn learn-back" id="learnBack">← All lessons</button>`;
    html += `<h1 class="learn-h">${esc(l.title)}</h1>`
      + `<div class="learn-meta"><span class="applies applies-${esc(l.applies)}">${esc(APPLIES_LABEL[l.applies] || '')}</span>`
      + ` ${esc(l.level)} · ${l.minutes} min read · ${l.quiz.length} question quiz</div>`;
    html += l.sections.map(s => `<div class="learn-section"><h2>${esc(s.h)}</h2><p>${esc(s.p)}</p></div>`).join('');
    html += `<div class="card quiz" id="quiz"></div>`;
    html += `</div>`;
    $('learnHost').innerHTML = html;
    $('learnBack').addEventListener('click', renderLearnGrid);
    renderQuiz(l);
  }
  // A finished lesson counts as today's visit and, the day after a missed
  // session, brings the old streak back. The server grades the answers.
  async function saveStreakWithLesson(l, score) {
    if (!currentUser) return;
    let j;
    try {
      j = await (await fetch('/api/streak/lesson', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lesson: l.id, answers: score.answers }) })).json();
    } catch (e) { return; }
    if (!j || !j.streak) return;
    currentStreak = j.streak; renderAcct(); renderStreakSaver();
    const s = $('quizScore');
    if (!s) return;
    const note = j.restored
      ? `Streak saved. You are back on ${j.restored} trading days in a row.`
      : (j.passed === false && currentStreak.repair)
        ? `Get at least half right to save your streak. Try the quiz again, or pick another lesson.`
        : '';
    if (note) s.insertAdjacentHTML('afterbegin', `<div class="quiz-streak">${esc(note)}</div>`);
  }
  // The bar under the header the day after a missed session.
  function renderStreakSaver() {
    const el = $('streakSave');
    if (!el) return;
    const r = currentUser && currentStreak && currentStreak.repair;
    let off = false; try { off = sessionStorage.getItem('streakSaveOff') === '1'; } catch (e) {}
    if (!r || off) { el.classList.add('hidden'); el.innerHTML = ''; return; }
    el.innerHTML = `<span>You missed the last session. Finish one lesson today to get your ${r.count}-day streak back.</span>`
      + `<a class="btn btn-primary" href="/learn" id="streakSaveGo">Pick a lesson</a>`
      + `<button type="button" class="link-btn" id="streakSaveX" aria-label="Hide this">Not now</button>`;
    el.classList.remove('hidden');
    $('streakSaveGo').addEventListener('click', (e) => { e.preventDefault(); showView('learn'); });
    $('streakSaveX').addEventListener('click', () => { try { sessionStorage.setItem('streakSaveOff', '1'); } catch (e) {} renderStreakSaver(); });
  }
  function renderStreakMail() {
    const el = $('streakMailCard');
    if (!el) return;
    if (!currentUser || !currentStreak) { el.classList.add('hidden'); el.innerHTML = ''; return; }
    const on = currentStreak.mail !== false;
    el.innerHTML = `<h2 class="set-mail-h">Streak reminders</h2>`
      + `<label class="set-mail-row"><input type="checkbox" id="streakMailOn"${on ? ' checked' : ''} />`
      + `<span>Email me after the close if my streak is still open that day, and the next day if a lesson can save it. At most one a day.</span></label>`;
    el.classList.remove('hidden');
    $('streakMailOn').addEventListener('change', async (e) => {
      const want = e.target.checked;
      try {
        const r = await fetch('/api/streak/mail', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ on: want }) });
        if (!r.ok) throw new Error();
        currentStreak.mail = want;
      } catch (err) { e.target.checked = !want; }
    });
  }
  function renderQuiz(l) {
    const host = $('quiz');
    const score = { right: 0, done: 0, answers: [] };
    host.innerHTML = `<div class="quiz-h">Quick quiz</div>` + l.quiz.map((q, qi) =>
      `<div class="quiz-q" data-qi="${qi}"><div class="quiz-question">${qi + 1}. ${esc(q.q)}</div><div class="quiz-opts">${q.options.map((o, oi) => `<button type="button" class="quiz-opt" data-qi="${qi}" data-oi="${oi}">${esc(o)}</button>`).join('')}</div><div class="quiz-why hidden" data-why="${qi}"></div></div>`).join('') + `<div class="quiz-score hidden" id="quizScore"></div>`;
    host.querySelectorAll('.quiz-opt').forEach(btn => btn.addEventListener('click', () => {
      const qi = +btn.dataset.qi, oi = +btn.dataset.oi, q = l.quiz[qi];
      const qEl = host.querySelector(`.quiz-q[data-qi="${qi}"]`);
      if (qEl.classList.contains('answered')) return;
      qEl.classList.add('answered');
      qEl.querySelectorAll('.quiz-opt').forEach((b, i) => { if (i === q.correct) b.classList.add('correct'); else if (i === oi) b.classList.add('wrong'); b.disabled = true; });
      const why = host.querySelector(`[data-why="${qi}"]`);
      why.textContent = (oi === q.correct ? '✓ Correct. ' : '✗ Not quite. ') + q.why; why.classList.remove('hidden');
      score.done++; if (oi === q.correct) score.right++; score.answers[qi] = oi;
      if (score.done === l.quiz.length) finishQuiz(l, score);
    }));
  }

  // Shown once every question is answered. "Next" follows the filter the
  // reader is browsing under, so someone working through the day-trading track
  // is handed the next day-trading lesson rather than the next one in the file.
  function finishQuiz(l, score) {
    const s = $('quizScore');
    const list = LESSONS.filter(lessonMatches);
    const at = list.findIndex(x => x.id === l.id);
    // A lesson opened by direct link may sit outside the current filter; fall
    // back to the full library so there is always a sensible next step.
    const seq = at === -1 ? LESSONS : list;
    const pos = at === -1 ? LESSONS.findIndex(x => x.id === l.id) : at;
    const next = pos > -1 ? seq[pos + 1] : null;
    // Engagement signal for the /learn pages, which are the SEO surface.
    track('lesson_complete', { lesson: l.id, score: score.right, of: l.quiz.length });
    s.innerHTML = `<div class="quiz-result">You scored ${score.right} / ${l.quiz.length}.</div>`
      + (next
        ? `<div class="quiz-next-wrap"><div class="quiz-next-label">Next: ${esc(next.title)}`
          + `<span class="applies applies-${esc(next.applies)}">${esc(APPLIES_LABEL[next.applies] || '')}</span></div>`
          + `<button type="button" class="btn btn-primary" id="quizNext">Move on to the next topic</button></div>`
        : `<div class="quiz-next-wrap"><div class="quiz-next-label">That is the last lesson in this track.</div>`
          + `<button type="button" class="btn btn-ghost" id="quizAll">Back to all lessons</button></div>`);
    s.classList.remove('hidden');
    saveStreakWithLesson(l, score);
    if ($('quizNext')) $('quizNext').addEventListener('click', () => {
      try { history.pushState({ view: 'learn' }, '', '/learn/' + next.id); } catch (e) {}
      openLesson(next.id);
    });
    if ($('quizAll')) $('quizAll').addEventListener('click', () => {
      try { history.pushState({ view: 'learn' }, '', '/learn'); } catch (e) {}
      renderLearnGrid();
    });
  }

  // ---- Sign in with Google ----
  // The buttons stay hidden until the server confirms it is configured, so a
  // deployment without Google credentials never shows a button that 404s.
  function showGoogleButtons(on) {
    ['authGoogle', 'authGoogleOr'].forEach(id => {
      const el = $(id); if (el) el.classList.toggle('hidden', !on);
    });
  }
  function goGoogle() {
    // Google can create an account too, so the same age box applies to it.
    if (authMode === 'signup' && !$('authAge').checked) return ageMissing();
    // Leaving the page for Google, so the agreement the modal states has to be
    // recorded first or it is lost on the way out.
    setAgreed();
    const next = location.pathname + location.search;
    location.href = '/api/auth/google?next=' + encodeURIComponent(next) + (authMode === 'signup' ? '&adult=1' : '');
  }
  if ($('authGoogle')) $('authGoogle').addEventListener('click', () => goGoogle());

  // Report what happened on the way back, then tidy the URL.
  (function readGoogleResult() {
    const p = new URLSearchParams(location.search);
    const err = p.get('google_error');
    if (!err && !p.get('google')) return;
    const MSG = {
      canceled: 'Google sign-in was canceled.',
      mail: 'Google confirmed your account, but the sign-in code could not be emailed, so you are not signed in yet. Please try again in a minute.',
      expired: 'That sign-in link expired. Please try again.',
      unverified_email: 'That Google account has no verified email address, so it cannot be used to sign in.',
      age: 'There is no ChartGauge account for that Google address yet. Choose Create an account and confirm you are 18 or older first.',
      no_code: 'Google did not complete the sign-in. Please try again.',
      failed: 'Could not complete Google sign-in. Please try again.',
    };
    if (err) window.setTimeout(() => alert(MSG[err] || MSG.failed), 100);
    // Google vouched for the account; the code step is still to come. The
    // attempt lives in a cookie the server set on the way back, so ask it
    // which address the code went to.
    if (p.get('google') === 'code') {
      window.setTimeout(async () => {
        try {
          const r = await fetch('/api/auth/challenge');
          const j = await r.json();
          if (r.ok) showCode(j.email);
          else { openAuth('login'); $('authErr').textContent = 'That sign-in has expired. Please try again.'; $('authErr').classList.remove('hidden'); }
        } catch (e) { showCode(''); }
      }, 50);
    }
    p.delete('google'); p.delete('google_error');
    const qs = p.toString();
    try { history.replaceState({}, '', location.pathname + (qs ? '?' + qs : '')); } catch (e) {}
  })();

  // Back from the confirmation link. The session cookie is already set, so
  // checkAuth signs the page in; this only says so, or says why it did not.
  (function readVerifyResult() {
    const p = new URLSearchParams(location.search);
    const v = p.get('verified');
    if (!v) return;
    window.setTimeout(() => {
      openAuth('login');
      if (v === 'ok') {
        showConfirmed();
        window.setTimeout(resumePlan, 1500);
      } else if (v === 'signin') {
        $('authErr').textContent = 'Your address is confirmed. Sign in to continue.';
        $('authErr').classList.remove('hidden');
      } else {
        $('authErr').textContent = 'That confirmation link has expired or was already used. Sign in to get a new one.';
        $('authErr').classList.remove('hidden');
      }
    }, 50);
    p.delete('verified');
    const qs = p.toString();
    try { history.replaceState({}, '', location.pathname + (qs ? '?' + qs : '')); } catch (e) {}
  })();

  // Everything the current view wanted was refused while there was no session,
  // so signing in has to ask for it again — otherwise the page sits on the
  // empty state it fell back to (a market snapshot showing a dash, say).
  function releasePending() {
    if (!withheld) return;
    withheld = false;
    routeFromPath(true);
  }
  // Initial view: deep-link → analyze; billing return → pricing; else home.
  const params = new URLSearchParams(location.search);
  const deep = params.get('symbol'), billing = params.get('billing');
  if (billing === 'success') {
    // Whether this checkout began a free trial or a paid plan is known once
    // the subscription is visible; see the poll below.
    showView('pricing');
    $('pricingLead').textContent = 'Thanks for upgrading. Your Pro plan is activating; this can take a few seconds.';
    let tries = 0;
    const iv = setInterval(async () => {
      await checkAuth(); tries++;
      if ((currentUser && currentUser.plan === 'pro') || tries > 6) {
        clearInterval(iv); renderPricing();
        if (currentUser && currentUser.plan === 'pro') {
          const id = currentUser.id;
          fetch('/api/billing/manage').then(r => r.json()).then(d => {
            if (!d || d.error) return;
            if (d.trialing) once('cg_ev_trialstart_' + id, () => {
              try { localStorage.setItem('cg_ev_trial_' + id, '1'); } catch (e) {}
              track('trial_start', { plan: d.plan });
            });
            else once('cg_ev_paid_' + id, () => { track('pro_paid', { plan: d.plan, from: 'checkout' }); track('purchase', { currency: 'USD' }); });
          }).catch(() => {});
        }
        if (currentUser && currentUser.plan === 'pro') $('pricingLead').textContent = 'You’re on Pro. Thank you for supporting ChartGauge.';
      }
    }, 2500);
  } else if (billing === 'cancel') {
    showView('pricing');
  } else if (params.get('manage') === '1') {
    // The link in every subscription email: straight to the panel where
    // Cancel is the first button. Signed out, sign in first, then it opens.
    showView('pricing');
    (async () => { for (let i = 0; i < 20 && !authResolved; i++) await new Promise(r => setTimeout(r, 250));
      if (currentUser) openManage(); else openAuth('login'); })();
  } else if (deep) { goAnalyze(deep.toUpperCase()); }
  else routeFromPath(true);          // the path decides the opening view
})();

// ---- Keyboard and screen-reader support ----
// Kept apart from the views so every render path gets it without each one
// having to remember.
function announce(msg) {
  const el = document.getElementById('srAnnounce');
  if (!el) return;
  el.textContent = '';
  setTimeout(() => { el.textContent = msg; }, 50);
}
(function a11y() {
  // Things that open a stock or remove a chip on click, drawn as divs and
  // spans by several renderers, become focusable buttons for the keyboard:
  // Enter or Space does what a click does.
  const CLICKABLE = '.quote-card, .rk, .mover, .alert-sym, #compareResult thead th[data-s], .wl-chip, .wl-chip .x, tr[tabindex="0"]';
  const mark = (root) => {
    root.querySelectorAll(CLICKABLE).forEach(el => {
      if (el.matches('a, button')) return;
      if (!el.hasAttribute('tabindex')) el.setAttribute('tabindex', '0');
      if (!el.hasAttribute('role') && el.tagName !== 'TR') el.setAttribute('role', 'button');
      if (el.classList.contains('x') && !el.hasAttribute('aria-label')) el.setAttribute('aria-label', 'Remove ' + (el.dataset.x || ''));
    });
  };
  mark(document);
  new MutationObserver((list) => { for (const m of list) m.addedNodes.forEach(n => { if (n.nodeType === 1) { if (n.matches(CLICKABLE)) mark(n.parentNode || document); mark(n); } }); })
    .observe(document.body, { childList: true, subtree: true });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const el = e.target;
    if (!el || !el.matches || !el.matches(CLICKABLE) || el.matches('a, button, input, select, textarea')) return;
    e.preventDefault();
    el.click();
  });

  // Every .modal-overlay is a modal dialog: named by its heading, Escape
  // closes it (when it has a close button), Tab stays inside it, and focus
  // goes back where it was when it closes.
  let lastOutside = null;
  document.addEventListener('focusin', (e) => { if (!e.target.closest('.modal-overlay')) lastOutside = e.target; });
  const openModal = () => [...document.querySelectorAll('.modal-overlay')].find(m => !m.classList.contains('hidden'));
  document.querySelectorAll('.modal-overlay').forEach(m => {
    const box = m.querySelector('.modal') || m;
    box.setAttribute('role', 'dialog'); box.setAttribute('aria-modal', 'true');
    const h = box.querySelector('.modal-title, h2');
    if (h) { if (!h.id) h.id = m.id + 'Heading'; box.setAttribute('aria-labelledby', h.id); }
    let wasOpen = !m.classList.contains('hidden');
    new MutationObserver(() => {
      const open = !m.classList.contains('hidden');
      if (wasOpen && !open && lastOutside && document.contains(lastOutside)) { try { lastOutside.focus(); } catch (e) {} }
      wasOpen = open;
    }).observe(m, { attributes: true, attributeFilter: ['class'] });
  });
  document.addEventListener('keydown', (e) => {
    const m = openModal(); if (!m) return;
    if (e.key === 'Escape') { const x = m.querySelector('.modal-x'); if (x) { e.preventDefault(); x.click(); } return; }
    if (e.key !== 'Tab') return;
    const f = [...m.querySelectorAll('a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"])')]
      .filter(x => !x.disabled && x.offsetParent !== null);
    if (!f.length) return;
    const first = f[0], last = f[f.length - 1];
    if (!m.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
    else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  });
})();
