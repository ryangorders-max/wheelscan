import React, { useEffect, useRef, useState, useCallback } from 'react';

// ─── API base URL ────────────────────────────────────────────────────────────
// In production (npm run build) set REACT_APP_API_URL in .env.production.
// In development the CRA proxy (package.json "proxy") forwards /api calls,
// so we use an empty string and rely on relative paths.
const API = process.env.REACT_APP_API_URL || 'http://127.0.0.1:8000';

// ─── Passcode ────────────────────────────────────────────────────────────────
// When WHEELSCAN_PASSCODE is set on the backend, every API call must carry it.
// It's asked for once per device and kept in this browser's storage; any 401
// brings the passcode screen back (e.g. after you change it).
const AUTH_STORAGE_KEY = 'wheelscanKey';
function readPasscode() { try { return localStorage.getItem(AUTH_STORAGE_KEY) || ''; } catch { return ''; } }
function writePasscode(v) { try { localStorage.setItem(AUTH_STORAGE_KEY, v); } catch { /* private mode */ } }
let memoryPasscode = '';
if (typeof window !== 'undefined' && !window.__wheelscanFetch) {
  const origFetch = window.fetch.bind(window);
  window.fetch = (input, init = {}) => {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    if (!url.startsWith(API)) return origFetch(input, init);
    const headers = new Headers(init.headers || {});
    const key = readPasscode() || memoryPasscode;
    if (key) headers.set('X-WheelScan-Key', key);
    return origFetch(input, { ...init, headers }).then(r => {
      if (r.status === 401) window.dispatchEvent(new Event('wheelscan-auth'));
      return r;
    });
  };
  window.__wheelscanFetch = true;
}

// ─── helpers ────────────────────────────────────────────────────────────────

const fmt = {
  dollar: v => v != null ? `$${Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '—',
  collat: v => v != null ? `$${Number(v).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 })}` : '—',
  pct2:   v => v != null ? `${Number(v).toFixed(2)}%` : '—',
  pct1:   v => v != null ? `${Number(v).toFixed(1)}%` : '—',
  num:    v => v != null ? String(v) : '—',
};

// Last trade + today's volume + market width under a premium. The mid is only
// a fair price when people are trading near it: a 40% spread with no prints
// today means the mid is a guess, so say so.
function tradeLine(c) {
  if (!c) return null;
  const parts = [];
  if (c.bid > 0 && c.ask > 0) parts.push(`${fmt.dollar(c.bid)}–${fmt.dollar(c.ask)}`);
  parts.push(c.last != null ? `last ${fmt.dollar(c.last)}` : 'no last');
  if (c.volume != null) parts.push(`vol ${c.volume}`);
  return parts.join(' · ');
}

function LiquidityTag({ c }) {
  if (!c) return null;
  if (c.volume === 0 && c.wideSpread)
    return <span className="ml-1 text-[10px] px-1 rounded bg-red-900/60 text-red-300" title={`No trades today and a ${c.spreadPct}% wide market: the mid is not a real price`}>no trades · wide</span>;
  if (c.volume === 0)
    return <span className="ml-1 text-[10px] px-1 rounded bg-orange-900/60 text-orange-300" title="Nothing traded at this strike today">no trades</span>;
  if (c.wideSpread)
    return <span className="ml-1 text-[10px] px-1 rounded bg-orange-900/60 text-orange-300" title={`Bid-ask spread is ${c.spreadPct}% of the mid: expect to fill well below it`}>wide {Math.round(c.spreadPct)}%</span>;
  return null;
}

function chevron(dir) { return dir === 'asc' ? ' ▲' : ' ▼'; }

function formatExp(exp) {
  // "2025-07-17" → "Jul 17"
  if (!exp) return '—';
  const d = new Date(exp + 'T12:00:00');
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

// hue 0=red → 60=yellow → 120=green, dark-theme saturation/lightness
function heatColor(normalized, exceedsCap) {
  if (exceedsCap) return 'hsl(0,0%,11%)';
  const hue = Math.round(normalized * 120);
  return `hsl(${hue},60%,21%)`;
}

// ─── shared sub-components ───────────────────────────────────────────────────

function Spinner({ label = 'Scanning…' }) {
  return (
    <div className="flex items-center gap-2 text-indigo-400 text-sm">
      <svg className="animate-spin h-4 w-4" viewBox="0 0 24 24" fill="none">
        <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
        <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z" />
      </svg>
      {label}
    </div>
  );
}

function SortableTh({ col, label, sortKey, sortDir, onSort }) {
  const active = sortKey === col;
  return (
    <th
      onClick={() => onSort(col)}
      className={`px-3 py-2 text-left text-xs font-semibold uppercase tracking-wide cursor-pointer select-none whitespace-nowrap
        ${active ? 'text-indigo-300' : 'text-gray-400'} hover:text-indigo-200`}
    >
      {label}{active ? chevron(sortDir) : ''}
    </th>
  );
}

// ─── contract card (Watchlist tab) ──────────────────────────────────────────

function ContractCard({ result, onClose }) {
  if (!result) return null;
  const { symbol, price, iv30, earningsDate, contract: c, error, errorMessage, dataSource, schwabError } = result;
  return (
    <div className="mt-4 bg-gray-800 border border-gray-700 rounded-xl p-4 relative">
      <button onClick={onClose}
        className="absolute top-3 right-3 text-gray-500 hover:text-gray-300 text-lg leading-none">×</button>
      {error ? (
        <p className="text-red-400 text-sm">{symbol}: {errorMessage || 'Error fetching data'}</p>
      ) : (
        <>
          <div className="flex items-baseline gap-3 mb-3">
            <span className="font-mono font-bold text-white text-lg">{symbol}</span>
            <span className="font-mono text-gray-400 text-sm">{fmt.dollar(price)}</span>
            {iv30 != null && <span className="text-xs text-gray-500">IV30 {fmt.pct1(iv30)}</span>}
            {earningsDate && <span className="text-xs text-gray-500">Earnings {earningsDate}</span>}
            <SourceBadge source={dataSource} error={schwabError} />
          </div>
          {c ? (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              {[
                ['Strike', fmt.dollar(c.strike)], ['Expiration', c.expiration ?? '—'],
                ['DTE', fmt.num(c.dte)],          ['Premium', fmt.dollar(c.mid)],
                ['Last / vol today', `${fmt.dollar(c.last)} / ${fmt.num(c.volume)}`],
                ['Bid–ask', c.bid > 0 && c.ask > 0 ? `${fmt.dollar(c.bid)}–${fmt.dollar(c.ask)}${c.spreadPct != null ? ` (${Math.round(c.spreadPct)}%)` : ''}` : '—'],
                ['Collateral', fmt.collat(c.collateralRequired)],
                ['ROC', fmt.pct2(c.roc)],          ['Ann ROC', fmt.pct1(c.rocAnnualized)],
                ['IV', fmt.pct1(c.impliedVolatility)],
              ].map(([label, val]) => (
                <div key={label} className="bg-gray-900 rounded-lg px-3 py-2">
                  <div className="text-[10px] uppercase tracking-wide text-gray-500">{label}</div>
                  <div className="font-mono text-indigo-300 text-sm mt-0.5">{val}</div>
                </div>
              ))}
              {c.exceedsCollateralCap && <div className="col-span-full text-xs text-yellow-400 mt-1">⚠️ Exceeds collateral cap</div>}
              {c.earningsInWindow    && <div className="col-span-full text-xs text-orange-400 mt-1">⚠ Earnings fall within expiration window</div>}
            </div>
          ) : (
            <p className="text-gray-500 text-sm">No qualifying contract found.</p>
          )}
        </>
      )}
    </div>
  );
}

function SourceBadge({ source, error }) {
  if (!source) return null;
  const live = source === 'schwab';
  return (
    <span title={live ? 'Option chain from Schwab' : `Schwab unavailable — using yfinance${error ? `: ${error}` : ''}`}
      className={`text-[10px] font-medium uppercase tracking-wide px-1.5 py-0.5 rounded ${live ? 'bg-green-900/60 text-green-300' : 'bg-amber-900/60 text-amber-300'}`}>
      {live ? 'Schwab' : 'yfinance'}
    </span>
  );
}

function CoveredCallCard({ result, onClose }) {
  if (!result) return null;
  const { symbol, price, costBasis, shares, unrealizedPnlPct, iv30, earningsDate, contract: c, error, errorMessage, dataSource, schwabError } = result;
  return (
    <div className="mt-4 bg-gray-800 border border-gray-700 rounded-xl p-4 relative">
      <button onClick={onClose}
        className="absolute top-3 right-3 text-gray-500 hover:text-gray-300 text-lg leading-none">×</button>
      {error ? (
        <p className="text-red-400 text-sm">{symbol}: {errorMessage || 'Error fetching data'}</p>
      ) : (
        <>
          <div className="flex items-baseline gap-3 mb-1">
            <span className="font-mono font-bold text-white text-lg">{symbol}</span>
            <span className="font-mono text-gray-400 text-sm">{fmt.dollar(price)}</span>
            {iv30 != null && <span className="text-xs text-gray-500">IV30 {fmt.pct1(iv30)}</span>}
            {earningsDate && <span className="text-xs text-gray-500">Earnings {earningsDate}</span>}
            <SourceBadge source={dataSource} error={schwabError} />
          </div>
          <div className="flex items-baseline gap-3 mb-3 text-xs text-gray-500">
            <span>Basis {fmt.dollar(costBasis)}</span>
            <span>{shares} sh</span>
            {unrealizedPnlPct != null && (
              <span className={unrealizedPnlPct >= 0 ? 'text-green-400' : 'text-red-400'}>
                {unrealizedPnlPct >= 0 ? '+' : ''}{unrealizedPnlPct.toFixed(1)}% unrealized
              </span>
            )}
          </div>
          {c ? (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              {[
                ['Strike', fmt.dollar(c.strike)], ['Expiration', c.expiration ?? '—'],
                ['DTE', fmt.num(c.dte)],          ['Premium', fmt.dollar(c.mid)],
                ['Last / vol today', `${fmt.dollar(c.last)} / ${fmt.num(c.volume)}`],
                ['Bid–ask', c.bid > 0 && c.ask > 0 ? `${fmt.dollar(c.bid)}–${fmt.dollar(c.ask)}${c.spreadPct != null ? ` (${Math.round(c.spreadPct)}%)` : ''}` : '—'],
                ['Premium Total', fmt.dollar(c.premiumTotal)],
                ['ROC (on basis)', fmt.pct2(c.roc)], ['Ann ROC', fmt.pct1(c.rocAnnualized)],
                ['If Called', fmt.pct2(c.totalReturnIfCalledPct)],
              ].map(([label, val]) => (
                <div key={label} className="bg-gray-900 rounded-lg px-3 py-2">
                  <div className="text-[10px] uppercase tracking-wide text-gray-500">{label}</div>
                  <div className="font-mono text-indigo-300 text-sm mt-0.5">{val}</div>
                </div>
              ))}
              {c.belowCostBasis   && <div className="col-span-full text-xs text-red-400 mt-1">⚠️ Strike is below your cost basis — assignment would realize a loss on shares</div>}
              {c.lowOpenInterest  && <div className="col-span-full text-xs text-yellow-400 mt-1">⚠️ Low open interest</div>}
              {c.earningsInWindow && <div className="col-span-full text-xs text-orange-400 mt-1">⚠ Earnings fall within expiration window</div>}
              {c.staleQuote       && <div className="col-span-full text-xs text-gray-400 mt-1">Premium is last/closing price — no live bid/ask (market closed)</div>}
            </div>
          ) : (
            <p className="text-gray-500 text-sm">No qualifying contract found{costBasis ? ' at or above cost basis' : ''}.</p>
          )}
        </>
      )}
    </div>
  );
}

// ─── HEATMAP PANEL ───────────────────────────────────────────────────────────

const HEATMAP_METRICS = [
  { key: 'roc',              label: 'ROC %',     fmt: v => `${v.toFixed(2)}%` },
  { key: 'rocAnnualized',    label: 'Ann ROC %', fmt: v => `${v.toFixed(1)}%` },
  { key: 'mid',              label: 'Premium',   fmt: v => `$${v.toFixed(2)}`  },
  { key: 'impliedVolatility',label: 'IV',        fmt: v => `${v.toFixed(0)}%` },
];

const CC_HEATMAP_METRICS = [
  { key: 'roc',                    label: 'ROC %',     fmt: v => `${v.toFixed(2)}%` },
  { key: 'rocAnnualized',          label: 'Ann ROC %', fmt: v => `${v.toFixed(1)}%` },
  { key: 'mid',                    label: 'Premium',   fmt: v => `$${v.toFixed(2)}`  },
  { key: 'totalReturnIfCalledPct', label: 'If Called', fmt: v => `${v.toFixed(1)}%` },
];

// left-border accent colors for pinned cards (index 0-3)
const PIN_COLORS = [
  { border: '#6366f1', label: 'indigo' },
  { border: '#22c55e', label: 'green'  },
  { border: '#eab308', label: 'yellow' },
  { border: '#ef4444', label: 'red'    },
];

// fields shown in a contract detail card
const DETAIL_FIELDS = [
  { key: 'dte',              label: 'DTE',        render: c => fmt.num(c.dte)                  },
  { key: 'mid',              label: 'Premium',    render: c => fmt.dollar(c.mid)               },
  { key: 'roc',              label: 'ROC %',      render: c => fmt.pct2(c.roc)                 },
  { key: 'rocAnnualized',    label: 'Ann ROC %',  render: c => fmt.pct1(c.rocAnnualized)       },
  { key: 'impliedVolatility',label: 'IV',         render: c => fmt.pct1(c.impliedVolatility)   },
  { key: 'collateralRequired',label:'Collateral', render: c => fmt.collat(c.collateralRequired)},
  { key: 'delta',            label: 'Delta',      render: c => c.delta != null ? c.delta.toFixed(3) : '—' },
  { key: 'last',             label: 'Last',       render: c => fmt.dollar(c.last)              },
  { key: 'volume',           label: 'Vol today',  render: c => fmt.num(c.volume)               },
  { key: 'spreadPct',        label: 'Spread',     render: c => fmt.pct1(c.spreadPct)           },
];

const CC_DETAIL_FIELDS = [
  { key: 'dte',                    label: 'DTE',         render: c => fmt.num(c.dte)               },
  { key: 'mid',                    label: 'Premium',     render: c => fmt.dollar(c.mid)            },
  { key: 'roc',                    label: 'ROC (basis)', render: c => fmt.pct2(c.roc)              },
  { key: 'rocAnnualized',          label: 'Ann ROC %',   render: c => fmt.pct1(c.rocAnnualized)    },
  { key: 'totalReturnIfCalledPct', label: 'If Called',   render: c => fmt.pct2(c.totalReturnIfCalledPct) },
  { key: 'impliedVolatility',      label: 'IV',          render: c => fmt.pct1(c.impliedVolatility)},
  { key: 'delta',                  label: 'Delta',       render: c => c.delta != null ? c.delta.toFixed(3) : '—' },
  { key: 'last',                   label: 'Last',        render: c => fmt.dollar(c.last)           },
  { key: 'volume',                 label: 'Vol today',   render: c => fmt.num(c.volume)            },
  { key: 'spreadPct',              label: 'Spread',      render: c => fmt.pct1(c.spreadPct)        },
];

// for the comparison summary: higher = better for all four
const CMP_FIELDS = ['roc','rocAnnualized','mid','impliedVolatility'];
const CMP_LABELS = { roc:'ROC %', rocAnnualized:'Ann ROC', mid:'Premium', impliedVolatility:'IV' };

function ContractDetailCard({ symbol, contract: c, accentColor, onClear, onPin, isPinned, showPinButton, fields = DETAIL_FIELDS }) {
  if (!c) return null;
  return (
    <div className="rounded-lg overflow-hidden border border-gray-700" style={{ borderLeftColor: accentColor, borderLeftWidth: 3 }}>
      {/* card header */}
      <div className="flex items-center justify-between px-3 py-2 bg-gray-800">
        <div className="flex items-baseline gap-2">
          <span className="font-mono font-bold text-white text-sm">{symbol}</span>
          <span className="font-mono text-gray-300 text-xs">${c.strike % 1 === 0 ? c.strike.toFixed(0) : c.strike.toFixed(1)}</span>
          <span className="font-mono text-gray-500 text-xs">{formatExp(c.expiration)}</span>
        </div>
        <div className="flex items-center gap-1.5">
          {showPinButton && !isPinned && (
            <button onClick={onPin}
              className="text-[10px] px-2 py-0.5 rounded bg-gray-700 hover:bg-indigo-700 text-gray-300 hover:text-white transition-colors">
              Pin
            </button>
          )}
          {onClear && (
            <button onClick={onClear}
              className="text-gray-600 hover:text-gray-300 text-sm leading-none w-5 h-5 flex items-center justify-center rounded hover:bg-gray-700 transition-colors">
              ✕
            </button>
          )}
        </div>
      </div>

      {/* fields grid */}
      <div className="grid grid-cols-2 gap-px bg-gray-800 p-2.5 pt-2">
        {fields.map(({ key, label, render }) => (
          <div key={key} className="flex justify-between items-baseline px-1 py-0.5">
            <span className="text-[10px] text-gray-500 uppercase tracking-wide">{label}</span>
            <span className="font-mono text-xs text-gray-200">{render(c)}</span>
          </div>
        ))}
      </div>

      {/* warnings */}
      {(c.exceedsCollateralCap || c.belowCostBasis || c.earningsInWindow) && (
        <div className="px-3 pb-2 flex flex-col gap-0.5">
          {c.exceedsCollateralCap && <span className="text-[10px] text-yellow-400">⚠️ Exceeds collateral cap</span>}
          {c.belowCostBasis       && <span className="text-[10px] text-red-400">⚠️ Below cost basis</span>}
          {c.earningsInWindow     && <span className="text-[10px] text-orange-400">⚠ Earnings in window</span>}
        </div>
      )}
    </div>
  );
}

function ComparisonSummary({ pinnedContracts }) {
  if (pinnedContracts.length < 2) return null;
  return (
    <div className="mt-2 rounded-lg border border-gray-700 overflow-hidden">
      <div className="px-3 py-1.5 bg-gray-800 text-[10px] uppercase tracking-wide text-gray-500">Best values</div>
      <div className="p-2 bg-gray-850 grid grid-cols-2 gap-px">
        {CMP_FIELDS.map(key => {
          const vals = pinnedContracts.map(c => c[key]).filter(v => v != null);
          if (!vals.length) return null;
          const best = Math.max(...vals);
          return (
            <div key={key} className="flex justify-between items-baseline px-1 py-0.5">
              <span className="text-[10px] text-gray-500">{CMP_LABELS[key]}</span>
              <div className="flex gap-1">
                {pinnedContracts.map((c, i) => {
                  const v = c[key];
                  const isBest = v != null && Math.abs(v - best) < 0.0001;
                  const color = PIN_COLORS[i % PIN_COLORS.length].border;
                  return (
                    <span key={i}
                      style={{ color: isBest ? '#4ade80' : '#6b7280', borderBottom: `1.5px solid ${color}` }}
                      className="font-mono text-[10px] pb-px">
                      {v != null ? (key === 'mid' ? `$${v.toFixed(2)}` : key === 'impliedVolatility' ? `${v.toFixed(0)}%` : `${v.toFixed(1)}%`) : '—'}
                    </span>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function HeatmapPanel({
  symbol,
  recommendedContract,
  fetchUrl = null,
  metrics = HEATMAP_METRICS,
  detailFields = DETAIL_FIELDS,
  capFlagKey = 'exceedsCollateralCap',
  capLabel = 'exceeds cap',
  title = 'Options Heatmap',
}) {
  const [data,       setData]       = useState(null);
  const [loading,    setLoading]    = useState(true);
  const [fetchErr,   setFetchErr]   = useState(null);
  const [metric,     setMetric]     = useState('roc');
  const [activeCell, setActiveCell] = useState(null);   // currently selected cell
  const [pinned,     setPinned]     = useState([]);     // array of contract objects, max 4
  const panelRef    = useRef(null);
  const rightRef    = useRef(null);

  // scroll panel into view when it mounts
  useEffect(() => {
    panelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setFetchErr(null);
    setData(null);
    setActiveCell(null);
    setPinned([]);
    fetch(fetchUrl || `${API}/heatmap/${symbol}`)
      .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
      .then(d  => { if (!cancelled) setData(d); })
      .catch(e => { if (!cancelled) setFetchErr(e.message); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [symbol, fetchUrl]);

  // scroll right panel back to top when active cell changes
  useEffect(() => {
    if (rightRef.current) rightRef.current.scrollTop = 0;
  }, [activeCell]);

  function pinContract(c) {
    if (pinned.length >= 4) return;
    const already = pinned.some(p => p.strike === c.strike && p.expiration === c.expiration);
    if (!already) setPinned(prev => [...prev, c]);
  }

  function unpinContract(c) {
    setPinned(prev => prev.filter(p => !(p.strike === c.strike && p.expiration === c.expiration)));
  }

  if (loading) return (
    <div className="bg-gray-900 border-t border-gray-800 p-5"><Spinner label="Loading heatmap…" /></div>
  );
  if (fetchErr) return (
    <div className="bg-gray-900 border-t border-gray-800 p-5 text-red-400 text-sm">Error: {fetchErr}</div>
  );
  if (!data || !data.contracts.length) return (
    <div className="bg-gray-900 border-t border-gray-800 p-5 text-gray-500 text-sm">No options data in 7–60 DTE range.</div>
  );

  const contracts  = data.contracts;
  const strikes    = [...new Set(contracts.map(c => c.strike))].sort((a, b) => b - a);
  const expirations = [...new Set(contracts.map(c => c.expiration))].sort();

  const lookup = {};
  for (const c of contracts) lookup[`${c.strike}|${c.expiration}`] = c;

  // find the strike closest to current price for the ATM marker
  // only label it ATM if it's actually near the money (within 5%) — on a deep
  // underwater covered-call view the closest shown strike can be 2x the price
  const nearest = data.price != null && strikes.length
    ? strikes.reduce((best, s) => Math.abs(s - data.price) < Math.abs(best - data.price) ? s : best, strikes[0])
    : null;
  const atmStrike = nearest != null && Math.abs(nearest - data.price) / data.price <= 0.05 ? nearest : null;

  const metricDef = metrics.find(m => m.key === metric) || metrics[0];
  const allVals   = contracts.map(c => c[metric]).filter(v => v != null && isFinite(v));
  const minVal    = Math.min(...allVals);
  const maxVal    = Math.max(...allVals);
  const valRange  = maxVal - minVal || 1;

  function normalize(v) { return (v - minVal) / valRange; }

  function isRec(c) {
    return recommendedContract &&
      c.strike === recommendedContract.strike &&
      c.expiration === recommendedContract.expiration;
  }

  function isCellActive(c) {
    return activeCell && c.strike === activeCell.strike && c.expiration === activeCell.expiration;
  }

  function isPinned(c) {
    return pinned.some(p => p.strike === c.strike && p.expiration === c.expiration);
  }

  function toggleCell(c) {
    setActiveCell(prev =>
      prev && prev.strike === c.strike && prev.expiration === c.expiration ? null : c
    );
  }

  return (
    <div ref={panelRef} className="bg-gray-900 border-t-2 border-indigo-800">

      {/* ── header bar ── */}
      <div className="flex flex-wrap items-center gap-3 px-4 pt-3 pb-2 border-b border-gray-800">
        <span className="font-mono font-bold text-white">{symbol}</span>
        {data.price != null && <span className="font-mono text-gray-400 text-sm">${data.price.toFixed(2)}</span>}
        <span className="text-gray-600 text-xs">{title} · DTE 7–60</span>
        <SourceBadge source={data.dataSource} error={data.schwabError} />
        <div className="ml-auto flex gap-0.5 bg-gray-800 rounded-lg p-0.5">
          {metrics.map(m => (
            <button key={m.key} onClick={() => { setMetric(m.key); }}
              className={`px-3 py-1 rounded-md text-xs font-medium transition-colors
                ${metric === m.key ? 'bg-indigo-600 text-white' : 'text-gray-400 hover:text-gray-200'}`}>
              {m.label}
            </button>
          ))}
        </div>
      </div>

      {/* ── body: grid (65%) + right panel (35%) ── */}
      <div className="flex" style={{ minHeight: 200 }}>

        {/* ── LEFT: grid ── */}
        <div className="flex flex-col" style={{ flex: '0 0 65%', minWidth: 0 }}>
          <div className="overflow-auto flex-1 p-3">
            <table className="border-collapse text-xs select-none" style={{ tableLayout: 'fixed' }}>
              <thead>
                <tr>
                  <th className="sticky left-0 z-10 bg-gray-900 w-16 px-2 py-1.5 text-right text-gray-600 font-normal">Strike</th>
                  {expirations.map(exp => {
                    const sample = contracts.find(c => c.expiration === exp);
                    return (
                      <th key={exp} className="w-16 px-1 py-1.5 text-center text-gray-500 font-normal whitespace-nowrap">
                        {formatExp(exp)}
                        <div className="text-[9px] text-gray-700">{sample ? `${sample.dte}d` : ''}</div>
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {strikes.map(strike => {
                  const isAtm = atmStrike != null && strike === atmStrike;
                  return (
                  <tr key={strike} style={isAtm ? { borderLeft: '2px solid #6366f1' } : { borderLeft: '2px solid transparent' }}>
                    <td className="sticky left-0 z-10 bg-gray-900 px-2 py-px text-right font-mono text-gray-400">
                      <span className={isAtm ? 'text-indigo-300' : ''}>
                        ${strike % 1 === 0 ? strike.toFixed(0) : strike.toFixed(1)}
                      </span>
                      {isAtm && <span className="ml-1 text-[9px] text-gray-600 font-sans">ATM</span>}
                    </td>
                    {expirations.map(exp => {
                      const c = lookup[`${strike}|${exp}`];
                      if (!c) return (
                        <td key={exp} className="px-1 py-px">
                          <div className="w-full h-7 rounded-sm" style={{ backgroundColor: 'hsl(0,0%,9%)' }} />
                        </td>
                      );
                      const v          = c[metric];
                      const norm       = v != null ? normalize(v) : 0;
                      const capFlag    = c[capFlagKey];
                      const bg         = heatColor(norm, capFlag);
                      const rec        = isRec(c);
                      const cellActive = isCellActive(c);
                      const pinned_c   = isPinned(c);
                      const textColor  = capFlag ? '#4b5563' : '#f3f4f6';
                      const outlineCol = rec ? 'rgba(255,255,255,0.85)'
                                       : cellActive ? 'rgba(99,102,241,0.95)'
                                       : pinned_c   ? 'rgba(34,197,94,0.7)'
                                       : 'none';
                      return (
                        <td key={exp} className="px-1 py-px">
                          <div
                            onClick={() => toggleCell(c)}
                            style={{
                              backgroundColor: bg, color: textColor,
                              outline: outlineCol !== 'none' ? `1.5px solid ${outlineCol}` : 'none',
                              outlineOffset: '-1px',
                              filter: cellActive ? 'brightness(1.3)' : undefined,
                            }}
                            className="w-full h-7 rounded-sm flex items-center justify-center cursor-pointer hover:brightness-125 transition-all relative"
                            title={`${symbol} $${strike} ${formatExp(exp)} · ${v != null ? metricDef.fmt(v) : '—'}`}
                          >
                            <span className="font-mono text-[10px] leading-none">
                              {v != null ? metricDef.fmt(v) : ''}
                            </span>
                            {c.earningsInWindow && (
                              <span className="absolute top-0 right-0.5 text-orange-400 text-[8px] leading-none">⚠</span>
                            )}
                            {pinned_c && (
                              <span className="absolute bottom-0 left-0.5 text-green-400 text-[8px] leading-none">●</span>
                            )}
                          </div>
                        </td>
                      );
                    })}
                  </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* legend */}
          <div className="flex items-center gap-2 px-4 pb-3 pt-1 text-[10px] text-gray-600 border-t border-gray-800/60">
            <span>Low</span>
            <div className="flex h-2 w-20 rounded overflow-hidden">
              {Array.from({ length: 20 }, (_, i) => (
                <div key={i} style={{ flex: 1, backgroundColor: `hsl(${Math.round(i / 19 * 120)},60%,21%)` }} />
              ))}
            </div>
            <span>High</span>
            <span className="mx-2 text-gray-800">│</span>
            <span style={{ outline: '1.5px solid rgba(255,255,255,0.8)', display: 'inline-block', width: 10, height: 10, borderRadius: 1 }} />
            <span className="ml-1">recommended</span>
            <span className="mx-2 text-gray-800">│</span>
            <div className="w-2.5 h-2.5 rounded-sm" style={{ backgroundColor: 'hsl(0,0%,11%)' }} />
            <span className="ml-1">{capLabel}</span>
            <span className="mx-2 text-gray-800">│</span>
            <span className="text-orange-400 text-xs">⚠</span>
            <span className="ml-0.5">earnings</span>
            <span className="mx-2 text-gray-800">│</span>
            <span className="text-green-400 text-xs">●</span>
            <span className="ml-0.5">pinned</span>
          </div>
        </div>

        {/* ── RIGHT PANEL ── */}
        <div
          ref={rightRef}
          className="border-l border-gray-800 overflow-y-auto"
          style={{ flex: '0 0 35%', maxHeight: 520 }}
        >
          <div className="p-3 flex flex-col gap-3">

            {/* ── Screener Pick (always present, cannot be removed) ── */}
            {recommendedContract ? (
              <div>
                <div className="text-[10px] uppercase tracking-wide text-gray-500 mb-1.5 px-0.5 flex items-center gap-1.5">
                  <span>📌 Screener Pick</span>
                </div>
                <ContractDetailCard
                  symbol={symbol}
                  contract={recommendedContract}
                  accentColor="#ffffff"
                  showPinButton={false}
                  isPinned={false}
                  onClear={null}
                  fields={detailFields}
                />
              </div>
            ) : (
              <div className="px-0.5">
                <div className="text-[10px] uppercase tracking-wide text-gray-500 mb-1.5">📌 Screener Pick</div>
                <p className="text-xs text-gray-600">No contract recommended under current config.</p>
              </div>
            )}

            {/* ── divider ── */}
            <div className="border-t border-gray-800" />

            {/* ── Selected cell ── */}
            {activeCell ? (
              <div>
                <div className="text-[10px] uppercase tracking-wide text-gray-500 mb-1.5 px-0.5">Selected</div>
                <ContractDetailCard
                  symbol={symbol}
                  contract={activeCell}
                  accentColor="#6366f1"
                  showPinButton={pinned.length < 4}
                  isPinned={isPinned(activeCell)}
                  onPin={() => pinContract(activeCell)}
                  onClear={() => setActiveCell(null)}
                  fields={detailFields}
                />
              </div>
            ) : (
              <p className="text-xs text-gray-600 px-0.5">Click a cell to see contract details</p>
            )}

            {/* ── Pinned comparison cards ── */}
            {pinned.length > 0 && (
              <div>
                <div className="text-[10px] uppercase tracking-wide text-gray-500 mb-1.5 px-0.5 flex items-center justify-between">
                  <span>Pinned ({pinned.length}/4)</span>
                  {pinned.length > 1 && (
                    <button onClick={() => setPinned([])}
                      className="text-gray-600 hover:text-gray-400 text-[10px] transition-colors">
                      Clear all
                    </button>
                  )}
                </div>
                <div className="flex flex-col gap-2">
                  {pinned.map((c, i) => (
                    <ContractDetailCard
                      key={`${c.strike}|${c.expiration}`}
                      symbol={symbol}
                      contract={c}
                      accentColor={PIN_COLORS[i % PIN_COLORS.length].border}
                      showPinButton={false}
                      isPinned={true}
                      onClear={() => unpinContract(c)}
                      fields={detailFields}
                    />
                  ))}
                </div>
                <ComparisonSummary pinnedContracts={pinned} />
              </div>
            )}

          </div>
        </div>

      </div>
    </div>
  );
}

// ─── AI COUNCIL ──────────────────────────────────────────────────────────────
// Streams POST /council/{symbol} (Server-Sent Events): context → 3 opinions as
// each model finishes → synthesis (disagreement map) → done (cost).

const COUNCIL_MODELS = [
  { key: 'claude', label: 'Claude', color: 'text-orange-300', border: 'border-orange-800/60' },
  { key: 'openai', label: 'GPT',    color: 'text-emerald-300', border: 'border-emerald-800/60' },
  { key: 'gemini', label: 'Gemini', color: 'text-sky-300',     border: 'border-sky-800/60' },
];
const COUNCIL_LABEL = Object.fromEntries(COUNCIL_MODELS.map(m => [m.key, m.label]));
const VERDICT_STYLE = {
  sell_put: 'bg-green-900/60 text-green-300',
  wait:     'bg-yellow-900/60 text-yellow-300',
  pass:     'bg-red-900/60 text-red-300',
  // covered-call mode
  sell_call_above_basis: 'bg-green-900/60 text-green-300',
  sell_call_below_basis: 'bg-orange-900/60 text-orange-300',
  hold:                  'bg-yellow-900/60 text-yellow-300',
  exit:                  'bg-red-900/60 text-red-300',
};
const VERDICT_LABEL = {
  sell_put: 'sell put', sell_call_above_basis: 'call ≥ basis', sell_call_below_basis: 'call < basis',
};

async function streamCouncil(path, body, onEvent, signal) {
  const res = await fetch(`${API}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      let event = 'message', data = '';
      for (const line of block.split('\n')) {
        if (line.startsWith('event: ')) event = line.slice(7);
        else if (line.startsWith('data: ')) data += line.slice(6);
      }
      if (data) onEvent(event, JSON.parse(data));
    }
  }
}

function Score({ label, value }) {
  const cls = value == null ? 'text-gray-500' : value >= 7 ? 'text-green-400' : value >= 5 ? 'text-yellow-400' : 'text-red-400';
  return (
    <div className="bg-gray-900 rounded px-2 py-1">
      <div className="text-[9px] uppercase tracking-wide text-gray-500">{label}</div>
      <div className={`font-mono text-sm ${cls}`}>{value ?? '—'}{value != null && <span className="text-gray-600">/10</span>}</div>
    </div>
  );
}

function OpinionCard({ meta, op, mode }) {
  const r = op?.result;
  const cc = mode === 'cc';
  return (
    <div className={`bg-gray-800/70 border ${meta.border} rounded-xl p-3 flex flex-col gap-2 min-w-0`}>
      <div className="flex items-center gap-2">
        <span className={`font-semibold ${meta.color}`}>{meta.label}</span>
        {op?.model && <span className="text-[10px] text-gray-500 font-mono truncate">{op.model}</span>}
        {r?.verdict && (
          <span className={`ml-auto text-[10px] font-semibold uppercase px-1.5 py-0.5 rounded ${VERDICT_STYLE[r.verdict] || 'bg-gray-700 text-gray-300'}`}>
            {VERDICT_LABEL[r.verdict] || String(r.verdict).replace(/_/g, ' ')}
          </span>
        )}
      </div>

      {!op && <Spinner label="Thinking…" />}
      {op?.error && <p className={`text-xs ${op.skipped ? 'text-gray-500' : 'text-red-400'}`}>{op.error}</p>}

      {r && (
        <>
          <div className="grid grid-cols-3 gap-1.5">
            <Score label="Conviction" value={r.conviction} />
            {cc
              ? <Score label="Buy it today?" value={r.still_own_conviction} />
              : <Score label="Own it?" value={r.assignment_comfort} />}
            <div className="bg-gray-900 rounded px-2 py-1">
              <div className="text-[9px] uppercase tracking-wide text-gray-500">{cc ? 'Floor / upside' : 'Floor'}</div>
              <div className="font-mono text-sm text-indigo-300">
                {fmt.dollar(r.fair_value_floor)}{cc && r.upside_target != null && <span className="text-gray-400"> / {fmt.dollar(r.upside_target)}</span>}
              </div>
            </div>
          </div>
          {r.floor_reasoning && <p className="text-xs text-gray-400">{r.floor_reasoning}</p>}
          <div className="text-xs">
            <div className="text-green-400/80 font-semibold mb-0.5">Bull</div>
            <ul className="list-disc pl-4 text-gray-300 space-y-0.5">{(r.bull_case || []).map((b, i) => <li key={i}>{b}</li>)}</ul>
          </div>
          <div className="text-xs">
            <div className="text-red-400/80 font-semibold mb-0.5">Bear</div>
            <ul className="list-disc pl-4 text-gray-300 space-y-0.5">{(r.bear_case || []).map((b, i) => <li key={i}>{b}</li>)}</ul>
          </div>
          {r.key_risk && <p className="text-xs text-orange-300"><span className="font-semibold">Key risk:</span> {r.key_risk}</p>}
          {r.better_strike != null && <p className="text-xs text-gray-400">{cc ? 'Would sell the' : 'Would prefer strike'} <span className="font-mono text-indigo-300">{fmt.dollar(r.better_strike)}</span>{cc ? ' call' : ''}</p>}
          {r.stale_knowledge_flags?.length > 0 && (
            <p className="text-[11px] text-amber-400/80">⚠ From memory, may be stale: {r.stale_knowledge_flags.join('; ')}</p>
          )}
          <div className="text-[10px] text-gray-600 font-mono mt-auto">
            {op.seconds}s · {op.tokensIn}→{op.tokensOut} tok · {op.costUSD != null ? `$${op.costUSD.toFixed(4)}` : 'cost ?'}
          </div>
        </>
      )}
    </div>
  );
}

function SynthesisBlock({ syn, mode }) {
  const cc = mode === 'cc';
  if (!syn) return null;
  const s = syn.spread || {};
  const m = syn.map;
  const range = (x, money) => x ? `${money ? fmt.dollar(x.min) : x.min} – ${money ? fmt.dollar(x.max) : x.max}` : '—';
  return (
    <div className="bg-indigo-950/30 border border-indigo-800/50 rounded-xl p-4 flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <span className="font-semibold text-indigo-300">Where they disagree</span>
        {s.unanimous && <span className="text-[10px] uppercase px-1.5 py-0.5 rounded bg-gray-700 text-gray-300" title="Models trained on similar data often share blind spots">unanimous — weak evidence</span>}
        {syn.model && <span className="ml-auto text-[10px] text-gray-500 font-mono" title={syn.fallback ? 'Preferred referee was unavailable' : undefined}>referee: {syn.model}{syn.fallback ? ' (fallback)' : ''}</span>}
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
        <div className="bg-gray-900 rounded px-2 py-1.5"><div className="text-[9px] uppercase text-gray-500">Conviction range</div><div className="font-mono text-gray-200">{range(s.conviction)}</div></div>
        <div className="bg-gray-900 rounded px-2 py-1.5"><div className="text-[9px] uppercase text-gray-500">{cc ? 'Buy-it-today range' : 'Own-it range'}</div><div className="font-mono text-gray-200">{range(s.assignmentComfort)}</div></div>
        <div className="bg-gray-900 rounded px-2 py-1.5"><div className="text-[9px] uppercase text-gray-500">Floor range</div><div className="font-mono text-gray-200">{range(s.floor, true)}</div></div>
        <div className="bg-gray-900 rounded px-2 py-1.5" title={cc ? "How far each model's floor sits below your cost basis" : "Negative = model's floor is below your breakeven"}>
          <div className="text-[9px] uppercase text-gray-500">{cc ? 'Floor vs cost basis' : 'Floor vs breakeven'}</div>
          <div className="font-mono">
            {Object.entries(s.floorVsBreakevenPct || {}).map(([k, v]) => (
              <span key={k} className={`mr-2 ${v < 0 ? 'text-red-400' : 'text-green-400'}`}>{COUNCIL_LABEL[k] || k} {v > 0 ? '+' : ''}{v}%</span>
            ))}
          </div>
        </div>
      </div>

      {syn.error && <p className="text-xs text-red-400">{syn.error}</p>}

      {m && (
        <>
          {m.question_to_resolve && (
            <div className="bg-amber-950/40 border border-amber-800/50 rounded-lg px-3 py-2 text-sm text-amber-200">
              <span className="font-semibold">Check before trading:</span> {m.question_to_resolve}
            </div>
          )}
          {(m.disagreements || []).map((d, i) => (
            <div key={i} className="text-xs">
              <div className="font-semibold text-gray-200">{d.topic}</div>
              <div className="flex flex-col gap-0.5 mt-0.5">
                {Object.entries(d.positions || {}).map(([k, v]) => (
                  <div key={k}><span className="text-gray-500 font-semibold">{COUNCIL_LABEL[k] || k}:</span> <span className="text-gray-300">{v}</span></div>
                ))}
              </div>
              {d.why_it_matters && <div className="text-gray-500 italic mt-0.5">{d.why_it_matters}</div>}
            </div>
          ))}
          {m.consensus?.length > 0 && (
            <div className="text-xs"><span className="font-semibold text-gray-400">Agree on:</span> <span className="text-gray-400">{m.consensus.join(' · ')}</span></div>
          )}
          {m.unverified_claims?.length > 0 && (
            <div className="text-xs">
              <div className="font-semibold text-amber-400/90 mb-0.5">Verify these</div>
              <ul className="list-disc pl-4 text-gray-400 space-y-0.5">
                {m.unverified_claims.map((u, i) => (
                  <li key={i}>{u.claim} <span className="text-gray-600">({(u.from || []).map(k => COUNCIL_LABEL[k] || k).join(', ')})</span>{u.check && <span className="text-gray-500"> — {u.check}</span>}</li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function CouncilPanel({ symbol, contract, onClose, mode = 'put', position = null }) {
  const cc = mode === 'cc';
  const [ctx,       setCtx]       = useState(null);
  const [opinions,  setOpinions]  = useState({});
  const [synthesis, setSynthesis] = useState(null);
  const [done,      setDone]      = useState(null);
  const [err,       setErr]       = useState(null);
  const [running,   setRunning]   = useState(false);
  const ctrlRef = useRef(null);

  const run = useCallback(async (force = false) => {
    if (ctrlRef.current) ctrlRef.current.abort();
    const ctrl = new AbortController();
    ctrlRef.current = ctrl;
    setCtx(null); setOpinions({}); setSynthesis(null); setDone(null); setErr(null); setRunning(true);
    try {
      const path = cc ? `/council/cc/${symbol}` : `/council/${symbol}`;
      const body = cc ? { costBasis: position.costBasis, shares: position.shares, force } : { contract, force };
      await streamCouncil(path, body, (event, data) => {
        if (event === 'context')   setCtx(data);
        if (event === 'opinion')   setOpinions(prev => ({ ...prev, [data.provider]: data }));
        if (event === 'synthesis') setSynthesis(data);
        if (event === 'done')      { setDone(data); window.dispatchEvent(new Event('council-done')); }
        if (event === 'error')     setErr(data.message);
      }, ctrl.signal);
    } catch (e) {
      if (e.name !== 'AbortError') setErr(e.message);
    } finally {
      setRunning(false);
    }
  }, [symbol, contract, cc, position?.costBasis, position?.shares]);

  useEffect(() => { run(false); return () => ctrlRef.current?.abort(); }, [run]);

  const c = ctx?.contract || contract;
  const d = ctx?.derived || {};
  return (
    <div className="bg-gray-900/80 px-4 py-4 flex flex-col gap-3">
      <div className="flex items-center gap-3 flex-wrap">
        <span className="font-semibold text-white">AI Council</span>
        <span className="font-mono text-sm text-gray-300">
          {cc ? `${symbol} · hold, call or exit?` : `${symbol} ${c ? `${fmt.dollar(c.strike)}P ${formatExp(c.expiration)}` : ''}`}
        </span>
        {cc && d.unrealizedPnlPct != null && (
          <span className="text-xs text-red-400">
            {d.unrealizedPnlPct}% (−${Math.abs(d.unrealizedPnlUSD).toLocaleString('en-US', { maximumFractionDigits: 0 })}) · needs +{d.recoveryNeededPct}% to get back to {fmt.dollar(ctx.existingPosition?.costBasis)}
          </span>
        )}
        {!cc && d.breakeven != null && (
          <span className="text-xs text-gray-500">breakeven <span className="font-mono text-gray-300">{fmt.dollar(d.breakeven)}</span> ({d.breakevenDiscountPct}% below spot)</span>
        )}
        {!cc && ctx?.existingPosition && (
          <span className="text-xs text-amber-400">already own {ctx.existingPosition.shares} @ {fmt.dollar(ctx.existingPosition.costBasis)}</span>
        )}
        {ctx && <SourceBadge source={ctx.dataSource} />}
        <div className="ml-auto flex items-center gap-2">
          {done && (
            <span className="text-[11px] text-gray-500 font-mono">
              {done.cached ? 'cached today · $0' : `run $${done.runCostUSD.toFixed(3)}`} · month ${done.monthSpendUSD?.toFixed(2)} / ${done.capUSD}
            </span>
          )}
          <button disabled={running} onClick={() => run(true)}
            className="px-2 py-1 text-xs rounded bg-gray-700 hover:bg-gray-600 disabled:opacity-40 text-gray-200"
            title="Ignore today's cache and pay for a fresh run">↻ Re-run</button>
          <button onClick={onClose} className="text-gray-500 hover:text-gray-300 text-lg leading-none">×</button>
        </div>
      </div>

      {cc && ctx && (
        <div className="flex flex-wrap gap-2 text-xs">
          {[['Call ≥ basis', ctx.contract, d.aboveBasis], ['Call < basis (target delta)', ctx.belowBasisContract, d.belowBasis]].map(([label, k, x]) => (
            <div key={label} className="bg-gray-800 rounded-lg px-3 py-1.5">
              <span className="text-gray-500">{label}: </span>
              {k ? (
                <span className="font-mono text-gray-200">
                  {fmt.dollar(k.strike)}C {formatExp(k.expiration)} · {fmt.dollar(x?.premiumUSD)} premium ·{' '}
                  <span className={x?.lockedInPnlIfCalledUSD < 0 ? 'text-red-400' : 'text-green-400'}>
                    {x?.lockedInPnlIfCalledUSD < 0 ? 'locks in ' : 'if called '}{fmt.dollar(x?.lockedInPnlIfCalledUSD)}
                  </span>
                </span>
              ) : <span className="text-gray-500">none in your DTE range</span>}
            </div>
          ))}
        </div>
      )}
      {err && <p className="text-sm text-red-400">{err}</p>}
      {!ctx && !err && running && <Spinner label="Pulling live data…" />}

      {ctx && (
        <>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            {COUNCIL_MODELS.map(m => <OpinionCard key={m.key} meta={m} op={opinions[m.key]} mode={mode} />)}
          </div>
          {synthesis
            ? <SynthesisBlock syn={synthesis} mode={mode} />
            : running && Object.keys(opinions).length === COUNCIL_MODELS.length && <Spinner label="Mapping disagreements…" />}
        </>
      )}
      <p className="text-[10px] text-gray-600">Model opinions, not advice. Agreement between models is weak evidence — they share training data and blind spots.</p>
    </div>
  );
}

// Month-to-date AI spend badge (top bar). Refreshes on load and after each council run.
function CouncilSpend() {
  const [u,    setU]    = useState(null);
  const [open, setOpen] = useState(false);

  const load = useCallback(() => {
    fetch(`${API}/council/usage`, { cache: 'no-store' }).then(r => r.ok ? r.json() : null).then(setU).catch(() => {});
  }, []);
  useEffect(() => {
    load();
    window.addEventListener('council-done', load);
    return () => window.removeEventListener('council-done', load);
  }, [load]);

  if (!u) return null;
  const pct = u.capUSD ? u.spendUSD / u.capUSD : 0;
  const tone = pct >= 0.8 ? 'text-red-400' : pct >= 0.5 ? 'text-yellow-400' : 'text-green-400';
  const money = v => v == null ? '—' : `$${Number(v).toFixed(2)}`;
  return (
    <div className="relative">
      <button onClick={() => setOpen(o => !o)}
        className="flex flex-col items-start px-3 py-1 rounded-lg bg-gray-800 hover:bg-gray-700 border border-gray-700"
        title="AI Council spend this month">
        <span className="text-[10px] uppercase tracking-wide text-gray-500">Tooling cost · {u.month}</span>
        <span className="font-mono text-sm text-gray-200">
          {money(u.toolingTotalUSD ?? u.spendUSD)}
          <span className={`ml-1.5 text-[11px] ${tone}`} title="AI spend vs monthly cap">AI {money(u.spendUSD)}/{money(u.capUSD)}</span>
        </span>
      </button>
      {open && (
        <div className="absolute right-0 mt-2 w-80 bg-gray-900 border border-gray-700 rounded-xl shadow-xl p-3 text-xs z-30 flex flex-col gap-2">
          <div className="grid grid-cols-2 gap-2">
            {[
              ['Tooling so far', money(u.toolingTotalUSD)], ['Tooling projected', money(u.toolingProjectedUSD)],
              ['AI spent', money(u.spendUSD)], ['AI projected', money(u.projectedMonthUSD)],
              ['Runs', u.runs], ['Avg per run', u.avgPerRunUSD != null ? `$${u.avgPerRunUSD.toFixed(3)}` : '—'],
            ].map(([l, v]) => (
              <div key={l} className="bg-gray-800 rounded px-2 py-1.5">
                <div className="text-[9px] uppercase text-gray-500">{l}</div>
                <div className="font-mono text-gray-200">{v}</div>
              </div>
            ))}
          </div>
          {Object.keys(u.fixedCosts || {}).length > 0 && (
            <div>
              <div className="text-[9px] uppercase text-gray-500 mb-1">Fixed monthly</div>
              {Object.entries(u.fixedCosts).map(([n, c]) => (
                <div key={n} className="flex justify-between font-mono text-gray-300"><span>{n}</span><span>${c.toFixed(2)}</span></div>
              ))}
            </div>
          )}
          {Object.keys(u.byModel || {}).length > 0 && (
            <div>
              <div className="text-[9px] uppercase text-gray-500 mb-1">By model</div>
              {Object.entries(u.byModel).map(([m, c]) => (
                <div key={m} className="flex justify-between font-mono text-gray-300">
                  <span className="truncate mr-2">{m}{u.freeProviders?.some(p => m.startsWith(p === 'openai' ? 'gpt' : p)) ? ' (free)' : ''}</span><span>${c.toFixed(3)}</span>
                </div>
              ))}
            </div>
          )}
          {u.freeTierSavingsUSD > 0 && <div className="text-gray-500">Free tier saved ${u.freeTierSavingsUSD.toFixed(3)} this month</div>}
          {u.history?.length > 0 && (
            <div>
              <div className="text-[9px] uppercase text-gray-500 mb-1">History</div>
              {u.history.map(h => (
                <div key={h.month} className="flex justify-between font-mono text-gray-400">
                  <span>{h.month}</span><span title={`AI $${h.spendUSD.toFixed(2)} + fixed`}>{h.runs} run{h.runs === 1 ? '' : 's'} · ${(h.totalUSD ?? h.spendUSD).toFixed(2)}</span>
                </div>
              ))}
            </div>
          )}
          <div className="text-[10px] text-gray-600">AI is estimated from token counts × list prices; fixed costs are what you set in TOOLING_FIXED_COSTS. Your invoices are the source of truth.</div>
        </div>
      )}
    </div>
  );
}

// ─── SCREENER TABLE COLUMNS ──────────────────────────────────────────────────

const COLUMNS = [
  { col: 'symbol',        label: 'Symbol' },
  { col: 'price',         label: 'Price' },
  { col: 'iv30',          label: 'IV30' },
  { col: 'strike',        label: 'Strike' },
  { col: 'expiration',    label: 'Expiration' },
  { col: 'dte',           label: 'DTE' },
  { col: 'collateral',    label: 'Collateral' },
  { col: 'mid',           label: 'Premium' },
  { col: 'roc',           label: 'ROC %' },
  { col: 'rocAnnualized', label: 'Ann ROC %' },
  { col: 'cushion',       label: 'Cushion %' },
  { col: 'quality',       label: 'Quality' },
  { col: 'trend200',      label: 'vs 200d' },
  { col: 'wheelScore',    label: 'Score' },
  { col: 'earnings',      label: 'Earnings' },
  { col: 'cap',           label: 'Cap' },
];

function getValue(row, col) {
  if (row.error) return null;
  const c = row.contract;
  switch (col) {
    case 'symbol':        return row.symbol;
    case 'price':         return row.price;
    case 'iv30':          return row.iv30;
    case 'strike':        return c?.strike;
    case 'expiration':    return c?.expiration;
    case 'dte':           return c?.dte;
    case 'collateral':    return c?.collateralRequired;
    case 'mid':           return c?.mid;
    case 'roc':           return c?.roc;
    case 'rocAnnualized': return c?.rocAnnualized;
    case 'cushion':       return cushionPct(row);
    case 'quality':       return row.quality?.grade ? 'EDCBA'.indexOf(row.quality.grade) : -1;
    case 'trend200':      return row.vsSma200Pct;
    case 'wheelScore':    return row.wheelScore;
    case 'earnings':      return row.earningsDate;
    case 'cap':           return c?.exceedsCollateralCap ? 1 : 0;
    default:              return null;
  }
}

// How far the stock can fall before the put loses money at expiry:
// (price - (strike - premium)) / price.
function cushionPct(row) {
  const c = row.contract;
  if (!c || !row.price || c.strike == null || c.mid == null) return null;
  return (row.price - (c.strike - c.mid)) / row.price * 100;
}

// Fundamental-quality grade (Alpha Vantage, cached weekly). Filter only — never scored.
const QUALITY_CHECKS = {
  profitable: 'Profitable (net margin > 0)',
  cashGenerative: 'Operating profit (EBITDA / op. margin > 0)',
  growing: 'Revenue growth > 10% YoY',
  established: 'Market cap > $2B',
};
function QualityBadge({ q }) {
  if (!q) return <span className="text-gray-600 text-xs" title="Not fetched yet — appears on a later scan">…</span>;
  if (!q.grade) return <span className="text-gray-600 text-xs" title="Fund/ETF — no company fundamentals">fund</span>;
  const cls = { A: 'bg-green-900 text-green-300', B: 'bg-emerald-950 text-emerald-300', C: 'bg-yellow-950 text-yellow-300', D: 'bg-red-950 text-red-300' }[q.grade];
  const tip = Object.entries(QUALITY_CHECKS).map(([k, label]) => `${q.checks?.[k] ? '✓' : '✗'} ${label}`).join('\n');
  return <span className={`px-2 py-0.5 rounded font-mono font-bold text-xs cursor-help ${cls}`} title={tip}>{q.grade}</span>;
}

// Labels + max points for the wheelScore breakdown tooltip (see score_results).
const SCORE_LABELS = {
  premium:      'Premium /15',
  edge:         'IV over HV /10',
  ivPercentile: 'IV percentile /10',
  earnings:     'Earnings /20',
  liquidity:    'Open interest /15',
  spread:       'Bid-ask /10',
  trend:        'Trend /20',
};

// Score with a hover breakdown. A custom popup (not the native title
// tooltip) so the text is readable; position:fixed so the scrolling table
// can't clip it on the bottom rows.
function ScoreCell({ score, breakdown }) {
  const [pos, setPos] = useState(null);
  if (score == null) return '—';
  const cls = score >= 70 ? 'text-green-400' : score >= 50 ? 'text-yellow-400' : 'text-red-400';
  function show(e) {
    if (!breakdown) return;
    const r = e.currentTarget.getBoundingClientRect();
    const below = r.bottom + 240 < window.innerHeight;
    setPos({ left: r.left + r.width / 2, top: below ? r.bottom + 6 : r.top - 6, below });
  }
  return (
    <span className={`${cls} cursor-help`} onMouseEnter={show} onMouseLeave={() => setPos(null)}>
      {score}
      {pos && (
        <div className="fixed z-50 pointer-events-none bg-gray-900 border border-gray-600 rounded-lg shadow-xl px-4 py-3 text-base font-normal text-gray-200 text-left whitespace-nowrap"
             style={{ left: pos.left, top: pos.top, transform: `translate(-50%, ${pos.below ? '0' : '-100%'})` }}>
          {Object.entries(breakdown).map(([k, v]) => (
            <div key={k} className="flex justify-between gap-6 leading-7">
              <span className="text-gray-400">{SCORE_LABELS[k] ?? k}</span>
              <span className="font-mono text-gray-100">{v}</span>
            </div>
          ))}
          <div className="flex justify-between gap-6 leading-7 mt-1 pt-1 border-t border-gray-700 font-semibold">
            <span>Total</span><span className={`font-mono ${cls}`}>{score}</span>
          </div>
        </div>
      )}
    </span>
  );
}

// ─── Earnings proximity helper ───────────────────────────────────────────────
// Returns { icon, colorCls, title } describing how close earnings are to expiry.
function earningsProximity(earningsDateStr, expirationStr, earningsInWindow) {
  if (!earningsDateStr) return { icon: null, colorCls: 'text-gray-500', title: '' };

  if (earningsInWindow) {
    return { icon: '⚠', colorCls: 'text-orange-400 font-semibold', title: 'Earnings inside expiration window' };
  }

  if (!expirationStr) return { icon: null, colorCls: 'text-gray-500', title: '' };

  const msPerDay = 86400000;
  const ed  = new Date(earningsDateStr + 'T12:00:00').getTime();
  const exp = new Date(expirationStr   + 'T12:00:00').getTime();
  const diff = Math.round((ed - exp) / msPerDay); // negative = earnings before expiry

  if (diff >= 0 && diff <= 7) {
    // earnings right after expiry — assignment risk if called away into earnings
    return { icon: '🔔', colorCls: 'text-yellow-400 font-semibold', title: `Earnings ${diff}d after expiry — assignment risk` };
  }
  if (diff < 0 && diff >= -14) {
    // earnings within 14 days before expiry
    return { icon: '⚠', colorCls: 'text-orange-400 font-semibold', title: `Earnings ${Math.abs(diff)}d before expiry` };
  }
  return { icon: null, colorCls: 'text-gray-500', title: '' };
}

// ─── SCREENER TAB ────────────────────────────────────────────────────────────

function ScreenerTab({ minROC, collateralFloor, collateralCap, minPremium, hideEarnings, minQuality }) {
  const [rows,           setRows]           = useState([]);
  const [loading,        setLoading]        = useState(false);
  const [lastScan,       setLastScan]       = useState(null);
  const [scanErr,        setScanErr]        = useState(null);
  const [sortKey,        setSortKey]        = useState('roc');
  const [sortDir,        setSortDir]        = useState('desc');
  const [expandedSymbol, setExpandedSymbol] = useState(null);
  const [councilSymbol,  setCouncilSymbol]  = useState(null);
  const [earnWarnings,   setEarnWarnings]   = useState([]);
  const abortRef = useRef(null);

  // fetch earnings warnings from open positions on mount (no scan needed)
  useEffect(() => {
    fetch(`${API}/earnings-warnings`)
      .then(r => r.ok ? r.json() : [])
      .then(setEarnWarnings)
      .catch(() => {});
  }, []);

  const runScan = useCallback(async () => {
    if (abortRef.current) abortRef.current.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setScanErr(null);
    setLoading(true);
    setExpandedSymbol(null);
    setCouncilSymbol(null);
    try {
      const res = await fetch(`${API}/scan`, { signal: ctrl.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setRows(await res.json());
      setLastScan(new Date());
    } catch (e) {
      if (e.name !== 'AbortError') setScanErr(e.message);
    } finally {
      setLoading(false);
    }
  }, []);

  const didRun = useRef(false);
  useEffect(() => {
    if (!didRun.current) { didRun.current = true; runScan(); }
  }, [runScan]);

  function handleSort(col) {
    if (sortKey === col) setSortDir(d => d === 'asc' ? 'desc' : 'asc');
    else { setSortKey(col); setSortDir('desc'); }
  }

  function handleRowClick(symbol) {
    setExpandedSymbol(prev => prev === symbol ? null : symbol);
  }

  // Filters are applied here, client-side, so moving a slider doesn't need a
  // rescan. None of them feed wheelScore — they only decide what's shown.
  function passesFilters(r) {
    if (r.error) return true;
    const c = r.contract;
    if (!c) return true;
    if ((c.roc ?? 0) < minROC) return false;
    // The cap only flags (row dimmed, ⚠️); hiding names over it made the
    // higher-priced ones vanish without a trace. The floor still filters.
    const coll = c.collateralRequired ?? 0;
    if (coll < collateralFloor) return false;
    if ((c.mid ?? 0) * 100 < minPremium) return false;
    if (hideEarnings && c.earningsInWindow) return false;
    // unknown grade (not fetched yet, or a fund) is never hidden
    if (minQuality && minQuality !== 'Any' && r.quality?.grade && r.quality.grade > minQuality) return false;
    return true;
  }
  const hiddenCount = rows.filter(r => !passesFilters(r)).length;
  const overCap = c => (c?.collateralRequired ?? 0) > collateralCap;
  const overCapCount = rows.filter(r => !r.error && passesFilters(r) && overCap(r.contract)).length;

  const sorted = [...rows]
    .filter(passesFilters)
    .sort((a, b) => {
      if (a.error && b.error) return 0;
      if (a.error) return 1;
      if (b.error) return -1;
      const av = getValue(a, sortKey), bv = getValue(b, sortKey);
      if (av == null && bv == null) return 0;
      if (av == null) return 1;
      if (bv == null) return -1;
      const cmp = typeof av === 'string' ? av.localeCompare(bv) : av - bv;
      return sortDir === 'asc' ? cmp : -cmp;
    });

  return (
    <div className="flex flex-col flex-1 min-h-0">
      {/* scan controls */}
      <div className="flex items-center gap-4 px-6 py-3 border-b border-gray-800 bg-gray-900/60">
        <button
          onClick={runScan}
          disabled={loading}
          className="px-4 py-1.5 bg-indigo-600 hover:bg-indigo-500 disabled:bg-indigo-900 disabled:text-indigo-600 text-white text-sm font-semibold rounded-lg transition-colors"
        >
          {loading ? 'Scanning…' : '↻ Scan'}
        </button>
        {loading  && <Spinner />}
        {scanErr  && <span className="text-red-400 text-xs">Error: {scanErr}</span>}
        {lastScan && !loading && (
          <span className="text-gray-500 text-xs ml-auto">
            Last scan: {lastScan.toLocaleTimeString()} · Click any row to open heatmap
          </span>
        )}
      </div>

      {/* earnings risk banner */}
      {earnWarnings.length > 0 && (
        <div className="mx-4 mt-3 flex flex-col gap-1.5">
          {earnWarnings.map((w, i) => (
            <div key={i} className="flex items-center gap-2 bg-orange-950/40 border border-orange-800/50 rounded-lg px-4 py-2 text-xs text-orange-300">
              <span className="text-base leading-none">⚠️</span>
              <span>
                <span className="font-semibold font-mono">{w.symbol}</span>
                {' '}— expires <span className="font-mono">{w.expiration}</span>,
                earnings <span className="font-mono">{w.earningsDate}</span>
                {w.warningType === 'after'
                  ? <span className="text-yellow-400 ml-1">(earnings {w.diffDays}d after expiry — assignment risk)</span>
                  : <span className="text-orange-400 ml-1">(earnings {Math.abs(w.diffDays)}d before expiry)</span>
                }
              </span>
            </div>
          ))}
        </div>
      )}

      {/* table */}
      <div className="flex-1 overflow-auto px-4 py-3">
        {!loading && rows.length === 0 && !scanErr && (
          <p className="text-gray-600 text-sm mt-10 text-center">No results. Press Scan.</p>
        )}

        {rows.length > 0 && (
          <>
            <table className="w-full border-collapse text-sm">
              <thead>
                <tr className="border-b border-gray-800">
                  {COLUMNS.map(({ col, label }) => (
                    <SortableTh key={col} col={col} label={label}
                      sortKey={sortKey} sortDir={sortDir} onSort={handleSort} />
                  ))}
                </tr>
              </thead>
              <tbody>
                {sorted.map((row, i) => {
                  const isExpanded = expandedSymbol === row.symbol;

                  if (row.error) return (
                    <React.Fragment key={row.symbol}>
                      <tr className="border-b border-gray-900 bg-red-950/30 cursor-pointer"
                          onClick={() => handleRowClick(row.symbol)}>
                        <td className="px-3 py-2 font-mono font-bold text-red-400">{row.symbol}</td>
                        <td colSpan={COLUMNS.length - 1} className="px-3 py-2 text-red-500 text-xs">{row.errorMessage || 'Error'}</td>
                      </tr>
                    </React.Fragment>
                  );

                  const c           = row.contract;
                  const exceedsCap   = overCap(c);
                  const earningsWarn = c?.earningsInWindow;
                  const ep = earningsProximity(row.earningsDate, c?.expiration, earningsWarn);
                  const rowBg = isExpanded
                    ? 'bg-indigo-950/40'
                    : exceedsCap
                      ? 'bg-yellow-950/20'
                      : i % 2 === 0 ? 'bg-gray-950' : 'bg-gray-900/40';

                  return (
                    <React.Fragment key={row.symbol}>
                      <tr
                        onClick={() => handleRowClick(row.symbol)}
                        className={`border-b border-gray-900 cursor-pointer hover:bg-indigo-950/30 transition-colors ${rowBg} ${exceedsCap && !isExpanded ? 'opacity-60' : ''}`}
                      >
                        {/* Symbol — chevron indicates open */}
                        <td className="px-3 py-2 font-mono font-bold text-white whitespace-nowrap">
                          <span className={`mr-1.5 text-xs transition-transform inline-block ${isExpanded ? 'text-indigo-400 rotate-90' : 'text-gray-600'}`}>▶</span>
                          {row.symbol}
                          {c && (
                            <button
                              onClick={e => { e.stopPropagation(); setCouncilSymbol(prev => prev === row.symbol ? null : row.symbol); }}
                              title="Ask Claude, GPT and Gemini about this put"
                              className={`ml-2 px-1.5 py-0.5 text-[10px] font-semibold rounded transition-colors
                                ${councilSymbol === row.symbol ? 'bg-indigo-600 text-white' : 'bg-gray-800 text-gray-400 hover:bg-indigo-800 hover:text-white'}`}>
                              Council
                            </button>
                          )}
                        </td>
                        <td className="px-3 py-2 font-mono text-gray-300">{fmt.dollar(row.price)}</td>
                        <td className="px-3 py-2 font-mono text-gray-300">{fmt.pct1(row.iv30)}</td>
                        <td className="px-3 py-2 font-mono text-gray-200">{c ? fmt.dollar(c.strike) : '—'}</td>
                        <td className="px-3 py-2 font-mono text-gray-400 text-xs">{c?.expiration ?? '—'}</td>
                        <td className="px-3 py-2 font-mono text-gray-400">{fmt.num(c?.dte)}</td>
                        <td className="px-3 py-2 font-mono text-gray-300">{c ? fmt.collat(c.collateralRequired) : '—'}</td>
                        <td className="px-3 py-2 font-mono text-green-400 whitespace-nowrap" title={c ? tradeLine(c) : undefined}>
                          {c ? fmt.dollar(c.mid) : '—'}<LiquidityTag c={c} />
                          {c && <div className="text-[10px] text-gray-500 font-normal">{c.last != null ? `last ${fmt.dollar(c.last)}` : 'no last'} · vol {c.volume ?? '—'}</div>}
                        </td>
                        <td className="px-3 py-2 font-mono font-semibold text-indigo-300">{c ? fmt.pct2(c.roc) : '—'}</td>
                        <td className="px-3 py-2 font-mono text-indigo-200">{c ? fmt.pct1(c.rocAnnualized) : '—'}</td>
                        <td className="px-3 py-2 font-mono text-gray-300"
                            title={c ? `Breakeven ${fmt.dollar(c.strike - c.mid)} — stock can fall this far before the put loses money` : undefined}>
                          {fmt.pct1(cushionPct(row))}
                        </td>
                        <td className="px-3 py-2 text-center"><QualityBadge q={row.quality} /></td>
                        <td className="px-3 py-2"><TrendCell row={row} /></td>
                        <td className="px-3 py-2 font-mono font-bold text-center">
                          <ScoreCell score={row.wheelScore} breakdown={row.scoreBreakdown} />
                        </td>
                        <td className={`px-3 py-2 font-mono text-xs ${ep.colorCls}`} title={ep.title || undefined}>
                          {row.earningsDate ?? '—'}{ep.icon && <span className="ml-1">{ep.icon}</span>}
                        </td>
                        <td className="px-3 py-2 text-center">
                          {exceedsCap
                            ? <span title="Exceeds collateral cap">⚠️</span>
                            : <span title="Within collateral cap">✅</span>}
                        </td>
                      </tr>

                      {/* AI council row */}
                      {councilSymbol === row.symbol && c && (
                        <tr className="border-b-2 border-indigo-900">
                          <td colSpan={COLUMNS.length} className="p-0">
                            <CouncilPanel symbol={row.symbol} contract={c} onClose={() => setCouncilSymbol(null)} />
                          </td>
                        </tr>
                      )}

                      {/* accordion heatmap row */}
                      {isExpanded && (
                        <tr className="border-b-2 border-indigo-900">
                          <td colSpan={COLUMNS.length} className="p-0">
                            <HeatmapPanel
                              symbol={row.symbol}
                              recommendedContract={c}
                            />
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>

            <div className="mt-3 text-xs text-gray-600">
              {sorted.filter(r => !r.error).length} symbols ·{' '}
              {sorted.filter(r => !r.error && r.contract).length} with contracts ·{' '}
              {overCapCount} over your ${collateralCap.toLocaleString()} cap (dimmed, ⚠️) ·{' '}
              {hiddenCount} hidden by filters · hover a score to see what drove it
            </div>
          </>
        )}
      </div>
    </div>
  );
}

// ─── WATCHLIST TAB ───────────────────────────────────────────────────────────

const ENTRY_CONDITIONS = ['Any', 'Red day', 'IV spike', 'Post-earnings', 'Support level'];

function normaliseItem(item) {
  if (typeof item === 'string') return { symbol: item, entryCondition: 'Any', notes: '', costBasis: null, shares: null };
  return { entryCondition: 'Any', notes: '', costBasis: null, shares: null, ...item };
}

// ─── ROLL COMPARE ────────────────────────────────────────────────────────────
// Short calls/puts you already have on: Schwab ones load automatically, others
// (Fidelity) are added by hand and saved in config.openOptions. For any of them,
// "Compare rolls" shows close-now vs every later-expiry roll at the same or a
// better strike, with net credit at mid and at natural (worst fill).
const CLOSE_TARGET_PCT = 60;   // close-early rule: ~60% of max profit

function optKey(o) { return `${o.symbol}|${o.putCall}|${Number(o.strike)}|${o.expiration}`; }

function RollBoard() {
  const [saved, setSaved]         = useState([]);
  const [schwab, setSchwab]       = useState([]);
  const [schwabErr, setSchwabErr] = useState('');
  const [loading, setLoading]     = useState(true);
  const [openKey, setOpenKey]     = useState(null);
  const [results, setResults]     = useState({});
  const [creditOnly, setCreditOnly] = useState(true);
  const [sortBy, setSortBy]       = useState('expiry');
  const [form, setForm]           = useState({ symbol: '', putCall: 'PUT', strike: '', expiration: '', qty: 1, openPremium: '' });
  const [buyback, setBuyback]     = useState({});    // newKey -> price paid to close the old contract
  const [rollForm, setRollForm]   = useState(null);  // manual "Rolled" form: {key, strike, expiration, soldAt, boughtBack}
  const autoSaved = useRef(false);

  useEffect(() => {
    fetch(`${API}/open-options`).then(r => r.json()).then(d => {
      setSaved(d.saved || []); setSchwab(d.schwab || []); setSchwabErr(d.schwabError || '');
    }).catch(e => setSchwabErr(e.message)).finally(() => setLoading(false));
  }, []);

  // saved entries override Schwab ones (they carry credit-so-far / basis)
  const schwabOK   = !loading && !schwabErr;
  const schwabKeys = new Set(schwab.map(optKey));
  const savedKeys  = new Set(saved.map(optKey));
  // Saved Schwab contracts that are no longer in the account were closed or rolled.
  const gone  = schwabOK ? saved.filter(s => s.broker === 'Schwab' && !schwabKeys.has(optKey(s))) : [];
  // A new Schwab contract on the same ticker + side as one that just went away
  // is probably its roll: offer to carry the chain credit (and basis) forward.
  const rollPairs = {};
  for (const n of schwab) {
    if (savedKeys.has(optKey(n))) continue;
    const old = gone.find(g => g.symbol === n.symbol && g.putCall === n.putCall
      && !Object.values(rollPairs).some(p => optKey(p) === optKey(g)));
    if (old) rollPairs[optKey(n)] = old;
  }
  const goneKeys = new Set(gone.map(optKey));

  const byKey = {};
  for (const o of schwab) byKey[optKey(o)] = { ...o, fromSchwab: true };
  for (const o of saved)  if (!goneKeys.has(optKey(o))) byKey[optKey(o)] = { ...(byKey[optKey(o)] || {}), ...o };
  const today = new Date().toISOString().slice(0, 10);
  const rows = Object.values(byKey).filter(o => o.expiration >= today)
    .sort((a, b) => a.expiration.localeCompare(b.expiration) || a.symbol.localeCompare(b.symbol));

  // Remember every Schwab contract (so a later roll has something to carry
  // from) and drop closed ones that aren't waiting on a roll decision.
  useEffect(() => {
    if (!schwabOK || autoSaved.current) return;
    autoSaved.current = true;
    const paired = new Set(Object.values(rollPairs).map(optKey));
    const keep  = saved.filter(s => !goneKeys.has(optKey(s)) || paired.has(optKey(s)));
    const add   = schwab.filter(n => !savedKeys.has(optKey(n)) && !rollPairs[optKey(n)])
      .map(n => ({ symbol: n.symbol, putCall: n.putCall, strike: n.strike, expiration: n.expiration, qty: n.qty,
                   openPremium: n.openPremium ?? null, creditSoFar: null, costBasis: null, broker: 'Schwab' }));
    if (add.length || keep.length !== saved.length) persist([...keep, ...add]).catch(() => {});
  }, [schwabOK]);

  function chainBase(o) { return Number(o.creditSoFar ?? o.openPremium ?? 0); }

  // new chain credit = old chain credit − what the old contract cost to close + what the new one sold for
  function carryOver(newRow, old, paid, soldAt) {
    const credit = Math.round((chainBase(old) - Number(paid || 0) + Number(soldAt ?? newRow.openPremium ?? 0)) * 100) / 100;
    const next = { symbol: newRow.symbol, putCall: newRow.putCall, strike: Number(newRow.strike), expiration: newRow.expiration,
      qty: Number(newRow.qty ?? old.qty) || 1, openPremium: Number(soldAt ?? newRow.openPremium) || null,
      creditSoFar: credit, costBasis: old.costBasis ?? null, broker: newRow.broker || old.broker || '' };
    persist([...saved.filter(s => optKey(s) !== optKey(old) && optKey(s) !== optKey(next)), next]).catch(() => {});
  }

  function notARoll(newRow, old) {
    const fresh = { symbol: newRow.symbol, putCall: newRow.putCall, strike: newRow.strike, expiration: newRow.expiration,
      qty: newRow.qty, openPremium: newRow.openPremium ?? null, creditSoFar: null, costBasis: null, broker: 'Schwab' };
    persist([...saved.filter(s => optKey(s) !== optKey(old)), fresh]).catch(() => {});
  }

  function saveManualRoll(o) {
    const f = rollForm;
    if (!f.strike || !f.expiration || f.soldAt === '' || f.boughtBack === '') return;
    carryOver({ ...o, strike: Number(f.strike), expiration: f.expiration, broker: o.broker || 'Manual' }, o, f.boughtBack, f.soldAt);
    setRollForm(null);
  }

  async function persist(next) {
    setSaved(next);
    const current = await fetch(`${API}/config`).then(r => r.json());
    await fetch(`${API}/config`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...current, openOptions: next }),
    });
  }

  function upsert(o) {
    const clean = { symbol: o.symbol, putCall: o.putCall, strike: Number(o.strike), expiration: o.expiration,
      qty: Number(o.qty) || 1, openPremium: o.openPremium === '' || o.openPremium == null ? null : Number(o.openPremium),
      creditSoFar: o.creditSoFar === '' || o.creditSoFar == null ? null : Number(o.creditSoFar),
      costBasis: o.costBasis === '' || o.costBasis == null ? null : Number(o.costBasis), broker: o.broker || '' };
    persist([...saved.filter(s => optKey(s) !== optKey(clean)), clean]).catch(() => {});
  }

  function removeSaved(o) { persist(saved.filter(s => optKey(s) !== optKey(o))).catch(() => {}); }

  function addManual() {
    const sym = form.symbol.trim().toUpperCase();
    if (!sym || !form.strike || !form.expiration) return;
    upsert({ ...form, symbol: sym, broker: 'Manual' });
    setForm({ symbol: '', putCall: form.putCall, strike: '', expiration: '', qty: 1, openPremium: '' });
  }

  async function compare(o) {
    const k = optKey(o);
    if (openKey === k) { setOpenKey(null); return; }
    setOpenKey(k);
    setResults(prev => ({ ...prev, [k]: 'loading' }));
    try {
      const data = await fetch(`${API}/rolls`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol: o.symbol, putCall: o.putCall, strike: Number(o.strike), expiration: o.expiration,
          qty: Number(o.qty) || 1, openPremium: o.openPremium ?? null, creditSoFar: o.creditSoFar ?? null,
          costBasis: o.costBasis ?? null }),
      }).then(r => r.json());
      setResults(prev => ({ ...prev, [k]: data }));
    } catch (e) {
      setResults(prev => ({ ...prev, [k]: { error: e.message } }));
    }
  }

  const inp = 'bg-gray-800 border border-gray-700 rounded px-2 py-1 font-mono text-sm text-indigo-200 focus:outline-none focus:ring-1 focus:ring-indigo-500';

  function RollResult({ r, o }) {
    if (r === 'loading') return <p className="text-gray-500 text-sm py-3">Pulling the chain…</p>;
    if (!r || r.error) return <p className="text-red-400 text-sm py-3">{String(r?.error || 'No data')}</p>;
    const p = r.position, isPut = r.putCall === 'PUT';
    const atTarget = p.pctOfMaxProfit != null && p.pctOfMaxProfit >= CLOSE_TARGET_PCT;
    let cands = r.candidates.filter(c => !creditOnly || c.netMid > 0);
    if (sortBy === 'perDay') cands = [...cands].sort((a, b) => b.creditPerDay - a.creditPerDay);
    const pickKeys = { [r.picks.bestCreditPerDay ? optKey({ ...o, strike: r.picks.bestCreditPerDay.strike, expiration: r.picks.bestCreditPerDay.expiration }) : '']: 'most $/day',
                       [r.picks.bestStrikeForCredit ? optKey({ ...o, strike: r.picks.bestStrikeForCredit.strike, expiration: r.picks.bestStrikeForCredit.expiration }) : '']: isPut ? 'lowest strike for credit' : 'highest strike for credit' };
    return (
      <div className="py-3">
        {/* where the position stands */}
        <div className="flex flex-wrap gap-x-6 gap-y-1 text-sm font-mono mb-3">
          <span className="text-gray-400">Stock <span className="text-gray-100">{fmt.dollar(p.price)}</span>
            <span className={`ml-1 ${p.itm ? 'text-red-400' : 'text-green-400'}`}>{p.itm ? 'ITM' : 'OTM'} {Math.abs(p.moneynessPct)}%</span></span>
          <span className="text-gray-400">Δ <span className="text-gray-100">{p.delta ?? '—'}</span></span>
          <span className="text-gray-400">{p.dte}d left</span>
          <span className="text-gray-400">Close @ <span className="text-gray-100">{fmt.dollar(p.mid)}</span>
            <span className="text-gray-600"> ({fmt.dollar(p.bid)}/{fmt.dollar(p.ask)})</span></span>
          <span className="text-gray-400" title="Time value left — near zero on an ITM option means early-assignment risk">
            extrinsic <span className={p.itm && p.extrinsic < 0.15 ? 'text-orange-400' : 'text-gray-100'}>{fmt.dollar(p.extrinsic)}</span></span>
          {p.closePnl != null && (
            <span className={atTarget ? 'text-green-300 font-bold' : 'text-gray-400'}>
              close now: {p.closePnl >= 0 ? '+' : '−'}${Math.abs(p.closePnl).toFixed(0)} · {p.pctOfMaxProfit}% of max
              {atTarget && ` — past your ${CLOSE_TARGET_PCT}% target`}
            </span>)}
          {p.stale && <span className="text-orange-400">stale quotes — market closed?</span>}
        </div>

        <div className="flex items-center gap-4 mb-2 text-xs text-gray-400">
          <label className="flex items-center gap-1.5 cursor-pointer">
            <input type="checkbox" checked={creditOnly} onChange={e => setCreditOnly(e.target.checked)} className="accent-indigo-500" />
            credit rolls only
          </label>
          <label className="flex items-center gap-1.5">sort
            <select value={sortBy} onChange={e => setSortBy(e.target.value)} className="bg-gray-800 border border-gray-700 rounded px-1 py-0.5">
              <option value="expiry">by expiry</option><option value="perDay">by $/day</option>
            </select>
          </label>
          <span className="text-gray-600">net = sell new − buy back, at mid (natural = worst fill)</span>
        </div>

        {cands.length === 0 ? <p className="text-gray-500 text-sm">No {creditOnly ? 'credit ' : ''}rolls within 9 weeks at this strike or better.</p> : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm font-mono">
              <thead><tr className="text-xs text-gray-500 text-left border-b border-gray-700">
                <th className="py-1.5 pr-3">Roll to</th><th className="py-1.5 pr-3">Strike</th>
                <th className="py-1.5 pr-3">Net / sh</th><th className="py-1.5 pr-3">Net $</th><th className="py-1.5 pr-3">$/added day</th>
                <th className="py-1.5 pr-3">Δ</th>
                <th className="py-1.5 pr-3">{isPut ? 'Breakeven' : 'If called'}</th>
                <th className="py-1.5 pr-3">Ann %</th><th className="py-1.5">OI</th>
              </tr></thead>
              <tbody>{cands.map(c => {
                const tag = pickKeys[optKey({ ...o, strike: c.strike, expiration: c.expiration })];
                return (
                  <tr key={c.expiration + c.strike} className={`border-b border-gray-800 ${tag ? 'bg-indigo-950/40' : ''}`}>
                    <td className="py-1.5 pr-3 text-gray-200">{formatExp(c.expiration)} <span className="text-gray-500">+{c.addedDays}d</span>
                      {c.earningsInWindow && <span className="ml-1 text-yellow-400" title={`Earnings ${r.earningsDate} before this expiry`}>⚠</span>}
                      {tag && <span className="ml-2 text-[10px] uppercase text-indigo-300">{tag}</span>}</td>
                    <td className="py-1.5 pr-3 text-gray-100">${c.strike}
                      {c.strikeChange !== 0 && <span className="text-gray-500"> ({c.strikeChange > 0 ? '+' : ''}{c.strikeChange})</span>}</td>
                    <td className={`py-1.5 pr-3 ${c.netMid >= 0 ? 'text-green-400' : 'text-red-400'}`}>{c.netMid >= 0 ? '+' : ''}{c.netMid.toFixed(2)}
                      <span className="text-gray-600 text-xs"> nat {c.netNatural == null ? '—' : c.netNatural.toFixed(2)}</span></td>
                    <td className={`py-1.5 pr-3 ${c.netTotal >= 0 ? 'text-green-400' : 'text-red-400'}`}>{c.netTotal >= 0 ? '+' : '−'}${Math.abs(c.netTotal).toFixed(0)}</td>
                    <td className="py-1.5 pr-3 text-indigo-300">{c.creditPerDay.toFixed(2)}</td>
                    <td className="py-1.5 pr-3 text-gray-300">{c.delta ?? '—'}</td>
                    <td className="py-1.5 pr-3 text-gray-300">{isPut ? fmt.dollar(c.breakeven)
                      : c.ifCalledPnl == null ? <span className="text-gray-600">add basis</span>
                      : <span className={c.ifCalledPnl < 0 ? 'text-red-400' : ''}>{c.ifCalledPnl < 0 ? '−' : '+'}${Math.abs(c.ifCalledPnl).toFixed(0)}</span>}</td>
                    <td className="py-1.5 pr-3 text-gray-400">{c.annualizedPct == null ? '—' : `${c.annualizedPct}%`}</td>
                    <td className={`py-1.5 ${c.lowOI ? 'text-orange-400' : 'text-gray-500'}`}>{c.openInterest}</td>
                  </tr>);
              })}</tbody>
            </table>
          </div>)}
      </div>
    );
  }

  return (
    <div className="mb-6 bg-gray-900 border border-gray-700 rounded-xl p-4">
      <div className="mb-3">
        <h3 className="text-sm font-semibold text-gray-200">Roll compare</h3>
        <p className="text-xs text-gray-500">Open short calls/puts. Schwab ones load automatically; add Fidelity ones below.
          {schwabErr && <span className="text-orange-400"> Schwab positions unavailable ({schwabErr.slice(0, 80)}) — re-auth?</span>}</p>
      </div>

      {loading ? <p className="text-gray-500 text-sm">Loading positions…</p> : rows.length === 0 ? (
        <p className="text-gray-500 text-sm mb-3">No open short options yet.</p>
      ) : (
        <div className="flex flex-col gap-2 mb-4">
          {rows.map(o => {
            const k = optKey(o), isSaved = saved.some(s => optKey(s) === k);
            return (
              <div key={k} className={`border rounded-lg px-3 ${openKey === k ? 'border-indigo-700' : 'border-gray-800'}`}>
                <div className="flex flex-wrap items-center gap-3 py-2 text-sm">
                  <span className="font-bold text-white w-14">{o.symbol}</span>
                  <span className="font-mono text-gray-200">{formatExp(o.expiration)} ${o.strike}{o.putCall === 'PUT' ? 'P' : 'C'}</span>
                  <span className="text-xs text-gray-500">×{o.qty}{o.openPremium != null && ` · sold ${fmt.dollar(o.openPremium)}`}</span>
                  <span className="text-[10px] uppercase text-gray-500 border border-gray-700 rounded px-1">{o.fromSchwab ? 'Schwab' : (o.broker || 'Manual')}</span>
                  <label className="text-xs text-gray-500 flex items-center gap-1" title="All premium collected on this chain per share, including this contract">chain credit
                    <input key={`c${o.creditSoFar}`} type="number" step="0.01" defaultValue={o.creditSoFar ?? ''} placeholder={o.openPremium ?? ''}
                      onBlur={e => upsert({ ...o, creditSoFar: e.target.value })} className={`${inp} w-20`} /></label>
                  {o.putCall === 'CALL' && (
                    <label className="text-xs text-gray-500 flex items-center gap-1">share basis
                      <input key={`b${o.costBasis}`} type="number" step="0.01" defaultValue={o.costBasis ?? ''}
                        onBlur={e => upsert({ ...o, costBasis: e.target.value })} className={`${inp} w-20`} /></label>)}
                  <div className="ml-auto flex items-center gap-2">
                    <button onClick={() => compare(o)} className="px-3 py-1 bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold rounded">
                      {openKey === k ? 'Hide' : 'Compare rolls'}</button>
                    {!o.fromSchwab && (
                      <button onClick={() => setRollForm(rollForm?.key === k ? null : { key: k, strike: '', expiration: '', soldAt: '', boughtBack: '' })}
                        className="px-2 py-1 bg-gray-700 hover:bg-gray-600 text-white text-xs rounded" title="Record a roll you made at another broker">Rolled</button>)}
                    {isSaved && !o.fromSchwab && <button onClick={() => removeSaved(o)} className="text-gray-500 hover:text-red-400 text-xs" title="Remove">✕</button>}
                  </div>
                </div>
                {rollPairs[k] && (() => { const old = rollPairs[k]; return (
                  <div className="flex flex-wrap items-center gap-2 pb-2 text-xs text-yellow-200">
                    <span>Rolled from {formatExp(old.expiration)} ${old.strike}{old.putCall === 'PUT' ? 'P' : 'C'} (chain credit {chainBase(old).toFixed(2)})? Bought it back at</span>
                    <input type="number" step="0.01" value={buyback[k] ?? ''} placeholder="0.00"
                      onChange={e => setBuyback({ ...buyback, [k]: e.target.value })} className={`${inp} w-20`} />
                    {buyback[k] !== undefined && buyback[k] !== '' && (
                      <span className="text-gray-400">→ new chain credit {(chainBase(old) - Number(buyback[k]) + Number(o.openPremium ?? 0)).toFixed(2)}</span>)}
                    <button disabled={buyback[k] === undefined || buyback[k] === ''} onClick={() => carryOver(o, old, buyback[k])}
                      className="px-2 py-1 bg-yellow-700 hover:bg-yellow-600 disabled:opacity-40 text-white rounded">Carry over</button>
                    <button onClick={() => notARoll(o, old)} className="px-2 py-1 text-gray-400 hover:text-white">Not a roll</button>
                  </div>); })()}
                {rollForm?.key === k && (
                  <div className="flex flex-wrap items-center gap-2 pb-2 text-xs text-gray-400">
                    <span>Rolled to</span>
                    <input type="number" step="0.5" placeholder="strike" value={rollForm.strike}
                      onChange={e => setRollForm({ ...rollForm, strike: e.target.value })} className={`${inp} w-20`} />
                    <input type="date" value={rollForm.expiration} onChange={e => setRollForm({ ...rollForm, expiration: e.target.value })} className={inp} />
                    <span>sold @</span>
                    <input type="number" step="0.01" value={rollForm.soldAt} onChange={e => setRollForm({ ...rollForm, soldAt: e.target.value })} className={`${inp} w-20`} />
                    <span>bought back old @</span>
                    <input type="number" step="0.01" value={rollForm.boughtBack} onChange={e => setRollForm({ ...rollForm, boughtBack: e.target.value })} className={`${inp} w-20`} />
                    <button onClick={() => saveManualRoll(o)} className="px-2 py-1 bg-indigo-600 hover:bg-indigo-500 text-white rounded">Save roll</button>
                  </div>)}
                {openKey === k && <RollResult r={results[k]} o={o} />}
              </div>);
          })}
        </div>)}

      {/* manual add (Fidelity, or anything Schwab doesn't show) */}
      <div className="flex flex-wrap items-end gap-2 text-xs text-gray-400">
        <input placeholder="TICKER" value={form.symbol} maxLength={6}
          onChange={e => setForm({ ...form, symbol: e.target.value.toUpperCase() })} className={`${inp} w-24`} />
        <select value={form.putCall} onChange={e => setForm({ ...form, putCall: e.target.value })} className={inp}>
          <option value="PUT">Put</option><option value="CALL">Call</option></select>
        <input type="number" step="0.5" placeholder="strike" value={form.strike}
          onChange={e => setForm({ ...form, strike: e.target.value })} className={`${inp} w-24`} />
        <input type="date" value={form.expiration} onChange={e => setForm({ ...form, expiration: e.target.value })} className={inp} />
        <input type="number" min={1} placeholder="qty" value={form.qty}
          onChange={e => setForm({ ...form, qty: e.target.value })} className={`${inp} w-16`} />
        <input type="number" step="0.01" placeholder="sold @" value={form.openPremium}
          onChange={e => setForm({ ...form, openPremium: e.target.value })} className={`${inp} w-24`} />
        <button onClick={addManual} className="px-3 py-1.5 bg-gray-700 hover:bg-gray-600 text-white font-semibold rounded">+ Add position</button>
      </div>
    </div>
  );
}

// ─── TREND (200-day average + RSI) ──────────────────────────────────────────
// Red when price is under a 200-day average that is itself falling: selling a
// put there is betting against the trend. RSI under 30 = stretched to the
// downside (often a better entry); over 70 = stretched up.
function TrendCell({ row }) {
  const v = row.vsSma200Pct, slope = row.sma200Slope, rsi = row.rsi14;
  if (v == null && rsi == null) return <span className="text-gray-600 text-xs">—</span>;
  const falling = v != null && v < 0 && slope != null && slope < 0;
  const cls = v == null ? 'text-gray-500' : falling ? 'text-red-400' : v < 0 ? 'text-orange-300' : 'text-green-400';
  const tip = [
    v != null ? `Price ${v >= 0 ? 'above' : 'below'} the 200-day average (${fmt.dollar(row.sma200)}) by ${Math.abs(v)}%` : null,
    slope != null ? `200-day average ${slope >= 0 ? 'rising' : 'falling'} ${Math.abs(slope)}% over the last month` : null,
    falling ? 'Below a falling 200-day: selling puts into a downtrend' : null,
    rsi != null ? `RSI(14) ${rsi}${rsi <= 30 ? ' — oversold' : rsi >= 70 ? ' — overbought' : ''}` : null,
  ].filter(Boolean).join('\n');
  return (
    <div className="font-mono text-xs leading-4 cursor-help whitespace-nowrap" title={tip}>
      <div className={`font-semibold ${cls}`}>{v == null ? '—' : `${v > 0 ? '+' : ''}${v}%`}{falling && ' ↓'}</div>
      {rsi != null && <div className={rsi <= 30 ? 'text-green-300' : rsi >= 70 ? 'text-orange-300' : 'text-gray-500'}>RSI {Math.round(rsi)}</div>}
    </div>
  );
}

// ─── BALANCES ────────────────────────────────────────────────────────────────
// Real cash (no borrowing room) against the bill if every short put is assigned.
function BalanceCard() {
  const [d, setD]       = useState(null);
  const [err, setErr]   = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setBusy(true);
    try {
      const r = await fetch(`${API}/balances`);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = await r.json();
      if (j.error) throw new Error(j.error);
      setD(j); setErr('');
    } catch (e) { setErr(e.message); }
    finally { setBusy(false); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const usd = v => v == null ? '—' : `${v < 0 ? '-' : ''}$${Math.abs(Math.round(v)).toLocaleString('en-US')}`;
  const tone = v => v == null ? 'text-gray-100' : v < 0 ? 'text-red-400' : 'text-green-300';
  const after = d?.cashAfterAssignment;
  const Stat = ({ label, value, color = 'text-gray-100' }) => (
    <div><div className="text-[11px] text-gray-500">{label}</div><div className={`font-mono text-base ${color}`}>{value}</div></div>);

  return (
    <div className="mb-6 bg-gray-900 border border-gray-700 rounded-xl p-4">
      <div className="flex items-start justify-between gap-3 mb-3">
        <div>
          <h3 className="text-sm font-semibold text-gray-200">Cash check</h3>
          <p className="text-xs text-gray-500">Schwab only. Real cash against what your short puts would cost if assigned.</p>
        </div>
        <button onClick={load} disabled={busy} aria-label="Refresh balances" className="px-3 py-1 bg-gray-700 hover:bg-gray-600 disabled:opacity-40 text-white text-xs rounded">{busy ? '…' : '↻'}</button>
      </div>
      {err && <p className="text-red-400 text-xs mb-2">Couldn't load balances ({err}).{d ? ' Showing the last ones loaded.' : ''}</p>}
      {d && (<>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-3">
          <Stat label="Real cash" value={usd(d.netCash)} color={tone(d.netCash)} />
          <Stat label="If all puts assigned" value={usd(d.putCost)} />
          <Stat label="Cash after" value={usd(after)} color={tone(after)} />
          <Stat label="Net liq" value={usd(d.netLiq)} />
        </div>
        {after != null && d.puts.length > 0 && (
          <p className={`text-xs mb-2 ${after < 0 ? 'text-orange-300' : 'text-green-300'}`}>
            {after < 0 ? `⚠ ${usd(-after)} short of cash-secured. Assignment would go on margin.` : 'Your puts are fully cash-secured.'}
          </p>)}
        {d.puts.map((p, i) => (
          <div key={i} className="flex justify-between gap-3 text-xs font-mono text-gray-400">
            <span>{p.symbol} ${p.strike}{p.longStrike != null ? `/${p.longStrike}` : ''} put ×{p.qty} · {p.expiration}</span><span>{usd(p.cost)}</span>
          </div>))}
        <p className="text-[11px] text-gray-500 mt-2">Available funds {usd(d.availableFunds)} includes borrowing room. Maintenance requirement {usd(d.maintenance)}.</p>
      </>)}
    </div>
  );
}

// ─── EXPOSURE ────────────────────────────────────────────────────────────────
// Capital by name, sector and quality grade: shares at market value plus cash
// committed to short puts. Percent of what's deployed here, not the account.
function ExposureBoard() {
  const [d, setD]       = useState(null);
  const [err, setErr]   = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setBusy(true);
    try {
      const r = await fetch(`${API}/exposure`);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      setD(await r.json()); setErr('');
    } catch (e) { setErr(e.message); }
    finally { setBusy(false); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const k = v => v >= 1000 ? `$${(v / 1000).toFixed(v >= 10000 ? 0 : 1)}k` : `$${Math.round(v)}`;
  function Bars({ items, color }) {
    return (
      <div className="flex flex-col gap-1.5">
        {items.map(x => (
          <div key={x.name} className="grid grid-cols-[minmax(0,9rem)_1fr_4.5rem] items-center gap-2 text-xs">
            <span className="text-gray-300 truncate" title={x.name}>{x.name}</span>
            <div className="h-2 rounded-full bg-gray-800 overflow-hidden"><div className={`h-full ${color}`} style={{ width: `${Math.min(100, x.pct)}%` }} /></div>
            <span className="font-mono text-gray-400 text-right">{x.pct}%</span>
          </div>))}
      </div>);
  }
  const gradeColor = { A: 'bg-green-500', B: 'bg-emerald-600', C: 'bg-yellow-500', D: 'bg-red-500' };

  return (
    <div className="mb-6 bg-gray-900 border border-gray-700 rounded-xl p-4">
      <div className="flex items-start justify-between gap-3 mb-3">
        <div>
          <h3 className="text-sm font-semibold text-gray-200">Exposure</h3>
          <p className="text-xs text-gray-500">Shares at market + cash held against short puts. % of capital deployed here, not your whole account.</p>
        </div>
        <button onClick={load} disabled={busy} className="px-3 py-1 bg-gray-700 hover:bg-gray-600 disabled:opacity-40 text-white text-xs rounded">{busy ? '…' : '↻'}</button>
      </div>
      {err && <p className="text-red-400 text-xs">{err}</p>}
      {d && (d.total === 0 ? <p className="text-gray-500 text-sm">No share counts or open puts entered yet.</p> : (<>
        <div className="flex flex-wrap gap-x-6 gap-y-1 text-sm font-mono mb-3">
          <span className="text-gray-400">Deployed <span className="text-gray-100">{k(d.total)}</span></span>
          <span className="text-gray-400">Shares <span className="text-gray-100">{k(d.sharesTotal)}</span></span>
          <span className="text-gray-400">Put collateral <span className="text-gray-100">{k(d.collateralTotal)}</span></span>
          {d.source === 'yfinance' && <span className="text-orange-400 text-xs">delayed prices</span>}
        </div>
        {d.flags.length > 0 && (
          <div className="mb-3 flex flex-col gap-1">
            {d.flags.map(f => <div key={f} className="text-xs text-orange-300">⚠ {f}</div>)}
          </div>)}
        <div className="grid gap-5 md:grid-cols-2 mb-4">
          <div><div className="text-[11px] uppercase tracking-wide text-gray-500 mb-1.5">By sector</div><Bars items={d.bySector} color="bg-indigo-500" /></div>
          <div><div className="text-[11px] uppercase tracking-wide text-gray-500 mb-1.5">By quality grade</div>
            <div className="flex flex-col gap-1.5">
              {d.byGrade.map(x => (
                <div key={x.name} className="grid grid-cols-[minmax(0,9rem)_1fr_4.5rem] items-center gap-2 text-xs">
                  <span className="text-gray-300">{x.name}</span>
                  <div className="h-2 rounded-full bg-gray-800 overflow-hidden"><div className={`h-full ${gradeColor[x.name] || 'bg-gray-500'}`} style={{ width: `${Math.min(100, x.pct)}%` }} /></div>
                  <span className="font-mono text-gray-400 text-right">{x.pct}%</span>
                </div>))}
            </div>
          </div>
        </div>
        <div className="text-[11px] uppercase tracking-wide text-gray-500 mb-1.5">By name</div>
        <div className="flex flex-col gap-1.5">
          {d.rows.map(r => (
            <div key={r.symbol} className="grid grid-cols-[4rem_1fr_5rem_4.5rem] items-center gap-2 text-xs">
              <span className="font-bold text-white">{r.symbol}{r.grade && <span className="ml-1 font-normal text-gray-500">{r.grade}</span>}</span>
              <div className="h-2 rounded-full bg-gray-800 overflow-hidden flex" title={`Shares ${k(r.sharesValue)} · put collateral ${k(r.putCollateral)}`}>
                <div className="h-full bg-indigo-500" style={{ width: `${d.total ? r.sharesValue / d.total * 100 : 0}%` }} />
                <div className="h-full bg-amber-500" style={{ width: `${d.total ? r.putCollateral / d.total * 100 : 0}%` }} />
              </div>
              <span className="font-mono text-gray-400 text-right">{k(r.total)}</span>
              <span className={`font-mono text-right ${r.pct > 15 ? 'text-orange-300' : 'text-gray-400'}`}>{r.pct}%</span>
            </div>))}
        </div>
        <div className="mt-2 flex gap-4 text-[11px] text-gray-500">
          <span><span className="inline-block w-2 h-2 rounded-sm bg-indigo-500 mr-1" />shares</span>
          <span><span className="inline-block w-2 h-2 rounded-sm bg-amber-500 mr-1" />put collateral</span>
        </div>
      </>))}
    </div>
  );
}

// ─── COVERED-CALL BOARD ──────────────────────────────────────────────────────
// One scan across every position with a cost basis + shares. For each lot:
// the target-delta call (any strike, with the $ locked in if called) next to
// the richest call at or above basis — so an underwater lot shows the real
// trade-off between premium now and a loss if assigned.
function CoveredCallBoard({ positionCount }) {
  const [rows, setRows]       = useState(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr]         = useState('');
  const [dteLo, setDteLo]     = useState(7);
  const [dteHi, setDteHi]     = useState(35);

  useEffect(() => {
    fetch(`${API}/config`).then(r => r.json()).then(cfg => {
      setDteLo(cfg.ccDteLow ?? 7); setDteHi(cfg.ccDteHigh ?? 35);
    }).catch(() => {});
  }, []);

  async function saveDte(lo, hi) {
    const current = await fetch(`${API}/config`).then(r => r.json());
    await fetch(`${API}/config`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...current, ccDteLow: lo, ccDteHigh: hi }),
    });
  }

  async function run() {
    setLoading(true); setErr('');
    try {
      const data = await fetch(`${API}/covered-calls`).then(r => r.json());
      setRows(Array.isArray(data) ? data : []);
    } catch (e) { setErr(e.message); }
    finally { setLoading(false); }
  }

  function CallCell({ c, basis, showCalled }) {
    if (!c) return <span className="text-gray-600">none in DTE range</span>;
    const calledPnl = (c.strike - basis + c.mid) * 100;
    return (
      <div className="leading-5">
        <div className="font-mono text-gray-100">
          ${c.strike} <span className="text-gray-500">{formatExp(c.expiration)} · {c.dte}d</span>
          {c.earningsInWindow && <span className="ml-1 text-yellow-400" title="Earnings before expiry">⚠</span>}
        </div>
        <div className="font-mono text-xs">
          <span className="text-green-400">{fmt.dollar(c.mid)}</span>
          <span className="text-gray-500"> · </span>
          <span className="text-indigo-300">{fmt.pct2(c.roc)}</span>
          {c.delta != null && <span className="text-gray-500"> · Δ{Math.abs(c.delta).toFixed(2)}</span>}
          {c.lowOpenInterest && <span className="ml-1 text-orange-400" title="Open interest below your minimum">low OI</span>}
          <LiquidityTag c={c} />
        </div>
        <div className="font-mono text-[10px] text-gray-500">{tradeLine(c)}</div>
        {showCalled && (
          <div className={`font-mono text-xs ${calledPnl < 0 ? 'text-red-400' : 'text-gray-400'}`}>
            if called: {Math.abs(calledPnl) < 0.5 ? 'breakeven' : `${calledPnl < 0 ? '−' : '+'}$${Math.abs(calledPnl).toFixed(0)}/lot`}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="mb-6 bg-gray-900 border border-gray-700 rounded-xl p-4">
      <div className="flex items-center justify-between mb-3">
        <div>
          <h3 className="text-sm font-semibold text-gray-200">Covered-call board</h3>
          <p className="text-xs text-gray-500">{positionCount} position{positionCount === 1 ? '' : 's'} with cost basis + shares. ROC is on cost basis.</p>
        </div>
        <div className="flex items-center gap-1.5 text-xs text-gray-400 ml-auto mr-3">
          DTE
          <input type="number" min={1} max={90} value={dteLo}
            onChange={e => { const v = Math.max(1, Math.min(Number(e.target.value) || 1, dteHi)); setDteLo(v); saveDte(v, dteHi).catch(() => {}); }}
            className="w-14 bg-gray-800 border border-gray-700 rounded px-2 py-1 font-mono text-indigo-300 text-right" />
          –
          <input type="number" min={1} max={90} value={dteHi}
            onChange={e => { const v = Math.max(dteLo, Math.min(Number(e.target.value) || dteLo, 90)); setDteHi(v); saveDte(dteLo, v).catch(() => {}); }}
            className="w-14 bg-gray-800 border border-gray-700 rounded px-2 py-1 font-mono text-indigo-300 text-right" />
        </div>
        <button onClick={run} disabled={loading || positionCount === 0}
          className="px-4 py-1.5 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white text-sm font-semibold rounded-lg">
          {loading ? 'Scanning…' : rows ? '↻ Rescan' : 'Scan covered calls'}
        </button>
      </div>
      {err && <p className="text-red-400 text-xs">{err}</p>}
      {rows && rows.length === 0 && <p className="text-gray-500 text-sm">No positions have both a cost basis and 100+ shares yet.</p>}
      {rows && rows.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-xs text-gray-500 text-left border-b border-gray-700">
                <th className="py-2 pr-3">Symbol</th>
                <th className="py-2 pr-3">Price / basis</th>
                <th className="py-2 pr-3">Target-delta call</th>
                <th className="py-2" title="Strike + premium ≥ cost basis, e.g. $80 call at $1.15 vs $81.15 basis">Best breakeven-or-better if called (underwater lots)</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(r => (
                <tr key={r.symbol} className="border-b border-gray-800 align-top">
                  <td className="py-2 pr-3 font-bold text-white">{r.symbol}
                    {r.deltaOverride && <div className="text-[10px] font-normal text-sky-300" title="This position's own covered-call target delta">Δ target {r.targetDelta}</div>}
                    <div className="text-xs font-normal text-gray-500">{r.shares ?? ''}{r.shares ? ' sh' : ''}</div>
                  </td>
                  {r.error ? (
                    <td colSpan={3} className="py-2 text-red-400 text-xs">{String(r.error)}</td>
                  ) : (<>
                    <td className="py-2 pr-3 font-mono">
                      <div className="text-gray-100">{fmt.dollar(r.price)}</div>
                      <div className="text-xs text-gray-500">basis {fmt.dollar(r.costBasis)}</div>
                      <div className={`text-xs ${r.unrealizedPnlPct < 0 ? 'text-red-400' : 'text-green-400'}`}>{fmt.pct1(r.unrealizedPnlPct)}</div>
                    </td>
                    <td className="py-2 pr-3"><CallCell c={r.contract} basis={r.costBasis} showCalled /></td>
                    <td className="py-2">
                      {r.price != null && r.price >= r.costBasis
                        ? <span className="text-gray-600 text-xs">in profit — basis isn't the constraint</span>
                        : <CallCell c={r.bestAtBasis} basis={r.costBasis} showCalled />}
                    </td>
                  </>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// ─── P/L & THETA ─────────────────────────────────────────────────────────────
// Open Schwab option positions as strategies (spreads grouped), with the
// working GTC close order, theta decay to expiry and the payoff by price.
const money = v => v == null ? '—' : `${v < 0 ? '−' : ''}$${Math.abs(v).toLocaleString(undefined, { maximumFractionDigits: 0 })}`;
const shortDate = iso => { const [, m, d] = iso.split('-'); return `${Number(m)}/${Number(d)}`; };

function LineChart({ xs, series, xFmt, yFmt, hlines = [], vlines = [], dots = [], height = 210 }) {
  const [hover, setHover] = useState(null);
  // 400 wide so the 11px labels stay readable when scaled down to a phone
  const W = 400, H = height, P = { l: 50, r: 8, t: 12, b: 22 };
  const ys = series.flatMap(s => s.values).concat(hlines.map(h => h.y)).filter(v => v != null && isFinite(v));
  let lo = Math.min(0, ...ys), hi = Math.max(0, ...ys);
  if (hi - lo < 1) { hi += 1; lo -= 1; }
  const pad = (hi - lo) * 0.08; lo -= pad; hi += pad;
  const x0 = xs[0], x1 = xs[xs.length - 1] === x0 ? x0 + 1 : xs[xs.length - 1];
  const X = x => P.l + (x - x0) / (x1 - x0) * (W - P.l - P.r);
  const Y = y => P.t + (hi - y) / (hi - lo) * (H - P.t - P.b);
  const path = vals => vals.map((v, i) => `${i ? 'L' : 'M'}${X(xs[i]).toFixed(1)},${Y(v).toFixed(1)}`).join('');
  const ticks = [lo + pad, (lo + hi) / 2, hi - pad];
  function onMove(e) {
    const r = e.currentTarget.getBoundingClientRect();
    const x = x0 + ((e.clientX - r.left) / r.width * W - P.l) / (W - P.l - P.r) * (x1 - x0);
    let best = 0;
    xs.forEach((v, i) => { if (Math.abs(v - x) < Math.abs(xs[best] - x)) best = i; });
    setHover(best);
  }
  return (
    <div>
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-auto touch-none select-none"
           onPointerMove={onMove} onPointerDown={onMove} onPointerLeave={() => setHover(null)}>
        {ticks.map((t, i) => (
          <g key={i}>
            <line x1={P.l} x2={W - P.r} y1={Y(t)} y2={Y(t)} stroke="#1f2937" />
            <text x={P.l - 6} y={Y(t) + 4} textAnchor="end" fontSize="11" fill="#6b7280">{yFmt(t)}</text>
          </g>))}
        <line x1={P.l} x2={W - P.r} y1={Y(0)} y2={Y(0)} stroke="#4b5563" />
        {[0, Math.floor((xs.length - 1) / 2), xs.length - 1].map(i => (
          <text key={i} x={X(xs[i])} y={H - 6} textAnchor={i === 0 ? 'start' : i === xs.length - 1 ? 'end' : 'middle'} fontSize="11" fill="#6b7280">{xFmt(xs[i])}</text>))}
        {vlines.map((v, i) => (
          <g key={i}>
            <line x1={X(v.x)} x2={X(v.x)} y1={P.t} y2={H - P.b} stroke={v.color} strokeDasharray="3 3" />
            {v.label && <text x={X(v.x) + 3} y={P.t + 10} fontSize="10" fill={v.color}>{v.label}</text>}
          </g>))}
        {hlines.map((h, i) => (
          <g key={i}>
            <line x1={P.l} x2={W - P.r} y1={Y(h.y)} y2={Y(h.y)} stroke={h.color} strokeDasharray="5 4" />
            {h.label && <text x={W - P.r - 2} y={Y(h.y) - 4} textAnchor="end" fontSize="10" fill={h.color}>{h.label}</text>}
          </g>))}
        {series.map(s => <path key={s.key} d={path(s.values)} fill="none" stroke={s.color} strokeWidth={s.width || 2} strokeDasharray={s.dash} />)}
        {dots.map((d, i) => <circle key={i} cx={X(d.x)} cy={Y(d.y)} r="5" fill={d.color} stroke="#111827" strokeWidth="2" />)}
        {hover != null && <line x1={X(xs[hover])} x2={X(xs[hover])} y1={P.t} y2={H - P.b} stroke="#9ca3af" />}
      </svg>
      <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] font-mono min-h-[16px]">
        {hover != null
          ? <>
              <span className="text-gray-300">{xFmt(xs[hover])}</span>
              {series.map(s => <span key={s.key} style={{ color: s.color }}>{s.name} {yFmt(s.values[hover])}</span>)}
            </>
          : series.map(s => <span key={s.key} style={{ color: s.color }}>— {s.name}</span>)}
      </div>
    </div>
  );
}

// Client-side copy of the backend's pricing so the IV slider and the table
// redraw instantly: Black-Scholes per leg, pinned to today's mid (the
// market-vs-model gap today shrinks to zero by each leg's expiry).
const RATE = 0.045;
function ncdf(x) {
  const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2);
  const erf = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x / 2);
  return x >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
}
function bsPrice(S, K, T, sig, isPut) {
  if (T <= 0 || sig <= 0 || S <= 0) return isPut ? Math.max(0, K - S) : Math.max(0, S - K);
  const sq = sig * Math.sqrt(T), d1 = (Math.log(S / K) + (RATE + sig * sig / 2) * T) / sq, d2 = d1 - sq;
  return isPut ? K * Math.exp(-RATE * T) * ncdf(-d2) - S * ncdf(-d1) : S * ncdf(d1) - K * Math.exp(-RATE * T) * ncdf(d2);
}
const dayMs = 86400000, isoDay = iso => Date.parse(iso + 'T00:00:00Z');
function makeModel(s, ivMult) {
  const t0 = isoDay(s.decay[0].date);
  const opts = s.legs.filter(l => l.putCall !== 'STOCK').map(l => {
    const days = Math.max(Math.round((isoDay(l.expiration) - t0) / dayMs), 0);
    const iv = (l.iv || 50) / 100, isPut = l.putCall === 'PUT';
    const offset = l.mid - bsPrice(s.price, l.strike, Math.max(days, 0.5) / 365, iv, isPut);
    return { ...l, days, iv, isPut, offset };
  });
  const stock = s.legs.filter(l => l.putCall === 'STOCK');
  return (px, day) => {   // P/L in dollars at stock price px, `day` days from today
    let v = 0;
    for (const l of opts) {
      const left = Math.max(l.days - day, 0), frac = l.days > 0 ? left / l.days : 0;
      v += l.qty * (Math.max(bsPrice(px, l.strike, left / 365, l.iv * ivMult, l.isPut) + l.offset * frac, 0) - l.avgPrice) * 100;
    }
    for (const st of stock) v += st.qty * (px - st.avgPrice);
    return v;
  };
}

function PnlTable({ s, model, rangePct, conv = v => v, unit = '$' }) {
  const nDays = s.decay.length - 1;
  const cols = [...new Set(Array.from({ length: Math.min(7, nDays + 1) }, (_, i) =>
    Math.round(i * nDays / Math.max(Math.min(6, nDays), 1))))];
  const N = 15, lo = s.price * (1 - rangePct / 100), hi = s.price * (1 + rangePct / 100);
  const step = (hi - lo) / (N - 1);
  const prices = Array.from({ length: N }, (_, i) => hi - i * step);
  const nowRow = prices.reduce((b, p, i) => (Math.abs(p - s.price) < Math.abs(prices[b] - s.price) ? i : b), 0);
  const grid = prices.map(p => cols.map(d => conv(model(p, d))));
  const maxAbs = Math.max(1, ...grid.flat().map(Math.abs));
  const cellBg = v => v >= 0 ? `rgba(22,163,74,${0.15 + 0.75 * Math.min(v / maxAbs, 1)})` : `rgba(220,38,38,${0.15 + 0.75 * Math.min(-v / maxAbs, 1)})`;
  return (
    <div className="overflow-x-auto -mx-1">
      <table className="w-full text-[11px] font-mono border-collapse">
        <thead><tr>
          <th className="text-left text-gray-500 font-normal px-1 py-1">price</th>
          {cols.map(d => <th key={d} className="text-gray-400 font-normal px-1 py-1 text-right">{d === 0 ? 'today' : shortDate(s.decay[d].date)}</th>)}
        </tr></thead>
        <tbody>
          {prices.map((p, r) => (
            <tr key={r} className={r === nowRow ? 'outline outline-1 outline-dashed outline-blue-400' : ''}>
              <td className="px-1 py-0.5 whitespace-nowrap text-gray-200">${p.toFixed(p < 20 ? 2 : 1)}
                <span className="text-gray-500"> {((p / s.price - 1) * 100).toFixed(0)}%</span></td>
              {grid[r].map((v, c) => (
                <td key={c} className="px-1 py-0.5 text-right text-white" style={{ background: cellBg(v) }}>
                  {unit === '%'
                    ? `${v < 0 ? '−' : ''}${Math.abs(v).toFixed(0)}`
                    : `${v >= 0 ? '+' : '−'}${Math.abs(v) >= 1000 ? `${(Math.abs(v) / 1000).toFixed(1)}k` : Math.abs(v).toFixed(0)}`}</td>))}
            </tr>))}
        </tbody>
      </table>
      <div className="text-[10px] text-gray-500 mt-1">{unit === '%' ? (s.creditPerShare > 0 ? 'P/L as % of max profit (60 = 60%)' : 'P/L as % of the debit paid') : 'P/L in dollars for the whole position'} · dashed row = today's price</div>
    </div>
  );
}

function StrategyCard({ s, test = false }) {
  const [gtcIn, setGtcIn] = useState('');
  const [view, setView]   = useState('charts');
  const [ivMult, setIvMult] = useState(1);
  const [rangePct, setRangePct] = useState(25);
  const [unit, setUnit]   = useState('$');   // '$' dollars, '%' of max profit (credit) / of debit paid
  const model = React.useMemo(() => (s.error ? null : makeModel(s, ivMult)), [s, ivMult]);
  if (s.error) return (
    <div className="bg-gray-900 border border-gray-800 rounded-xl p-4 text-sm text-red-400">{s.symbol} {s.expiration}: {s.error}</div>);
  // the curves, redrawn from the client model so the IV slider moves them
  const em = s.expectedMove * ivMult;
  const decay = s.decay.map((p, i) => ({ date: p.date, flat: model(s.price, i), up: model(s.price + em, i), down: model(Math.max(s.price - em, 0.01), i) }));
  const halfDay = Math.round((isoDay(s.halfwayDate) - isoDay(s.decay[0].date)) / dayMs);
  const curve = s.curve.map(p => ({ price: p.price, today: model(p.price, 0), half: model(p.price, halfDay), expiry: model(p.price, s.decay.length - 1) }));
  const days = decay.map((_, i) => i);
  const dateAt = i => decay[i].date;
  // % base: a credit trade's max profit (60% = the usual close), a debit trade's cost
  const isCredit = s.creditPerShare > 0;
  const pctBase = isCredit ? (s.maxProfit || s.credit) : Math.abs(s.credit) || 1;
  const conv = v => (unit === '%' ? v / pctBase * 100 : v);
  const yFmt = v => (unit === '%' ? `${v >= 0 ? '' : '−'}${Math.abs(v).toFixed(0)}%` : money(v));
  // close price that books a given % of max profit (credit) or return on debit
  const pxForPct = pct => isCredit ? s.creditPerShare * (1 - pct / 100) : Math.abs(s.creditPerShare) * (1 + pct / 100);
  // What-if GTC price typed here (per share, per spread); otherwise Schwab's order or the 60% rule.
  const gtcPx = gtcIn !== '' && !isNaN(Number(gtcIn)) ? Number(gtcIn) : s.gtc?.price;
  // credit trades pay to close; debit trades (calendars, long options) get paid to close
  const gtcProfit = gtcPx != null
    ? (s.creditPerShare > 0 ? s.creditPerShare - gtcPx : s.creditPerShare + gtcPx) * 100 * s.units + (s.stockPnl || 0)
    : null;
  const fillIdx = gtcProfit != null ? decay.findIndex(p => p.flat >= gtcProfit - 0.005) : -1;
  const fillDate = fillIdx >= 0 ? dateAt(fillIdx) : null;
  const erIdx = s.earnings ? decay.findIndex(p => p.date === s.earnings) : -1;
  const avgIv = s.legs.filter(l => l.iv).reduce((a, l, _, arr) => a + l.iv / arr.length, 0);
  const up = s.pnlNow >= 0;
  const multiExp = new Set(s.legs.filter(l => l.expiration).map(l => l.expiration)).size > 1;
  const legs = s.legs.map(l => l.putCall === 'STOCK'
    ? `${l.qty > 0 ? '+' : '−'}${Math.abs(l.qty)} sh`
    : `${l.qty > 0 ? '+' : '−'}${Math.abs(l.qty)} ${l.strike}${l.putCall[0]}${multiExp ? ` ${shortDate(l.expiration)}` : ''}`).join(' / ');
  const stats = [
    ['Credit', money(s.credit)],
    ['Close now', money(s.closeNow)],
    ['Theta / day', <span className={s.thetaPerDay >= 0 ? 'text-green-400' : 'text-red-400'}>{s.thetaPerDay >= 0 ? '+' : ''}{money(s.thetaPerDay)}</span>],
    ['Max profit', money(s.maxProfit)],
    ['Max loss', s.maxLoss != null ? money(s.maxLoss) : s.label === 'Covered call' ? 'covered by shares' : 'unlimited'],
    ['Breakeven', s.breakevens.length ? s.breakevens.map(b => `$${b}`).join(' · ') : '—'],
    ['Return', s.returnOnRisk != null ? `${s.returnOnRisk}%` : '—'],
    ['1σ move', `±$${s.expectedMove}`],
  ];
  return (
    <div className="bg-gray-900 border border-gray-800 rounded-xl p-4 flex flex-col gap-3">
      <div className="flex justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-baseline gap-2 flex-wrap">
            <span className="text-lg font-bold text-white">{s.symbol}</span>
            <span className="text-sm text-gray-300">{s.label}</span>
            {s.earnings && <span className="text-[11px] font-semibold text-orange-300 bg-orange-950 rounded px-1.5">ER {shortDate(s.earnings)}</span>}
            {s.breached?.length > 0 && <span className="text-[11px] font-semibold text-red-300 bg-red-950 rounded px-1.5" title="Stock is through your short strike">{s.breached.join(' ')} breached</span>}
            {s.assignmentRisk && (
              <span className={`text-[11px] font-semibold rounded px-1.5 ${s.assignmentRisk.level === 'high' ? 'text-red-200 bg-red-900' : 'text-yellow-200 bg-yellow-900/60'}`}
                title={`In-the-money ${s.assignmentRisk.strike} call, ex-dividend ${s.assignmentRisk.exDate}${s.assignmentRisk.estimated ? ' (estimated)' : ''}: dividend $${s.assignmentRisk.dividend} vs the call's time value $${s.assignmentRisk.extrinsic}. Time value below the dividend = likely exercised the day before ex-div.`}>
                {s.assignmentRisk.level === 'high' ? 'Early assignment risk' : 'Ex-div watch'} {shortDate(s.assignmentRisk.exDate)}
              </span>)}
          </div>
          <div className="text-xs text-gray-500 font-mono">{legs} · {multiExp ? 'front exp' : 'exp'} {shortDate(s.expiration)} · {s.dte}d · stock ${s.price}</div>
        </div>
        <div className="text-right shrink-0">
          <div className={`text-lg font-mono font-semibold ${up ? 'text-green-400' : 'text-red-400'}`}>{up ? '+' : ''}{money(s.pnlNow)}</div>
          {s.pctOfMax != null && <div className="text-xs text-gray-500 font-mono">{s.pctOfMax}% of max</div>}
        </div>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-x-4 gap-y-1 text-xs">
        {stats.map(([k, v]) => (
          <div key={k} className="flex justify-between gap-2"><span className="text-gray-500">{k}</span><span className="font-mono text-gray-100 text-right">{v}</span></div>))}
      </div>

      {s.assignmentRisk?.level === 'high' && (
        <div className="rounded-lg bg-red-950/60 border border-red-900 px-3 py-2 text-xs text-red-200">
          Ex-dividend {shortDate(s.assignmentRisk.exDate)}{s.assignmentRisk.estimated ? ' (estimated)' : ''}: the ${s.assignmentRisk.strike} call has only ${s.assignmentRisk.extrinsic.toFixed(2)} of time value left,
          less than the ${s.assignmentRisk.dividend.toFixed(2)} dividend, so it's likely to be exercised the day before. Roll it out or up before then if you want to keep the shares and the dividend.
        </div>)}
      <div className="rounded-lg bg-gray-800/60 px-3 py-2 text-xs flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="text-yellow-300 font-semibold">
          {gtcIn !== '' ? (test ? 'Close target' : 'What-if close')
            : s.gtc?.source === 'schwab' ? 'GTC working at Schwab'
            : s.gtc ? (test ? 'Close target · 60% rule' : 'No GTC at Schwab · 60% rule')
            : 'Set a close price →'}
        </span>
        {gtcPx != null && <span className="font-mono text-gray-100">@ ${gtcPx.toFixed(2)} → {gtcProfit >= 0 ? '+' : ''}{money(gtcProfit)}
          <span className="text-gray-400"> ({(gtcProfit / pctBase * 100).toFixed(0)}%{isCredit ? ' of max' : ' on debit'})</span></span>}
        {gtcPx != null && (
          <span className="text-gray-400">
            {fillDate
              ? (fillIdx === 0 ? 'already there at today\'s mid' : `fills ≈ ${shortDate(fillDate)} (${fillIdx}d) if ${s.symbol} sits at $${s.price}`)
              : `not reached before expiry at $${s.price}`}
          </span>)}
        <div className="ml-auto flex items-center gap-1">
          {[50, 60, 70, 80].map(pct => {
            const px = Math.max(0, pxForPct(pct));
            const on = gtcPx != null && Math.abs(gtcPx - px) < 0.005;
            return <button key={pct} onClick={() => setGtcIn(px.toFixed(2))} title={`close at $${px.toFixed(2)}`}
              className={`px-1.5 py-0.5 rounded font-mono ${on ? 'bg-yellow-400 text-gray-900' : 'bg-gray-700 text-gray-300'}`}>{pct}%</button>;
          })}
          <label className="flex items-center gap-1 text-gray-500 ml-1">$
            <input value={gtcIn} onChange={e => setGtcIn(e.target.value)} inputMode="decimal" placeholder={gtcPx?.toFixed(2) ?? ''}
                   className="w-14 bg-gray-700 border border-gray-600 rounded px-1.5 py-0.5 text-gray-100 font-mono" />
          </label>
          {gtcIn !== '' && <button onClick={() => setGtcIn('')} className="text-gray-500 underline" title="back to the Schwab order / 60% rule">reset</button>}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs">
        <div className="flex rounded-md overflow-hidden border border-gray-700">
          {['charts', 'table'].map(v => (
            <button key={v} onClick={() => setView(v)}
              className={`px-3 py-1 capitalize ${view === v ? 'bg-indigo-600 text-white' : 'bg-gray-800 text-gray-400'}`}>{v}</button>))}
        </div>
        <div className="flex rounded-md overflow-hidden border border-gray-700" title={isCredit ? '% of max profit (the credit)' : '% return on the debit paid'}>
          {['$', '%'].map(u => (
            <button key={u} onClick={() => setUnit(u)}
              className={`px-2.5 py-1 ${unit === u ? 'bg-indigo-600 text-white' : 'bg-gray-800 text-gray-400'}`}>{u}</button>))}
        </div>
        <label className="flex items-center gap-2 text-gray-400" title="What if implied volatility moves? x1 = today's">
          IV {Math.round(avgIv * ivMult)}% <span className="text-gray-600">×{ivMult.toFixed(1)}</span>
          <input type="range" min="0.5" max="2" step="0.1" value={ivMult} onChange={e => setIvMult(Number(e.target.value))} className="w-24 accent-indigo-500" />
          {ivMult !== 1 && <button onClick={() => setIvMult(1)} className="text-gray-500 underline">reset</button>}
        </label>
        {view === 'table' && (
          <label className="flex items-center gap-2 text-gray-400">range ±{rangePct}%
            <input type="range" min="5" max="50" step="5" value={rangePct} onChange={e => setRangePct(Number(e.target.value))} className="w-24 accent-indigo-500" />
          </label>)}
      </div>

      {view === 'table' ? <PnlTable s={s} model={model} rangePct={rangePct} conv={conv} unit={unit} /> : <>
      <div>
        <div className="text-[11px] uppercase tracking-wide text-gray-500 mb-1">Theta decay · P/L by date</div>
        <LineChart xs={days} xFmt={i => shortDate(dateAt(i))} yFmt={yFmt}
          series={[
            { key: 'flat', name: `flat $${s.price}`, values: decay.map(p => conv(p.flat)), color: '#a5b4fc', width: 2.5 },
            { key: 'up', name: `+1σ`, values: decay.map(p => conv(p.up)), color: '#4ade80', dash: '6 4', width: 1.5 },
            { key: 'down', name: `−1σ`, values: decay.map(p => conv(p.down)), color: '#f87171', dash: '6 4', width: 1.5 },
          ]}
          hlines={gtcProfit != null ? [{ y: conv(gtcProfit), color: '#facc15', label: `close +${yFmt(conv(gtcProfit))}` }] : []}
          vlines={erIdx >= 0 ? [{ x: erIdx, color: '#fb923c', label: 'ER' }] : []}
          dots={fillIdx >= 0 ? [{ x: fillIdx, y: conv(decay[fillIdx].flat), color: '#facc15' }] : []} />
      </div>

      <div>
        <div className="text-[11px] uppercase tracking-wide text-gray-500 mb-1">P/L by stock price</div>
        <LineChart xs={curve.map(p => p.price)} xFmt={p => `$${p.toFixed(p < 20 ? 2 : 0)}`} yFmt={yFmt}
          series={[
            { key: 'today', name: 'today', values: curve.map(p => conv(p.today)), color: '#a5b4fc', width: 2 },
            { key: 'half', name: shortDate(s.halfwayDate), values: curve.map(p => conv(p.half)), color: '#9ca3af', dash: '6 4', width: 1.5 },
            { key: 'expiry', name: 'expiry', values: curve.map(p => conv(p.expiry)), color: '#f9fafb', width: 2 },
          ]}
          vlines={[{ x: s.price, color: '#60a5fa', label: 'now' }, ...s.breakevens.map(b => ({ x: b, color: '#6b7280', label: 'BE' }))]}
          hlines={gtcProfit != null ? [{ y: conv(gtcProfit), color: '#facc15' }] : []} />
      </div>
      </>}
    </div>
  );
}

// ─── STRATEGY TESTER ─────────────────────────────────────────────────────────
// Build a trade before placing it: start from a preset, then change any leg,
// strike, expiry, quantity or fill price. Priced off the live Schwab chain.
const PRESETS = [
  ['csp', 'Cash-secured put'], ['cc', 'Covered call'], ['pcs', 'Put credit spread'], ['ccs', 'Call credit spread'],
  ['ic', 'Iron condor'], ['jade', 'Jade lizard'], ['strangle', 'Short strangle'],
  ['pcal', 'Put calendar'], ['ccal', 'Call calendar'], ['custom', 'Custom'],
];
let legSeq = 1;

function chainMid(chain, exp, strike, pc) {
  const row = (chain?.rows?.[exp] || []).find(r => r.strike === Number(strike));
  const q = row?.[pc === 'PUT' ? 'put' : 'call'];
  return q?.mid ?? null;
}

function presetLegs(id, chain, delta, widthPct) {
  const S = chain.price;
  const exps = chain.expirations;
  const front = exps.reduce((b, e) => (Math.abs(e.dte - 35) < Math.abs(b.dte - 35) ? e : b), exps[0]).date;
  const back = (exps.find(e => e.dte >= (exps.find(x => x.date === front)?.dte ?? 0) + 21) || exps[exps.length - 1]).date;
  const rows = exp => chain.rows[exp] || [];
  const byDelta = (exp, pc) => {
    const side = pc === 'PUT' ? 'put' : 'call';
    const otm = rows(exp).filter(r => r[side] && (pc === 'PUT' ? r.strike < S : r.strike > S) && r[side].delta != null);
    if (!otm.length) return rows(exp)[0]?.strike;
    return otm.reduce((b, r) => (Math.abs(Math.abs(r[side].delta) - delta) < Math.abs(Math.abs(b[side].delta) - delta) ? r : b)).strike;
  };
  const near = (exp, k) => rows(exp).reduce((b, r) => (Math.abs(r.strike - k) < Math.abs(b - k) ? r.strike : b), rows(exp)[0]?.strike);
  const w = S * widthPct / 100;
  const atm = exp => near(exp, S);
  const L = (putCall, qty, strike, expiration) => ({ id: legSeq++, putCall, qty, strike, expiration,
    price: putCall === 'STOCK' ? S : chainMid(chain, expiration, strike, putCall) });
  const sp = byDelta(front, 'PUT'), sc = byDelta(front, 'CALL');
  switch (id) {
    case 'csp':      return [L('PUT', -1, sp, front)];
    case 'cc':       return [L('STOCK', 100), L('CALL', -1, sc, front)];
    case 'pcs':      return [L('PUT', -1, sp, front), L('PUT', 1, near(front, sp - w), front)];
    case 'ccs':      return [L('CALL', -1, sc, front), L('CALL', 1, near(front, sc + w), front)];
    case 'ic':       return [L('PUT', -1, sp, front), L('PUT', 1, near(front, sp - w), front),
                             L('CALL', -1, sc, front), L('CALL', 1, near(front, sc + w), front)];
    case 'jade':     return [L('PUT', -1, sp, front), L('CALL', -1, sc, front), L('CALL', 1, near(front, sc + w), front)];
    case 'strangle': return [L('PUT', -1, sp, front), L('CALL', -1, sc, front)];
    case 'pcal':     return [L('PUT', -1, atm(front), front), L('PUT', 1, atm(front), back)];
    case 'ccal':     return [L('CALL', -1, atm(front), front), L('CALL', 1, atm(front), back)];
    default:         return [L('PUT', -1, sp, front)];
  }
}

function StrategyTester() {
  const [open, setOpen]       = useState(false);
  const [sym, setSym]         = useState('');
  const [chain, setChain]     = useState(null);
  const [cerr, setCerr]       = useState('');
  const [loadingC, setLC]     = useState(false);
  const [preset, setPreset]   = useState('pcs');
  const [delta, setDelta]     = useState(0.2);
  const [widthPct, setWidth]  = useState(5);
  const [legs, setLegs]       = useState([]);
  const [result, setResult]   = useState(null);
  const [busy, setBusy]       = useState(false);

  function loadChain(e) {
    e?.preventDefault();
    const s = sym.trim().toUpperCase();
    if (!s) return;
    setLC(true); setCerr(''); setResult(null);
    fetch(`${API}/pnl/chain/${s}`).then(r => r.json()).then(d => {
      if (d.error) { setCerr(d.error); setChain(null); return; }
      setChain(d); setLegs(presetLegs(preset, d, delta, widthPct));
    }).catch(err => setCerr(err.message)).finally(() => setLC(false));
  }
  function applyPreset(id) { setPreset(id); if (chain) setLegs(presetLegs(id, chain, delta, widthPct)); }

  // re-price whenever the legs change (debounced)
  useEffect(() => {
    if (!chain || !legs.length) return;
    const t = setTimeout(() => {
      setBusy(true);
      fetch(`${API}/pnl/test`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol: chain.symbol, legs: legs.map(l => ({ putCall: l.putCall, qty: Number(l.qty) || 0,
          strike: l.strike != null ? Number(l.strike) : null, expiration: l.expiration || null,
          price: l.price === '' || l.price == null ? null : Number(l.price) })) }) })
        .then(r => r.json()).then(setResult).catch(err => setResult({ error: err.message })).finally(() => setBusy(false));
    }, 400);
    return () => clearTimeout(t);
  }, [legs, chain]);

  function update(id, patch) {
    setLegs(ls => ls.map(l => {
      if (l.id !== id) return l;
      const n = { ...l, ...patch };
      // a new strike / expiry / type re-quotes the fill at mid unless you typed one
      if (('strike' in patch || 'expiration' in patch || 'putCall' in patch) && !('price' in patch)) {
        if (n.putCall === 'STOCK') { n.price = chain.price; n.strike = null; n.expiration = null; n.qty = Math.sign(n.qty || 1) * 100; }
        else {
          n.expiration = n.expiration || chain.expirations[0].date;
          const ks = (chain.rows[n.expiration] || []).map(r => r.strike);
          if (n.strike == null || !ks.includes(Number(n.strike))) n.strike = ks.reduce((b, k) => (Math.abs(k - chain.price) < Math.abs(b - chain.price) ? k : b), ks[0]);
          n.price = chainMid(chain, n.expiration, n.strike, n.putCall);
        }
      }
      return n;
    }));
  }
  function addLeg() {
    const exp = chain.expirations[0].date, ks = (chain.rows[exp] || []).map(r => r.strike);
    const k = ks.reduce((b, x) => (Math.abs(x - chain.price) < Math.abs(b - chain.price) ? x : b), ks[0]);
    setLegs(ls => [...ls, { id: legSeq++, putCall: 'PUT', qty: -1, strike: k, expiration: exp, price: chainMid(chain, exp, k, 'PUT') }]);
  }

  const inp = 'bg-gray-800 border border-gray-700 rounded px-1.5 py-1 text-xs text-gray-100';
  return (
    <div className="bg-gray-900 border border-indigo-900/60 rounded-xl">
      <button onClick={() => setOpen(!open)} className="w-full flex justify-between items-center px-4 py-3 text-sm">
        <span className="font-semibold text-indigo-300">Strategy tester</span>
        <span className="text-gray-500 text-xs">{open ? 'hide' : 'try a trade before you place it'} {open ? '▴' : '▾'}</span>
      </button>
      {open && (
        <div className="px-4 pb-4 flex flex-col gap-3">
          <form onSubmit={loadChain} className="flex gap-2">
            <input value={sym} onChange={e => setSym(e.target.value.toUpperCase())} placeholder="Ticker, e.g. INTC"
                   className={`${inp} flex-1 text-sm py-1.5 uppercase`} />
            <button className="px-3 rounded bg-indigo-600 text-white text-sm">{loadingC ? '…' : 'Load chain'}</button>
          </form>
          {cerr && <div className="text-xs text-red-400">{cerr}</div>}
          {chain && (
            <>
              <div className="flex flex-wrap gap-1.5">
                {PRESETS.map(([id, name]) => (
                  <button key={id} onClick={() => applyPreset(id)}
                    className={`px-2 py-1 rounded text-xs ${preset === id ? 'bg-indigo-600 text-white' : 'bg-gray-800 text-gray-300'}`}>{name}</button>))}
              </div>
              <div className="flex flex-wrap gap-3 text-xs text-gray-400 items-center">
                <span>{chain.symbol} ${chain.price}</span>
                <label className="flex items-center gap-1">short Δ
                  <input type="number" step="0.05" min="0.05" max="0.5" value={delta} onChange={e => setDelta(Number(e.target.value))} className={`${inp} w-16`} /></label>
                <label className="flex items-center gap-1">wing width %
                  <input type="number" step="1" min="1" max="30" value={widthPct} onChange={e => setWidth(Number(e.target.value))} className={`${inp} w-14`} /></label>
                <button onClick={() => applyPreset(preset)} className="px-2 py-1 rounded bg-gray-800 text-gray-300">re-apply preset</button>
              </div>

              <div className="flex flex-col gap-1.5">
                {legs.map(l => {
                  const strikes = l.expiration ? (chain.rows[l.expiration] || []).map(r => r.strike) : [];
                  const mid = l.putCall !== 'STOCK' ? chainMid(chain, l.expiration, l.strike, l.putCall) : chain.price;
                  return (
                    <div key={l.id} className="flex flex-wrap items-center gap-1.5 text-xs">
                      <select value={l.qty < 0 ? 'sell' : 'buy'} onChange={e => update(l.id, { qty: Math.abs(l.qty) * (e.target.value === 'sell' ? -1 : 1) })}
                              className={`${inp} ${l.qty < 0 ? 'text-red-300' : 'text-green-300'}`}>
                        <option value="sell">Sell</option><option value="buy">Buy</option></select>
                      <input type="number" min="1" value={Math.abs(l.qty)} onChange={e => update(l.id, { qty: Math.sign(l.qty || -1) * Math.max(1, Number(e.target.value) || 1) })}
                             className={`${inp} w-16`} />
                      <select value={l.putCall} onChange={e => update(l.id, { putCall: e.target.value })} className={inp}>
                        <option value="PUT">Put</option><option value="CALL">Call</option><option value="STOCK">Shares</option></select>
                      {l.putCall !== 'STOCK' && <>
                        <select value={l.expiration || ''} onChange={e => update(l.id, { expiration: e.target.value })} className={inp}>
                          {chain.expirations.map(x => <option key={x.date} value={x.date}>{shortDate(x.date)} ({x.dte}d)</option>)}</select>
                        <select value={l.strike ?? ''} onChange={e => update(l.id, { strike: Number(e.target.value) })} className={inp}>
                          {strikes.map(k => <option key={k} value={k}>{k}</option>)}</select>
                      </>}
                      <label className="flex items-center gap-1 text-gray-500">fill $
                        <input inputMode="decimal" value={l.price ?? ''} onChange={e => update(l.id, { price: e.target.value })} className={`${inp} w-16 font-mono`} /></label>
                      {mid != null && Number(l.price) !== mid &&
                        <button onClick={() => update(l.id, { price: mid })} className="text-gray-500 underline">mid {mid}</button>}
                      <button onClick={() => setLegs(ls => ls.filter(x => x.id !== l.id))} className="ml-auto text-gray-500 hover:text-red-400 px-1">×</button>
                    </div>);
                })}
                <button onClick={addLeg} className="self-start text-xs text-indigo-300">+ add leg</button>
              </div>
              {busy && <div className="text-xs text-gray-500">pricing…</div>}
              {result && (result.error
                ? <div className="text-xs text-red-400">{result.error}</div>
                : <StrategyCard s={result} test />)}
            </>
          )}
        </div>
      )}
    </div>
  );
}

// Whole-book roll-up above the cards.
function PortfolioTotals({ t }) {
  if (!t || !t.positions) return null;
  const up = t.pnlNow >= 0;
  const cells = [
    ['P/L now', <span className={up ? 'text-green-400' : 'text-red-400'}>{up ? '+' : ''}{money(t.pnlNow)}</span>],
    ['Theta / day', <span className={t.thetaPerDay >= 0 ? 'text-green-400' : 'text-red-400'}>{t.thetaPerDay >= 0 ? '+' : ''}{money(t.thetaPerDay)}</span>],
    ['Delta', <span title="What the whole book gains or loses if every underlying rises 1% together">{t.deltaDollarsPer1pct >= 0 ? '+' : ''}{money(t.deltaDollarsPer1pct)} per +1%</span>],
    ['Capital at risk', <span title="Cash-secured put collateral plus spread max losses">{money(t.capitalAtRisk)}</span>],
    ['Credit open', money(t.creditOpen)],
    ['Shares under calls', money(t.sharesCovered)],
  ];
  return (
    <div className="bg-gray-900 border border-gray-800 rounded-xl p-3">
      <div className="flex justify-between items-baseline mb-2">
        <span className="text-[11px] uppercase tracking-wide text-gray-500">Portfolio · {t.positions} positions</span>
        {t.warnings > 0 && <span className="text-[11px] font-semibold text-red-300">{t.warnings} need a look ↓</span>}
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-x-4 gap-y-1 text-xs">
        {cells.map(([k, v]) => (
          <div key={k} className="flex justify-between gap-2"><span className="text-gray-500">{k}</span><span className="font-mono text-gray-100 text-right">{v}</span></div>))}
      </div>
      {t.byExpiration?.length > 1 && (
        <div className="mt-2 pt-2 border-t border-gray-800 flex flex-wrap gap-x-4 gap-y-1 text-[11px] font-mono text-gray-400">
          {t.byExpiration.map(e => <span key={e.expiration}>{shortDate(e.expiration)}: {e.positions} · {money(e.capital)} at risk</span>)}
        </div>)}
    </div>
  );
}

function PnlTab() {
  const [data, setData] = useState(null);
  const [err, setErr] = useState('');
  const [loading, setLoading] = useState(true);
  const load = useCallback(() => {
    setLoading(true);
    fetch(`${API}/pnl`).then(r => r.json()).then(d => { setData(d); setErr(d.error || ''); })
      .catch(e => setErr(e.message)).finally(() => setLoading(false));
  }, []);
  useEffect(() => { load(); }, [load]);
  const strategies = data?.strategies || [];
  return (
    <div className="flex-1 w-full max-w-4xl mx-auto px-3 py-3 flex flex-col gap-3">
      <div className="flex items-center justify-between text-xs text-gray-500">
        <span>Schwab option positions · options only (covered-call shares not in the curve) · IV held constant</span>
        <button onClick={load} className="px-2 py-0.5 rounded bg-gray-800 text-gray-300">{loading ? 'Loading…' : '↻ Refresh'}</button>
      </div>
      {err && <div className="text-sm text-red-400">{err}</div>}
      <PortfolioTotals t={data?.totals} />
      <StrategyTester />
      {data?.ordersError && <div className="text-xs text-yellow-500">Couldn't read open orders from Schwab, so GTCs show the 60% rule instead ({data.ordersError}).</div>}
      {!loading && !err && strategies.length === 0 && <div className="text-sm text-gray-500">No open option positions at Schwab.</div>}
      {strategies.map(s => <StrategyCard key={`${s.symbol}|${s.expiration}`} s={s} />)}
    </div>
  );
}

function PositionsTab() {
  const [watchlist,       setWatchlist]       = useState([]);  // [{symbol, entryCondition, notes, costBasis, shares}]
  const [input,           setInput]           = useState('');
  const [inputErr,        setInputErr]        = useState('');
  const [expandedSym,     setExpandedSym]     = useState(null);
  const [scanResults,     setScanResults]     = useState({});
  const [ccResults,       setCcResults]       = useState({});   // covered-call results, keyed by symbol
  const [ccLoading,       setCcLoading]       = useState({});
  const [allowBelowBasis, setAllowBelowBasis] = useState({});   // per-symbol toggle
  const [ccHeatmapSym,    setCcHeatmapSym]    = useState(null); // symbol currently showing the CC heatmap
  const [ccCouncilSym,    setCcCouncilSym]    = useState(null); // symbol with the covered-call council open
  const [schwabPos,       setSchwabPos]       = useState({});   // {SYM: {shares, costBasis}} live from Schwab
  const [schwabErr,       setSchwabErr]       = useState(null);
  const [soldSyms,        setSoldSyms]        = useState([]);   // sold at Schwab: their typed shares/basis are ignored
  const [oldBasis,        setOldBasis]        = useState({});   // {SYM: typed basis left over from a lot since sold}
  const inputRef = useRef(null);

  useEffect(() => {
    fetch(`${API}/config`)
      .then(r => r.json())
      .then(cfg => setWatchlist((cfg.watchlist ?? []).map(normaliseItem)))
      .catch(() => {});
    fetch(`${API}/positions/shares`)
      .then(r => r.ok ? r.json() : { positions: {}, error: `HTTP ${r.status}` })
      .then(d => { setSchwabPos(d.positions || {}); setSchwabErr(d.error || null); setSoldSyms(d.sold || []); setOldBasis(d.oldBasis || {}); })
      .catch(e => setSchwabErr(e.message));
  }, []);

  // A saved entry without the shares/basis of a lot that was sold at Schwab.
  const dropSold = useCallback(w => {
    if (soldSyms.includes(w.symbol)) return { ...w, shares: null, costBasis: null };
    if (oldBasis[w.symbol] != null && w.costBasis === oldBasis[w.symbol]) return { ...w, costBasis: null };
    return w;
  }, [soldSyms, oldBasis]);

  // What's shown: the saved list with Schwab's share counts laid over it, plus
  // any Schwab holding not on it yet. Schwab's count wins; a typed cost basis
  // wins over Schwab's average (it may be net of premiums). Never saved back —
  // only notes/basis/condition edits are.
  const view = React.useMemo(() => {
    const saved = new Set(watchlist.map(w => w.symbol));
    const merged = watchlist.map(dropSold).map(w => {
      const p = schwabPos[w.symbol];
      return p
        ? { ...w, shares: p.shares, costBasis: w.costBasis || p.costBasis, schwabCostBasis: p.costBasis, fromSchwab: true, saved: true }
        : { ...w, saved: true };
    });
    Object.keys(schwabPos).sort().forEach(sym => {
      if (saved.has(sym)) return;
      const p = schwabPos[sym];
      merged.push({ symbol: sym, entryCondition: 'Any', notes: '', costBasis: p.costBasis, shares: p.shares,
                    schwabCostBasis: p.costBasis, fromSchwab: true, saved: false });
    });
    const held = w => (w.shares ?? 0) > 0;
    return [...merged.filter(held), ...merged.filter(w => !held(w))];
  }, [watchlist, schwabPos, dropSold]);

  async function persistWatchlist(next) {
    const current = await fetch(`${API}/config`).then(r => r.json());
    await fetch(`${API}/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...current, watchlist: next }),
    });
  }

  function validate(raw) {
    const sym = raw.trim().toUpperCase();
    if (!sym)                               return [null, 'Enter a symbol.'];
    if (sym.length > 6)                     return [null, 'Max 6 characters.'];
    if (!/^[A-Z.]+$/.test(sym))            return [null, 'Letters only.'];
    if (watchlist.some(w => w.symbol === sym)) return [null, `${sym} already in list.`];
    return [sym, ''];
  }

  function handleAdd() {
    const [sym, err] = validate(input);
    if (err) { setInputErr(err); return; }
    const next = [...watchlist, { symbol: sym, entryCondition: 'Any', notes: '', costBasis: null, shares: null }];
    setWatchlist(next);
    setInput('');
    setInputErr('');
    persistWatchlist(next).catch(() => {});
    inputRef.current?.focus();
  }

  function handleRemove(sym) {
    const next = watchlist.filter(w => w.symbol !== sym);
    setWatchlist(next);
    if (expandedSym === sym) setExpandedSym(null);
    setScanResults(prev => { const c = { ...prev }; delete c[sym]; return c; });
    setCcResults(prev => { const c = { ...prev }; delete c[sym]; return c; });
    persistWatchlist(next).catch(() => {});
  }

  function handleChipUpdate(sym, patch) {
    // typing shares or a basis for a sold name starts it fresh: the sold
    // lot's other number is cleared rather than coming back
    const restart = soldSyms.includes(sym) && ('shares' in patch || 'costBasis' in patch);
    if (restart) {
      patch = { shares: null, costBasis: null, ...patch };
      setSoldSyms(prev => prev.filter(s => s !== sym));
    }
    const next = watchlist.some(w => w.symbol === sym)
      ? watchlist.map(w => w.symbol === sym ? { ...w, ...patch } : w)
      : [...watchlist, { symbol: sym, entryCondition: 'Any', notes: '', costBasis: null, shares: null, ...patch }];
    setWatchlist(next);
    if (restart) fetch(`${API}/positions/sold/${sym}/clear`, { method: 'POST' }).catch(() => {});
    persistWatchlist(next).catch(() => {});
  }

  async function handleScanOne(sym) {
    setScanResults(prev => ({ ...prev, [sym]: 'loading' }));
    try {
      const data = await fetch(`${API}/scan/${sym}`).then(r => r.json());
      setScanResults(prev => ({ ...prev, [sym]: data }));
    } catch (e) {
      setScanResults(prev => ({ ...prev, [sym]: { symbol: sym, error: true, errorMessage: e.message } }));
    }
  }

  async function handleGetCoveredCall(item) {
    const sym = item.symbol;
    setCcLoading(prev => ({ ...prev, [sym]: true }));
    try {
      const data = await fetch(`${API}/covered-call/${sym}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          costBasis: Number(item.costBasis),
          shares: Number(item.shares),
          allowBelowBasis: !!allowBelowBasis[sym],
          targetDelta: item.targetDelta || null,
        }),
      }).then(r => r.json());
      setCcResults(prev => ({ ...prev, [sym]: data }));
    } catch (e) {
      setCcResults(prev => ({ ...prev, [sym]: { symbol: sym, error: true, errorMessage: e.message } }));
    } finally {
      setCcLoading(prev => ({ ...prev, [sym]: false }));
    }
  }

  return (
    <div className={`flex-1 overflow-auto px-6 py-6 ${ccCouncilSym ? 'max-w-6xl' : 'max-w-4xl'}`}>
      <h2 className="text-sm font-semibold text-gray-300 mb-1">Positions</h2>
      <p className="text-xs text-gray-600 mb-1">Shares in your Schwab account load automatically (tagged Schwab). When you sell there, they drop off. Type in shares held anywhere else. A cost basis you type wins over Schwab's average cost. The Screener scans your Watchlist plus everything held here.</p>
      {schwabErr && <p className="text-xs text-yellow-500 mb-1">Couldn't reach Schwab for share positions ({schwabErr}), so typed share counts are shown.</p>}
      <p className="text-xs text-gray-700 mb-5">Positions persist across redeploys as long as a Railway volume is attached to this service. Without one, edits still live in the running container and reset to <code className="text-gray-600">config.default.json</code> on the next deploy.</p>

      <BalanceCard />
      <ExposureBoard />
      <CoveredCallBoard positionCount={view.filter(w => w.costBasis && (w.shares ?? 0) >= 100).length} />
      <RollBoard />

      {/* ── add input ── */}
      <div className="flex gap-2 mb-2">
        <input
          ref={inputRef}
          type="text"
          value={input}
          onChange={e => { setInput(e.target.value.toUpperCase()); setInputErr(''); }}
          onKeyDown={e => { if (e.key === 'Enter') handleAdd(); }}
          maxLength={6}
          placeholder="TICKER"
          className="w-32 bg-gray-800 border border-gray-700 rounded-lg px-3 py-1.5 font-mono text-sm text-white placeholder-gray-600 focus:outline-none focus:ring-1 focus:ring-indigo-500"
        />
        <button onClick={handleAdd}
          className="px-4 py-1.5 bg-indigo-600 hover:bg-indigo-500 text-white text-sm font-semibold rounded-lg transition-colors">
          + Add
        </button>
      </div>
      {inputErr && <p className="text-red-400 text-xs mb-3">{inputErr}</p>}

      {/* ── chips ── */}
      {view.length === 0 ? (
        <p className="text-gray-600 text-sm mt-4">No symbols yet.</p>
      ) : (
        <div className="flex flex-col gap-2 mt-4">
          {view.map(item => {
            const { symbol: sym, entryCondition, notes, costBasis, shares, fromSchwab, schwabCostBasis, targetDelta } = item;
            const typedBasis  = watchlist.map(dropSold).find(w => w.symbol === sym)?.costBasis ?? null;
            const isExpanded  = expandedSym === sym;
            const hasInfo     = (entryCondition && entryCondition !== 'Any') || notes || costBasis;
            const hasPosition = costBasis && shares;
            const ccPrice     = ccResults[sym]?.price;
            const underwater  = hasPosition && ccPrice != null && ccPrice < Number(costBasis);

            return (
              <div key={sym}
                className={`bg-gray-800 border rounded-xl transition-colors
                  ${isExpanded ? 'border-indigo-700' : 'border-gray-700'}`}>

                {/* collapsed header row */}
                <div className="flex items-center gap-1 px-3 py-1.5">
                  <button
                    onClick={() => setExpandedSym(isExpanded ? null : sym)}
                    className="flex items-center gap-2 flex-1 min-w-0 text-left"
                  >
                    <span className="font-mono font-semibold text-white text-sm">{sym}</span>
                    {hasPosition && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-900/60 text-emerald-300">
                        {shares}sh @ {fmt.dollar(costBasis)}
                      </span>
                    )}
                    {fromSchwab && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-sky-900/60 text-sky-300" title="Share count read live from your Schwab account">Schwab</span>
                    )}
                    {!isExpanded && hasInfo && (
                      <span className="text-[10px] text-gray-500 truncate flex items-center gap-1">
                        {entryCondition !== 'Any' && (
                          <span className="text-indigo-400">{entryCondition}</span>
                        )}
                        {entryCondition !== 'Any' && notes && <span className="text-gray-700">·</span>}
                        {notes && <span>{notes}</span>}
                      </span>
                    )}
                    <span className={`ml-auto text-[10px] text-gray-600 transition-transform inline-block ${isExpanded ? 'rotate-90' : ''}`}>▶</span>
                  </button>

                  {hasPosition && (
                    <button
                      onClick={e => { e.stopPropagation(); handleGetCoveredCall(item); }}
                      disabled={ccLoading[sym]}
                      title={`Covered call scan for ${sym}`}
                      className="ml-2 px-2 py-0.5 text-xs rounded-full bg-emerald-800 hover:bg-emerald-600 text-emerald-200 disabled:opacity-40 transition-colors">
                      {ccLoading[sym] ? '…' : 'CC'}
                    </button>
                  )}
                  {hasPosition && (
                    <button
                      onClick={e => { e.stopPropagation(); setCcHeatmapSym(prev => prev === sym ? null : sym); }}
                      title={`Covered call heatmap for ${sym}`}
                      className={`ml-1.5 px-2 py-0.5 text-xs rounded-full transition-colors
                        ${ccHeatmapSym === sym ? 'bg-emerald-600 text-white' : 'bg-gray-700 hover:bg-emerald-700 text-gray-300'}`}>
                      ≡
                    </button>
                  )}
                  {underwater && (
                    <button
                      onClick={e => { e.stopPropagation(); setCcCouncilSym(prev => prev === sym ? null : sym); }}
                      title={`${sym} is below your basis — ask the Council: call above basis, call below, hold, or exit?`}
                      className={`ml-1.5 px-2 py-0.5 text-xs rounded-full transition-colors
                        ${ccCouncilSym === sym ? 'bg-indigo-600 text-white' : 'bg-gray-700 hover:bg-indigo-700 text-gray-300'}`}>
                      Council
                    </button>
                  )}
                  <button
                    onClick={e => { e.stopPropagation(); handleScanOne(sym); }}
                    disabled={scanResults[sym] === 'loading'}
                    title={`CSP scan ${sym}`}
                    className="ml-2 px-2 py-0.5 text-xs rounded-full bg-indigo-800 hover:bg-indigo-600 text-indigo-200 disabled:opacity-40 transition-colors">
                    {scanResults[sym] === 'loading' ? '…' : '▶'}
                  </button>
                  {fromSchwab ? (
                    <span className="w-5 h-5" title="Held at Schwab: it leaves this list when you sell it" />
                  ) : (
                    <button
                      onClick={e => { e.stopPropagation(); handleRemove(sym); }}
                      title={`Remove ${sym}`}
                      className="w-5 h-5 flex items-center justify-center rounded-full text-gray-500 hover:bg-red-900/60 hover:text-red-400 transition-colors text-xs">
                      ×
                    </button>
                  )}
                </div>

                {/* expanded fields */}
                {isExpanded && (
                  <div className="px-3 pb-3 pt-1 border-t border-gray-700 flex flex-wrap gap-3 items-end">
                    <div className="flex flex-col gap-1">
                      <label className="text-[10px] uppercase tracking-wide text-gray-500">Entry Condition</label>
                      <select
                        value={entryCondition}
                        onChange={e => handleChipUpdate(sym, { entryCondition: e.target.value })}
                        className="bg-gray-700 border border-gray-600 rounded px-2 py-1 text-xs text-gray-100 focus:outline-none focus:ring-1 focus:ring-indigo-500"
                      >
                        {ENTRY_CONDITIONS.map(c => <option key={c} value={c}>{c}</option>)}
                      </select>
                    </div>
                    <div className="flex flex-col gap-1">
                      <label className="text-[10px] uppercase tracking-wide text-gray-500">Cost Basis ($/sh)</label>
                      <input
                        type="number" step="0.01" min="0"
                        value={(fromSchwab ? typedBasis : costBasis) ?? ''}
                        onChange={e => handleChipUpdate(sym, { costBasis: e.target.value === '' ? null : Number(e.target.value) })}
                        placeholder={fromSchwab && schwabCostBasis ? `Schwab ${schwabCostBasis}` : 'e.g. 81.15'}
                        className="bg-gray-700 border border-gray-600 rounded px-2 py-1 text-xs text-gray-100 placeholder-gray-600 focus:outline-none focus:ring-1 focus:ring-indigo-500 w-24"
                      />
                    </div>
                    {fromSchwab && typedBasis != null && schwabCostBasis != null && Math.abs(typedBasis - schwabCostBasis) >= 0.01 && (
                      <span className="text-[10px] text-gray-500 pb-1.5" title="Clear your typed basis to use Schwab's">Schwab avg {fmt.dollar(schwabCostBasis)}</span>
                    )}
                    <div className="flex flex-col gap-1">
                      <label className="text-[10px] uppercase tracking-wide text-gray-500">Shares{fromSchwab ? ' (Schwab)' : ''}</label>
                      <input
                        disabled={fromSchwab}
                        type="number" step="1" min="0"
                        value={shares ?? ''}
                        onChange={e => handleChipUpdate(sym, { shares: e.target.value === '' ? null : Number(e.target.value) })}
                        placeholder="100"
                        className="bg-gray-700 border border-gray-600 rounded px-2 py-1 text-xs text-gray-100 placeholder-gray-600 focus:outline-none focus:ring-1 focus:ring-indigo-500 w-20 disabled:opacity-60"
                      />
                    </div>
                    <div className="flex flex-col gap-1">
                      <label className="text-[10px] uppercase tracking-wide text-gray-500" title="Covered calls for this position aim at this delta. Blank = the global target.">CC target Δ</label>
                      <input
                        type="number" step="0.01" min="0.05" max="0.5"
                        defaultValue={targetDelta ?? ''}
                        onBlur={e => {
                          // saved on blur, not per keystroke: "0" on the way to
                          // "0.15" would otherwise clear the field
                          const v = e.target.value === '' ? null : Number(e.target.value);
                          const next = v != null && v > 0 && v < 1 ? v : null;
                          if (next !== (targetDelta ?? null)) handleChipUpdate(sym, { targetDelta: next });
                          if (next == null) e.target.value = '';
                        }}
                        onKeyDown={e => { if (e.key === 'Enter') e.target.blur(); }}
                        placeholder="0.20"
                        className="bg-gray-700 border border-gray-600 rounded px-2 py-1 text-xs text-gray-100 placeholder-gray-600 focus:outline-none focus:ring-1 focus:ring-indigo-500 w-16"
                      />
                    </div>
                    {hasPosition && (
                      <label className="flex items-center gap-1.5 text-[10px] text-gray-500 pb-1.5">
                        <input
                          type="checkbox"
                          checked={!!allowBelowBasis[sym]}
                          onChange={e => setAllowBelowBasis(prev => ({ ...prev, [sym]: e.target.checked }))}
                        />
                        Allow strikes below basis
                      </label>
                    )}
                    <div className="flex flex-col gap-1 flex-1 min-w-[8rem]">
                      <label className="text-[10px] uppercase tracking-wide text-gray-500">Notes</label>
                      <input
                        type="text"
                        value={notes}
                        onChange={e => handleChipUpdate(sym, { notes: e.target.value })}
                        placeholder="e.g. Wait for IV > 100"
                        className="bg-gray-700 border border-gray-600 rounded px-2 py-1 text-xs text-gray-100 placeholder-gray-600 focus:outline-none focus:ring-1 focus:ring-indigo-500 w-full"
                      />
                    </div>
                  </div>
                )}

                {/* covered-call council (underwater positions only) */}
                {ccCouncilSym === sym && underwater && (
                  <div className="border-t border-gray-700 rounded-b-xl overflow-hidden">
                    <CouncilPanel symbol={sym} mode="cc"
                      position={{ costBasis: Number(costBasis), shares: Number(shares) }}
                      onClose={() => setCcCouncilSym(null)} />
                  </div>
                )}

                {/* covered-call heatmap */}
                {ccHeatmapSym === sym && hasPosition && (
                  <HeatmapPanel
                    symbol={sym}
                    recommendedContract={ccResults[sym]?.contract}
                    fetchUrl={`${API}/heatmap/covered-call/${sym}?costBasis=${costBasis}&shares=${shares}&allowBelowBasis=${!!allowBelowBasis[sym]}`}
                    metrics={CC_HEATMAP_METRICS}
                    detailFields={CC_DETAIL_FIELDS}
                    capFlagKey="belowCostBasis"
                    capLabel="below basis"
                    title="Covered Call Heatmap"
                  />
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* scan result cards */}
      <div className="mt-3">
        {view
          .filter(w => scanResults[w.symbol] && scanResults[w.symbol] !== 'loading')
          .map(w => (
            <ContractCard
              key={`csp-${w.symbol}`}
              result={scanResults[w.symbol]}
              onClose={() => setScanResults(prev => { const c = { ...prev }; delete c[w.symbol]; return c; })}
            />
          ))}
        {view
          .filter(w => ccResults[w.symbol])
          .map(w => (
            <CoveredCallCard
              key={`cc-${w.symbol}`}
              result={ccResults[w.symbol]}
              onClose={() => setCcResults(prev => { const c = { ...prev }; delete c[w.symbol]; return c; })}
            />
          ))}
      </div>
    </div>
  );
}

// ─── ROOT APP ────────────────────────────────────────────────────────────────

// ─── WATCHLIST (phone-first) ─────────────────────────────────────────────────
// Live Schwab quotes for a short list, refreshed every 15s while the screen is
// visible. Separate from the screener's scan list. Tap a row for a chart.
const WATCH_REFRESH_MS = 15000;

function daysUntil(iso) {
  if (!iso) return null;
  const d = new Date(iso + 'T12:00:00'), now = new Date();
  return Math.round((d - now) / 86400000);
}

// Where the price sits in its 52-week range: bottom fifth green, top fifth
// red. Measured as a share of the range (not % above the low) so a stock
// with a 5x range and a sleepy one compare fairly. A range position, not a
// buy/sell call.
function rangeInfo(q) {
  if (!q || q.low52 == null || q.high52 == null || q.high52 <= q.low52) return null;
  const pos = Math.min(1, Math.max(0, (q.last - q.low52) / (q.high52 - q.low52)));
  const aboveLow = (q.last / q.low52 - 1) * 100, belowHigh = (1 - q.last / q.high52) * 100;
  const tone = pos <= 0.2 ? 'low' : pos >= 0.8 ? 'high' : 'mid';
  return { pos, aboveLow, belowHigh, tone };
}

function RangeBar({ q, compact = false }) {
  const r = rangeInfo(q);
  if (!r) return null;
  const dot = { low: 'bg-green-400', high: 'bg-red-400', mid: 'bg-gray-400' }[r.tone];
  const txt = { low: 'text-green-400', high: 'text-red-400', mid: 'text-gray-500' }[r.tone];
  return (
    <div className="mt-1.5 flex items-center gap-2 text-[11px] font-mono">
      <span className={`text-gray-600 ${compact ? 'hidden sm:inline' : ''}`}>{q.low52.toFixed(2)}</span>
      <div className="relative flex-1 h-1.5 rounded-full bg-gray-800">
        <div className={`absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-2.5 h-2.5 rounded-full ${dot}`} style={{ left: `${r.pos * 100}%` }} />
      </div>
      <span className={`text-gray-600 ${compact ? 'hidden sm:inline' : ''}`}>{q.high52.toFixed(2)}</span>
      <span className={`${compact ? 'whitespace-nowrap' : 'w-20'} text-right ${txt}`}>{r.pos >= 0.5 ? `${r.belowHigh.toFixed(0)}% off hi` : `+${r.aboveLow.toFixed(0)}% off lo`}</span>
    </div>
  );
}

// Positions first, then sectors (A–Z), unknown sector last; within a group
// your own order is kept, so ↑/↓ still works.
// merge=true (two-column mode): one "Watching" group sorted by sector, with
// the sector on each tile, so single-name sectors don't leave half-empty rows.
function groupWatch(data, merge = false) {
  const held = data.symbols.filter(s => (data.held[s] || []).length);
  const rest = data.symbols.filter(s => !(data.held[s] || []).length);
  const bySector = {};
  for (const s of rest) {
    const sec = (data.sectors && data.sectors[s] && data.sectors[s].sector) || 'Other';
    (bySector[sec] = bySector[sec] || []).push(s);
  }
  const names = Object.keys(bySector).sort((a, b) => (a === 'Other') - (b === 'Other') || a.localeCompare(b));
  if (merge) {
    const watching = names.flatMap(n => bySector[n]);
    return [...(held.length ? [{ title: 'Your positions', syms: held }] : []),
            ...(watching.length ? [{ title: 'Watching', syms: watching, showSector: true }] : [])];
  }
  return [...(held.length ? [{ title: 'Your positions', syms: held }] : []), ...names.map(n => ({ title: n, syms: bySector[n] }))];
}

// Tap-to-expand fundamentals for one name (Schwab, yfinance fallback).
// Consensus, analyst count, buy/hold/sell bar and the 12-month targets vs today.
function AnalystBlock({ a, price }) {
  if (!a) return <div className="text-[11px] text-gray-600 mt-2">No analyst coverage</div>;
  const tone = a.mean == null ? 'text-gray-200' : a.mean < 2.5 ? 'text-green-400' : a.mean < 3.5 ? 'text-yellow-300' : 'text-red-400';
  const s = a.split, tot = s ? s.buy + s.hold + s.sell : 0;
  const up = a.targetMean && price ? (a.targetMean / price - 1) * 100 : null;
  return (
    <div className="mt-2 mb-2 text-xs">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-gray-400">Analysts</span>
        <span>
          <span className={`font-semibold ${tone}`}>{a.rating ?? '—'}</span>
          {a.mean != null && <span className="text-gray-500 font-mono"> {a.mean.toFixed(1)}/5</span>}
          {a.analysts && <span className="text-gray-500"> · {a.analysts} analysts</span>}
        </span>
      </div>
      {tot > 0 && (
        <div className="mt-1">
          <div className="flex h-1.5 rounded overflow-hidden bg-gray-800">
            <div className="bg-green-500" style={{ width: `${s.buy / tot * 100}%` }} />
            <div className="bg-yellow-400" style={{ width: `${s.hold / tot * 100}%` }} />
            <div className="bg-red-500" style={{ width: `${s.sell / tot * 100}%` }} />
          </div>
          <div className="text-[10px] text-gray-500 mt-0.5 font-mono">{s.buy} buy · {s.hold} hold · {s.sell} sell</div>
        </div>)}
      {a.targetMean != null && (
        <div className="flex justify-between gap-2 mt-1">
          <span className="text-gray-500">12-mo target</span>
          <span className="font-mono text-gray-100">
            ${a.targetMean.toFixed(2)}
            {up != null && <span className={up >= 0 ? 'text-green-400' : 'text-red-400'}> ({up >= 0 ? '+' : ''}{up.toFixed(0)}%)</span>}
            {a.targetLow != null && a.targetHigh != null && <span className="text-gray-500"> · {a.targetLow.toFixed(0)}–{a.targetHigh.toFixed(0)}</span>}
          </span>
        </div>)}
    </div>
  );
}

// Five newest headlines (Yahoo, cached 30 min server-side), under the fundamentals.
function ago(iso) {
  if (!iso) return '';
  const m = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000));
  if (m < 60) return `${m}m ago`;
  if (m < 48 * 60) return `${Math.round(m / 60)}h ago`;
  return `${Math.round(m / 1440)}d ago`;
}

function NewsList({ sym }) {
  const [d, setD] = useState(null);
  useEffect(() => {
    let live = true;
    fetch(`${API}/news/${sym}`).then(r => r.json()).then(x => live && setD(x)).catch(e => live && setD({ items: [], error: e.message }));
    return () => { live = false; };
  }, [sym]);
  if (!d) return <div className="text-[11px] text-gray-600 mt-3">Loading headlines…</div>;
  return (
    <div className="mt-3 border-t border-gray-800 pt-2">
      <div className="text-[11px] uppercase tracking-wide text-gray-500 mb-1">News</div>
      {d.items.length === 0
        ? <div className="text-[11px] text-gray-600">{d.error ? "Couldn't load headlines" : 'No recent headlines'}</div>
        : <ul className="flex flex-col gap-1.5">
            {d.items.map((n, i) => (
              <li key={i}>
                <a href={n.url} target="_blank" rel="noopener noreferrer" className="block text-xs text-gray-200 hover:text-indigo-300 leading-snug">
                  {n.title}
                  <span className="block text-[10px] text-gray-500">{[n.source, ago(n.published)].filter(Boolean).join(' · ')}</span>
                </a>
              </li>))}
          </ul>}
    </div>
  );
}

function FundCard({ sym, price }) {
  const [f, setF] = useState(null);
  useEffect(() => {
    let live = true;
    fetch(`${API}/fundamentals/${sym}`).then(r => r.json()).then(d => { if (live) setF(d); }).catch(() => {});
    return () => { live = false; };
  }, [sym]);
  if (!f) return <div className="text-[11px] text-gray-600 mt-2">Loading fundamentals…</div>;
  if (f.error) return null;
  const pct = v => v == null ? '—' : `${v > 0 ? '+' : ''}${v.toFixed(1)}%`;
  const plain = v => v == null ? '—' : `${v.toFixed(1)}%`;
  const cap = v => v == null ? '—' : v >= 1e12 ? `$${(v / 1e12).toFixed(2)}T` : v >= 1e9 ? `$${(v / 1e9).toFixed(1)}B` : `$${(v / 1e6).toFixed(0)}M`;
  const de = f.debtToEquity == null ? null : f.debtToEquity > 10 ? f.debtToEquity / 100 : f.debtToEquity;
  const tone = v => v == null ? 'text-gray-300' : v < 0 ? 'text-red-400' : 'text-gray-100';
  const items = [
    ['Market cap', cap(f.marketCap), 'text-gray-100'],
    ['P/E', f.pe ? `${f.pe.toFixed(1)}×` : 'n/a — no profit', 'text-gray-100'],
    ['Revenue growth', pct(f.revenueGrowth), tone(f.revenueGrowth)],
    ['Gross margin', plain(f.grossMargin), tone(f.grossMargin)],
    ['Operating margin', plain(f.operatingMargin), tone(f.operatingMargin)],
    ['Net margin', plain(f.netMargin), tone(f.netMargin)],
    ['Debt / equity', de == null ? '—' : `${de.toFixed(2)}×`, 'text-gray-100'],
    ['Dividend yield', f.dividendYield ? plain(f.dividendYield) : 'none', 'text-gray-100'],
  ];
  return (
    <div className="mt-3">
      {f.beta != null && (
        <div className="text-xs mb-2">
          <span className="text-gray-400">Beta </span>
          <span className={`font-mono font-semibold ${f.beta >= 2 ? 'text-orange-300' : 'text-gray-100'}`}>{f.beta.toFixed(2)}</span>
          <span className="text-gray-500"> — tends to move ~{f.beta.toFixed(1)}× as much as the market
            {f.beta >= 2 ? '; a given cushion protects you less here' : ''}</span>
        </div>)}
      <AnalystBlock a={f.analyst} price={price} />
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-8 gap-y-1 text-xs">
        {items.map(([k, v, c]) => (
          <div key={k} className="flex justify-between gap-2"><span className="text-gray-500">{k}</span><span className={`font-mono ${c}`}>{v}</span></div>))}
      </div>
      <div className="text-[10px] text-gray-600 mt-1">Trailing 12 months · {f.source === 'schwab' ? 'Schwab' : 'Yahoo'} · analyst ratings from Yahoo</div>
    </div>
  );
}

// Set or clear a symbol's entry level (the price you'd buy at or below).
function EntryEditor({ target, onSave }) {
  const [v, setV] = useState(target != null ? String(target) : '');
  return (
    <div className="flex items-center gap-2 mt-2 text-xs">
      <span className="text-gray-500">Entry at/below $</span>
      <input value={v} onChange={e => setV(e.target.value)} inputMode="decimal" placeholder="none"
        className="w-24 bg-gray-800 border border-gray-700 rounded px-2 py-1 font-mono text-white focus:outline-none focus:ring-1 focus:ring-indigo-500" />
      <button onClick={() => onSave(v)} className="px-2.5 py-1 rounded bg-gray-800 text-gray-300">Save</button>
      {target != null && <button onClick={() => onSave('')} className="px-2.5 py-1 rounded bg-gray-800 text-red-400">Clear</button>}
    </div>
  );
}

function WatchTab() {
  const [data, setData]       = useState(null);
  const [err, setErr]         = useState('');
  const [input, setInput]     = useState('');
  const [open, setOpen]       = useState(null);
  const [range, setRange]     = useState('1D');
  // 'grid' = two columns of compact tiles (all screen sizes); 'list' = one
  // full-width row per name. Remembered per device.
  const [layout, setLayout]   = useState(() => { try { return localStorage.getItem('watchLayout') || 'grid'; } catch { return 'grid'; } });
  const grid = layout === 'grid';
  function toggleLayout() {
    const next = grid ? 'list' : 'grid';
    setLayout(next);
    try { localStorage.setItem('watchLayout', next); } catch { /* private mode */ }
  }

  const load = useCallback(async () => {
    try {
      const d = await fetch(`${API}/watch`).then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); });
      setData(d); setErr('');
    } catch (e) { setErr(e.message); }
  }, []);

  useEffect(() => {
    load();
    const id = setInterval(() => { if (document.visibilityState === 'visible') load(); }, WATCH_REFRESH_MS);
    const onVis = () => { if (document.visibilityState === 'visible') load(); };
    document.addEventListener('visibilitychange', onVis);
    return () => { clearInterval(id); document.removeEventListener('visibilitychange', onVis); };
  }, [load]);

  async function saveSymbols(next) {
    setData(d => d ? { ...d, symbols: next } : d);
    const current = await fetch(`${API}/config`).then(r => r.json());
    await fetch(`${API}/config`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...current, quickWatch: next }),
    });
    load();
  }

  // Entry level (buy-below price) per symbol; empty/0 clears it.
  async function saveTarget(sym, value) {
    const v = parseFloat(value);
    const current = await fetch(`${API}/config`).then(r => r.json());
    const targets = { ...(current.watchTargets || {}) };
    if (v > 0) targets[sym] = v; else delete targets[sym];
    await fetch(`${API}/config`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...current, watchTargets: targets }),
    });
    load();
  }

  function add() {
    const syms = input.toUpperCase().split(/[\s,]+/).map(s => s.trim()).filter(s => /^[A-Z.]{1,6}$/.test(s));
    if (!syms.length || !data) return;
    const next = [...data.symbols, ...syms.filter(s => !data.symbols.includes(s))];
    setInput('');
    saveSymbols(next).catch(() => {});
  }

  function remove(sym) {
    if (!data) return;
    setOpen(null);
    saveSymbols(data.symbols.filter(s => s !== sym)).catch(() => {});
  }

  function move(sym, dir) {
    const list = [...data.symbols], i = list.indexOf(sym), j = i + dir;
    if (j < 0 || j >= list.length) return;
    [list[i], list[j]] = [list[j], list[i]];
    saveSymbols(list).catch(() => {});
  }

  // TradingView's full chart widget in candlestick mode (style=1). Each range
  // button picks a bar size that fits it: 5-minute candles for today, hourly
  // for a month, daily for three months, weekly for a year.
  const CANDLE_INTERVAL = { '1D': '5', '1M': '60', '3M': 'D', '12M': 'W' };
  const chartSrc = sym => 'https://s.tradingview.com/widgetembed/?' + new URLSearchParams({
    symbol: sym, interval: CANDLE_INTERVAL[range] || 'D', style: '1', theme: 'dark', locale: 'en',
    timezone: 'America/New_York', hidesidetoolbar: '1', hidetoptoolbar: '1', symboledit: '0',
    saveimage: '0', withdateranges: '0', hide_legend: '0', studies: '[]', toolbarbg: '111827',
  }).toString();

  const asOf = data?.asOf ? new Date(data.asOf * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' }) : '';

  return (
    <div className={`flex-1 w-full ${grid ? 'max-w-4xl' : 'max-w-xl'} mx-auto px-3 py-3`}>
      <div className="flex gap-2 mb-3">
        <input value={input} onChange={e => setInput(e.target.value.toUpperCase())}
          onKeyDown={e => { if (e.key === 'Enter') add(); }}
          placeholder="Add ticker(s)" autoCapitalize="characters" autoCorrect="off"
          className="flex-1 min-w-0 bg-gray-800 border border-gray-700 rounded-lg px-3 py-2.5 font-mono text-base text-white placeholder-gray-600 focus:outline-none focus:ring-1 focus:ring-indigo-500" />
        <button onClick={add} className="px-4 bg-indigo-600 active:bg-indigo-500 text-white font-semibold rounded-lg">Add</button>
      </div>

      <div className="flex justify-between text-xs text-gray-500 mb-2 px-1">
        <span>{data?.source === 'yfinance'
          ? <span className="text-orange-400">Schwab unavailable — delayed quotes (re-auth?)</span>
          : 'Schwab live'}</span>
        <span className="flex items-center gap-3">
          {err ? <span className="text-red-400">{err}</span> : asOf && `as of ${asOf}`}
          <button onClick={toggleLayout} className="px-2 py-0.5 rounded bg-gray-800 text-gray-300" title="Switch between two columns and a single list">
            {grid ? '☰ List' : '▦ 2 columns'}</button>
        </span>
      </div>

      {!data ? <p className="text-gray-500 text-sm px-1">Loading…</p>
        : data.symbols.length === 0 ? <p className="text-gray-500 text-sm px-1">Add a ticker to start.</p>
        : (
        <div className="flex flex-col gap-4">
        {groupWatch(data, grid).map(g => (
        <div key={g.title}>
        <div className="text-xs font-semibold uppercase tracking-wide text-gray-500 px-1 mb-1.5">{g.title} <span className="text-gray-700">{g.syms.length}</span></div>
        <div className={grid
          ? 'grid grid-cols-2 gap-px bg-gray-800 rounded-xl border border-gray-800 overflow-hidden'
          : 'flex flex-col divide-y divide-gray-800 bg-gray-900 rounded-xl border border-gray-800'}>
          {g.syms.map(sym => {
            const q = data.quotes[sym], held = data.held[sym] || [], er = daysUntil(data.earnings[sym]);
            const up = (q?.changePct ?? 0) >= 0, isOpen = open === sym;
            const tgt = data.targets?.[sym], atEntry = tgt != null && q && q.last <= tgt;
            const vsTgt = tgt != null && q ? (q.last / tgt - 1) * 100 : null;
            return (
              <div key={sym} className={grid ? `bg-gray-900 min-w-0 ${isOpen ? 'col-span-2' : ''}` : ''}>
                <button onClick={() => setOpen(isOpen ? null : sym)} className={`w-full text-left active:bg-gray-800 ${grid ? 'px-3 py-2.5' : 'px-4 py-3'}`}>
                  <div className={`flex justify-between ${grid ? 'items-start gap-2' : 'items-center gap-3'}`}>
                    <div className="min-w-0">
                      <div className={`flex items-center ${grid ? 'gap-1 flex-wrap' : 'gap-2'}`}>
                        <span className={`${grid ? 'text-base' : 'text-lg'} font-bold text-white`}>{sym}</span>
                        {atEntry && <span className="text-[11px] font-semibold text-green-300 bg-green-950 rounded px-1.5">{grid ? 'ENTRY' : 'AT ENTRY'}</span>}
                        {er != null && er >= 0 && er <= 14 && (
                          <span className="text-[11px] font-semibold text-yellow-300 bg-yellow-950 rounded px-1.5" title={`Earnings ${data.earnings[sym]}`}>ER {er === 0 ? 'today' : `${er}d`}</span>)}
                      </div>
                      {held.length > 0 && <div className="text-[11px] text-indigo-300 truncate">{held.join(' · ')}</div>}
                      {g.showSector && data.sectors?.[sym]?.sector && <div className="text-[11px] text-gray-500 truncate">{data.sectors[sym].sector}</div>}
                    </div>
                    <div className="text-right shrink-0">
                      <div className={`${grid ? 'text-base' : 'text-lg'} font-mono font-semibold text-gray-100`}>{q ? q.last.toFixed(2) : '—'}</div>
                      <div className={`${grid ? 'text-xs leading-4' : 'text-sm'} font-mono font-semibold ${q ? (up ? 'text-green-400' : 'text-red-400') : 'text-gray-600'}`}>
                        {q && q.changePct != null
                          ? (grid && !isOpen
                              ? <>{up ? '+' : ''}{q.change?.toFixed(2)}<br />{up ? '+' : ''}{q.changePct.toFixed(2)}%</>
                              : `${up ? '+' : ''}${q.change?.toFixed(2)} (${up ? '+' : ''}${q.changePct.toFixed(2)}%)`)
                          : ''}
                      </div>
                    </div>
                  </div>
                  {q && q.low != null && q.high != null && (!grid || isOpen) && (
                    <div className="mt-1 text-[11px] font-mono text-gray-500">day {q.low.toFixed(2)} – {q.high.toFixed(2)}
                      {data.sectors?.[sym]?.industry && <span className="font-sans text-gray-600"> · {data.sectors[sym].industry}</span>}</div>)}
                  {vsTgt != null && (
                    <div className={`mt-0.5 text-[11px] font-mono ${atEntry ? 'text-green-400' : Math.abs(vsTgt) <= 3 ? 'text-yellow-300' : 'text-gray-500'}`}>
                      {grid && !isOpen
                        ? `entry ${atEntry ? '−' : '+'}${Math.abs(vsTgt).toFixed(1)}%`
                        : <>entry {tgt.toFixed(2)} · {atEntry ? `${Math.abs(vsTgt).toFixed(1)}% below` : `${vsTgt.toFixed(1)}% above`}</>}</div>)}
                  <RangeBar q={q} compact={grid && !isOpen} />
                </button>
                {isOpen && (
                  <div className="px-3 pb-3">
                    <div className="flex gap-1 mb-2">
                      {['1D', '1M', '3M', '12M'].map(r => (
                        <button key={r} onClick={() => setRange(r)}
                          className={`px-2.5 py-1 rounded text-xs ${range === r ? 'bg-indigo-600 text-white' : 'bg-gray-800 text-gray-400'}`}>{r}</button>))}
                      <div className="ml-auto flex gap-1">
                        <button onClick={() => move(sym, -1)} className="px-2.5 py-1 rounded text-xs bg-gray-800 text-gray-300">↑</button>
                        <button onClick={() => move(sym, 1)} className="px-2.5 py-1 rounded text-xs bg-gray-800 text-gray-300">↓</button>
                        <button onClick={() => remove(sym)} className="px-2.5 py-1 rounded text-xs bg-gray-800 text-red-400">Remove</button>
                      </div>
                    </div>
                    <iframe key={sym + range} title={`${sym} chart`} src={chartSrc(sym)}
                      className="w-full h-[300px] rounded-lg border border-gray-800" />
                    <div className="flex justify-between items-center mt-1">
                      <span className="text-[11px] text-gray-500">{data.earnings[sym] ? `Next earnings ${data.earnings[sym]}` : ''}</span>
                      <a href={`https://www.tradingview.com/chart/?symbol=${encodeURIComponent(sym)}`} target="_blank" rel="noopener noreferrer"
                        className="text-[11px] text-indigo-300 underline">Open in TradingView ↗</a>
                    </div>
                    <EntryEditor key={sym + (tgt ?? '')} target={tgt} onSave={v => saveTarget(sym, v).catch(() => {})} />
                    <FundCard sym={sym} price={q?.last} />
                    <NewsList sym={sym} />
                  </div>)}
              </div>);
          })}
        </div>
        </div>))}
        </div>)}
    </div>
  );
}

// ─── CONGRESS TAB ────────────────────────────────────────────────────────────
// All from Bargo (one feed); "My names" is the same feed filtered to what you watch or hold.
const amt = v => v == null ? '?' : v >= 1e6 ? `$${+(v / 1e6).toFixed(1)}M` : `$${Math.round(v / 1000)}K`;
const PARTY = { D: 'text-blue-400', R: 'text-red-400' };

function CongressRow({ t, onSymbol }) {
  const tone = t.side === 'BUY' ? 'text-green-400' : t.side === 'SELL' ? 'text-red-400' : 'text-gray-400';
  const edge = t.side === 'BUY' ? 'border-l-green-500' : t.side === 'SELL' ? 'border-l-red-500' : 'border-l-gray-600';
  return (
    <div className={`bg-gray-900 border border-gray-800 border-l-2 rounded-lg px-3 py-2 ${edge}`}>
      <div className="flex items-baseline gap-2">
        <button onClick={() => onSymbol(t.symbol)} className="font-semibold text-white">{t.symbol}</button>
        <span className={`text-xs font-semibold ${tone}`}>{t.side}</span>
        {t.held && <span className="text-[10px] px-1.5 rounded bg-indigo-900 text-indigo-300">you hold</span>}
        <span className={`ml-auto font-mono text-sm ${t.large ? 'text-yellow-300' : 'text-gray-300'}`}>{amt(t.min)}–{amt(t.max)}</span>
      </div>
      <div className="text-sm text-gray-300">
        {t.member}{' '}
        <span className="text-xs text-gray-500">
          {t.party && <span className={PARTY[t.party]}>{t.party}</span>}{t.party && t.state ? '-' : ''}{t.state} · {t.chamber}{t.owner && String(t.owner).toLowerCase() !== 'self' ? ` · ${t.owner}` : ''}
        </span>
      </div>
      <div className="text-[11px] text-gray-500">
        Traded {t.traded} · filed {t.filed} · <span className={t.late ? 'text-orange-400' : ''}>{t.lagDays} days later{t.late ? ', past the 45-day limit' : ''}</span>
      </div>
      {/\boption|\bcall|\bput/i.test(t.asset || '') && <div className="text-[11px] text-gray-400">{t.asset}</div>}
    </div>
  );
}

function CongressActivity({ items, days, onPick }) {
  const [all, setAll] = useState(false);
  if (!items.length) return null;
  const count = m => [m.buys && `${m.buys} buy${m.buys > 1 ? 's' : ''}`, m.sells && `${m.sells} sell${m.sells > 1 ? 's' : ''}`].filter(Boolean).join(', ');
  return (
    <div className="bg-gray-900 border border-gray-800 rounded-xl p-3">
      <div className="text-[11px] uppercase tracking-wide text-gray-500 mb-2">Traded more than once in {days} days</div>
      <div className="flex flex-col gap-2">
        {(all ? items : items.slice(0, 4)).map(a => (
          <button key={a.symbol} onClick={() => onPick(a.symbol)} className="text-left">
            <span className="flex items-baseline gap-2 text-sm">
              <span className="font-semibold text-white">{a.symbol}</span>
              {a.held && <span className="text-[10px] px-1.5 rounded bg-indigo-900 text-indigo-300">you hold</span>}
              <span className={a.members.length > 1 ? 'text-gray-200' : 'text-gray-500'}>{a.members.length} member{a.members.length > 1 ? 's' : ''}</span>
              <span className="ml-auto font-mono text-xs">
                <span className="text-green-400">{a.buys} buy{a.buys === 1 ? '' : 's'}</span>{' / '}<span className="text-red-400">{a.sells} sell{a.sells === 1 ? '' : 's'}</span>
              </span>
            </span>
            <span className="block text-[11px] text-gray-500">
              {a.members.slice(0, 4).map(m => `${m.name} (${count(m)})`).join(' · ')}{a.members.length > 4 ? ` · +${a.members.length - 4} more` : ''}
            </span>
          </button>))}
      </div>
      {items.length > 4 && <button onClick={() => setAll(x => !x)} className="text-xs text-indigo-300 mt-2">{all ? 'Show fewer' : `Show all ${items.length}`}</button>}
    </div>
  );
}

function CongressTab() {
  const [scope, setScope] = useState('mine');   // mine | market
  const [data,  setData]  = useState({});
  const [err,   setErr]   = useState('');
  const [side,  setSide]  = useState('ALL');
  const [big,   setBig]   = useState(false);
  const [held,  setHeld]  = useState(null);     // null | 'only' | 'hide'
  const [sym,   setSym]   = useState(null);
  const [shown, setShown] = useState(60);
  const market = scope === 'market';
  const d = data[scope];

  const load = useCallback(() => fetch(`${API}/congress${scope === 'market' ? '/market' : ''}`)
    .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
    .then(x => { setData(o => ({ ...o, [scope]: x })); setErr(''); }).catch(e => setErr(e.message)), [scope]);
  useEffect(() => { load(); }, [load]);
  // while the backend is filling its cache, pick up new rows as they land
  useEffect(() => {
    if (!d?.refreshing) return undefined;
    const t = setTimeout(load, 8000);
    return () => clearTimeout(t);
  }, [d, load]);
  useEffect(() => { setShown(60); }, [scope, side, big, held, sym]);

  function pickScope(s) {
    setScope(s); setSym(null); setSide('ALL');
    setBig(s === 'market'); setHeld(s === 'market' ? 'hide' : null);   // market opens on big trades you don't hold
  }
  // picking a name shows all of its trades, whatever the filters were
  function pickSymbol(s) { setSym(s); setSide('ALL'); setBig(false); setHeld(null); }

  const rows = (d?.trades || []).filter(t => (side === 'ALL' || t.side === side) && (!big || t.large)
    && (!held || (held === 'only' ? t.held : !t.held)) && (!sym || t.symbol === sym));
  const chip = (on, label, fn) => (
    <button key={label} onClick={fn} aria-pressed={on}
      className={`px-2.5 py-1 rounded text-xs ${on ? 'bg-indigo-600 text-white' : 'bg-gray-800 text-gray-400'}`}>{label}</button>);
  const setup = d && !d.configured;
  return (
    <div className="flex-1 w-full max-w-4xl mx-auto px-3 py-3 flex flex-col gap-3">
      <div className="flex gap-1.5">
        {[['mine', 'My names'], ['market', 'Whole market']].map(([k, l]) => (
          <button key={k} onClick={() => pickScope(k)} aria-pressed={scope === k}
            className={`flex-1 py-2 rounded-lg text-sm font-medium ${scope === k ? 'bg-indigo-600 text-white' : 'bg-gray-800 text-gray-400'}`}>{l}</button>))}
      </div>
      <div className="text-xs text-gray-500">
        {market
          ? <>Trades made in the last {d?.days ?? 90} days by any member of Congress. </>
          : <>Trades by members of Congress and their families in names you watch or hold, made in the last {d?.days ?? 90} days. </>}
        Data: <a href="https://www.bargo.ai" target="_blank" rel="noopener noreferrer" className="text-indigo-300 underline">Bargo</a>.
        Filings can come 45 days or more after the trade, so treat this as context, not an entry signal.
      </div>
      {setup && (
        <div className="text-sm text-gray-300 bg-gray-900 border border-gray-800 rounded-xl p-3">
          This tab needs a free Bargo key. Get one at <a href="https://www.bargo.ai/free-apis/dash" target="_blank" rel="noopener noreferrer" className="text-indigo-300 underline">bargo.ai/free-apis/dash</a>,
          then add it in Railway on the wheelscan service as <span className="font-mono text-xs">BARGO_API_KEY</span>.
        </div>)}
      {(err || d?.error) && <div className="text-sm text-yellow-500">Couldn't refresh: {err || d.error}</div>}
      {!d && !err && <div className="text-sm text-gray-500">Loading…</div>}
      {d && !setup && !sym && <CongressActivity key={scope} items={d.activity} days={d.activityDays} onPick={pickSymbol} />}
      {d && !setup && (
        <div className="flex flex-wrap gap-1.5">
          {chip(side === 'ALL', 'All', () => setSide('ALL'))}
          {chip(side === 'BUY', 'Buys', () => setSide('BUY'))}
          {chip(side === 'SELL', 'Sells', () => setSide('SELL'))}
          <span className="w-2" />
          {chip(big, '$50K+', () => setBig(x => !x))}
          {market
            ? chip(held === 'hide', "Don't hold", () => setHeld(h => (h ? null : 'hide')))
            : chip(held === 'only', 'I hold', () => setHeld(h => (h ? null : 'only')))}
          {sym && chip(true, `${sym} ✕`, () => pickScope(scope))}
        </div>)}
      {d && !setup && rows.length === 0 && (
        <div className="text-sm text-gray-500">
          {d.loaded === 0 ? 'Fetching the first filings now. This fills in over a few days.' : 'No filings match.'}</div>)}
      <div className="flex flex-col gap-2">
        {rows.slice(0, shown).map((t, i) => <CongressRow key={i} t={t} onSymbol={pickSymbol} />)}
      </div>
      {rows.length > shown && <button onClick={() => setShown(n => n + 60)} className="py-2 rounded-lg bg-gray-800 text-sm text-gray-300">Show more ({rows.length - shown} left)</button>}
      {d && !setup && (
        <div className="text-[11px] text-gray-600">
          {d.loaded.toLocaleString()} trades loaded{d.complete ? `, last full pass ${d.asOf}` : '. First full pass still running, so counts will rise'}.
          {market
            ? ' Without a filter, the list shows $50K+ trades plus everything in the names above.'
            : ` ${d.symbolsWithTrades} of your ${d.symbolsTotal} names have trades in the window.`}
          {d.refreshing && ' Updating…'}
        </div>)}
    </div>
  );
}

// ─── MEMO TAB ────────────────────────────────────────────────────────────────
function MemoTab() {
  const [theme, setTheme] = useState('');
  const [memos, setMemos] = useState(null);
  const [idx,   setIdx]   = useState(0);
  const [busy,  setBusy]  = useState(false);
  const [secs,  setSecs]  = useState(0);
  const [err,   setErr]   = useState('');
  const load = useCallback(() => fetch(`${API}/memo/history`)
    .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
    .then(h => { setMemos(h); setIdx(0); }), []);
  useEffect(() => { load().catch(e => setErr(e.message)); }, [load]);

  async function run() {
    setBusy(true); setErr(''); setSecs(0);
    let finished = false;
    try {
      await streamCouncil('/memo', { theme }, (event, d) => {
        if (event === 'status') setSecs(d.seconds);
        if (event === 'error') { finished = true; setErr(d.message); }
        if (event === 'memo') { finished = true; setMemos(m => [d, ...(m || [])]); setIdx(0); }
      });
    } catch { /* handled below: the run carries on server-side */ }
    if (!finished) setErr('Lost the connection. The memo is still being written, so tap Reload in a minute instead of running it again.');
    setBusy(false);
    window.dispatchEvent(new Event('council-done'));
  }

  const m = memos?.[idx];
  return (
    <div className="flex-1 w-full max-w-4xl mx-auto px-3 py-3 flex flex-col gap-3">
      <form onSubmit={e => { e.preventDefault(); if (!busy) run(); }} className="flex flex-col sm:flex-row gap-2">
        <input value={theme} onChange={e => setTheme(e.target.value)} maxLength={500} aria-label="Macro theme"
          placeholder="Theme, or leave blank for today's biggest"
          className="flex-1 bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-base text-white focus:outline-none focus:ring-1 focus:ring-indigo-500" />
        <button disabled={busy} className="px-4 py-2 rounded-lg bg-indigo-600 text-white font-semibold disabled:opacity-50">
          {busy ? `Searching… ${secs}s` : 'Write memo'}</button>
      </form>
      <div className="text-[11px] text-gray-500">Searches current news, then writes 5–6 ideas. Each run costs money and counts toward your AI cap; saved memos are free to reopen.</div>
      {err && <div className="text-sm text-red-400">{err}{' '}
        <button onClick={() => load().then(() => setErr('')).catch(e => setErr(e.message))} className="underline text-gray-300">Reload</button></div>}
      {memos?.length > 1 && (
        <select value={idx} onChange={e => setIdx(Number(e.target.value))} aria-label="Saved memos"
          className="bg-gray-800 border border-gray-700 rounded px-2 py-1.5 text-sm text-gray-200">
          {memos.map((x, i) => <option key={x.at} value={i}>{x.at.slice(0, 10)} · {x.theme}</option>)}
        </select>)}
      {memos && !m && !busy && <div className="text-sm text-gray-500">No memos yet.</div>}
      {m && (
        <>
          <div className="bg-gray-900 border border-gray-800 rounded-xl p-4">
            <div className="text-lg font-semibold text-white">{m.theme}</div>
            <p className="text-sm text-gray-300 mt-1">{m.theme_summary}</p>
            {m.what_would_break_it && <p className="text-sm text-gray-400 mt-2"><span className="text-orange-400">Breaks if:</span> {m.what_would_break_it}</p>}
            <div className="text-[11px] text-gray-600 mt-2">{m.at.slice(0, 16).replace('T', ' ')} · {m.searches} searches · ${m.costUSD.toFixed(2)}</div>
          </div>
          {m.searches === 0 && <div className="text-sm text-yellow-500">This memo ran no searches, so it may rest on old information.</div>}
          {m.trades.map((t, i) => (
            <div key={i} className={`bg-gray-900 border border-gray-800 border-l-2 rounded-xl p-3 ${t.direction === 'long' ? 'border-l-green-500' : 'border-l-red-500'}`}>
              <div className="flex items-baseline gap-2">
                <span className="font-semibold text-white">{t.ticker}</span>
                <span className={`text-xs font-semibold uppercase ${t.direction === 'long' ? 'text-green-400' : 'text-red-400'}`}>{t.direction}</span>
                {t.order && <span className="text-[10px] px-1.5 rounded bg-gray-800 text-gray-300">{t.order} order</span>}
                <span className="ml-auto font-mono text-sm text-gray-300">
                  {t.quote ? `$${t.quote.last.toFixed(2)}` : <span className="text-yellow-500 text-xs">{m.quoteError ? 'quote unavailable' : 'no quote, check ticker'}</span>}
                </span>
              </div>
              <div className="text-xs text-gray-500">{[t.company, t.category, t.timeframe, t.conviction && `conviction ${t.conviction}/5`].filter(Boolean).join(' · ')}</div>
              <p className="text-sm text-gray-200 mt-1.5">{t.thesis}</p>
              <dl className="text-xs text-gray-400 mt-1.5 flex flex-col gap-0.5">
                {[['Catalyst', t.catalyst], ['Risk', t.risk], ['Priced in', t.already_priced]].filter(([, v]) => v).map(([k, v]) => (
                  <div key={k}><dt className="inline text-gray-500">{k}: </dt><dd className="inline">{v}</dd></div>))}
              </dl>
            </div>))}
          <div className="text-[11px] text-gray-600">Prices are Schwab quotes from when the memo was written.</div>
          {m.sources.length > 0 && (
            <div className="text-xs text-gray-500">
              <div className="uppercase tracking-wide text-[11px] mb-1">Sources</div>
              <ul className="flex flex-col gap-1">
                {m.sources.map(s => <li key={s.url}><a href={s.url} target="_blank" rel="noopener noreferrer" className="text-indigo-300 hover:underline break-words">{s.title}</a>{s.age ? ` · ${s.age}` : ''}</li>)}
              </ul>
            </div>)}
        </>)}
    </div>
  );
}

// ─── Passcode gate ───────────────────────────────────────────────────────────
function PasscodeScreen({ onSubmit, wrong }) {
  const [v, setV] = useState('');
  return (
    <div className="min-h-screen bg-gray-950 flex items-center justify-center px-6">
      <form onSubmit={e => { e.preventDefault(); if (v) onSubmit(v); }} className="w-full max-w-xs flex flex-col gap-3">
        <div className="text-xl font-bold text-white text-center">WheelScan</div>
        <input type="password" autoFocus value={v} onChange={e => setV(e.target.value)} placeholder="Passcode"
          autoComplete="current-password"
          className="bg-gray-800 border border-gray-700 rounded-lg px-3 py-3 text-base text-white text-center focus:outline-none focus:ring-1 focus:ring-indigo-500" />
        {wrong && <div className="text-red-400 text-sm text-center">Wrong passcode</div>}
        <button className="py-3 bg-indigo-600 active:bg-indigo-500 text-white font-semibold rounded-lg">Unlock</button>
      </form>
    </div>
  );
}

export default function App() {
  const [state, setState] = useState('checking');   // checking | ok | locked | wrong | offline

  const check = useCallback(async () => {
    try {
      const r = await fetch(`${API}/auth/check`);
      setState(r.ok ? 'ok' : (readPasscode() || memoryPasscode ? 'wrong' : 'locked'));
    } catch { setState('offline'); }
  }, []);

  useEffect(() => {
    check();
    const relock = () => setState(s => (s === 'ok' ? 'locked' : s));
    window.addEventListener('wheelscan-auth', relock);
    return () => window.removeEventListener('wheelscan-auth', relock);
  }, [check]);

  if (state === 'checking') return <div className="min-h-screen bg-gray-950" />;
  if (state === 'locked' || state === 'wrong') {
    return <PasscodeScreen wrong={state === 'wrong'} onSubmit={v => { memoryPasscode = v; writePasscode(v); check(); }} />;
  }
  if (state === 'offline') {
    return <div className="min-h-screen bg-gray-950 text-gray-400 flex flex-col gap-3 items-center justify-center">
      Can't reach the WheelScan backend.<button onClick={check} className="px-4 py-2 bg-gray-800 rounded-lg text-white">Retry</button></div>;
  }
  return <MainApp />;
}

function MainApp() {
  const [tab,          setTab]          = useState(() =>
    (typeof window !== 'undefined' && window.innerWidth < 768) ? 'watch' : 'screener');
  const hasFilters = tab === 'screener' || tab === 'positions';
  const [collateralCap,setCollateralCap]= useState(12000);
  const [collateralFloor,setCollateralFloor] = useState(0);
  const [minPremium,   setMinPremium]   = useState(0);
  const [hideEarnings, setHideEarnings] = useState(false);
  const [minQuality,   setMinQuality]   = useState('Any');
  const [minROC,       setMinROC]       = useState(1.5);
  const [dteLow,       setDteLow]       = useState(21);
  const [dteHigh,      setDteHigh]      = useState(35);
  const [targetDTE,    setTargetDTE]    = useState(30);

  useEffect(() => {
    fetch(`${API}/config`).then(r => r.json()).then(cfg => {
      setCollateralCap(cfg.collateralCap ?? 12000);
      setCollateralFloor(cfg.collateralFloor ?? 0);
      setMinPremium(cfg.minPremium ?? 0);
      setHideEarnings(cfg.hideEarningsInWindow ?? false);
      setMinQuality(cfg.minQuality ?? 'Any');
      setMinROC(cfg.minROC ?? 1.5);
      setDteLow(cfg.dteLow ?? 21);
      setDteHigh(cfg.dteHigh ?? 35);
      setTargetDTE(cfg.targetDTE ?? 30);
    }).catch(() => {});
  }, []);

  async function saveConfig(patch) {
    const current = await fetch(`${API}/config`).then(r => r.json());
    await fetch(`${API}/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...current, ...patch }),
    });
  }

  return (
    <div className="min-h-screen bg-gray-950 text-gray-100 flex flex-col">

      {/* ── TOP BAR ── */}
      <div className="sticky top-0 z-20 bg-gray-900 border-b border-gray-800 px-3 sm:px-6 py-3">
        <div className={`flex flex-wrap items-end ${!hasFilters ? 'gap-3' : 'gap-6'}`}>
          <div className="flex items-baseline gap-2 mr-1">
            <span className="text-lg font-bold text-white tracking-tight">WheelScan</span>
            <span className="text-xs text-gray-500">CSP Screener</span>
          </div>

          <div className={!hasFilters ? 'hidden' : 'contents'}>
          {/* collateral floor — filter only, not scored */}
          <div className="flex flex-col gap-1 min-w-[160px]">
            <label className="text-xs text-gray-400">
              Collateral Floor <span className="ml-1 font-mono text-indigo-300">${collateralFloor.toLocaleString()}</span>
            </label>
            <input type="range" min={0} max={10000} step={250} value={collateralFloor}
              onChange={e => { const v = Math.min(Number(e.target.value), collateralCap); setCollateralFloor(v); saveConfig({ collateralFloor: v }).catch(() => {}); }}
              className="w-full accent-indigo-500 h-1.5" />
            <div className="flex justify-between text-[10px] text-gray-600"><span>$0</span><span>$10k</span></div>
          </div>

          {/* collateral cap — flags rows over it, never hides them */}
          <div className="flex flex-col gap-1 min-w-[180px]">
            <label className="text-xs text-gray-400" title="Puts needing more collateral than this are dimmed with ⚠️, not hidden">
              Collateral Cap (flag) <span className="ml-1 font-mono text-indigo-300">${collateralCap.toLocaleString()}</span>
            </label>
            <input type="range" min={2000} max={60000} step={500} value={collateralCap}
              onChange={e => { const v = Math.max(Number(e.target.value), collateralFloor); setCollateralCap(v); saveConfig({ collateralCap: v }).catch(() => {}); }}
              className="w-full accent-indigo-500 h-1.5" />
            <div className="flex justify-between text-[10px] text-gray-600"><span>$2k</span><span>$60k</span></div>
          </div>

          {/* min premium per contract */}
          <div className="flex flex-col gap-1">
            <label className="text-xs text-gray-400">Min Premium $</label>
            <input type="number" min={0} max={2000} step={5} value={minPremium}
              onChange={e => { const v = parseFloat(e.target.value) || 0; setMinPremium(v); saveConfig({ minPremium: v }).catch(() => {}); }}
              className="w-20 bg-gray-800 border border-gray-700 rounded px-2 py-1 text-sm font-mono text-indigo-300 focus:outline-none focus:ring-1 focus:ring-indigo-500 text-right" />
          </div>

          {/* hide earnings-in-window */}
          <label className="flex items-center gap-1.5 text-xs text-gray-400 pb-1.5 cursor-pointer">
            <input type="checkbox" checked={hideEarnings}
              onChange={e => { const v = e.target.checked; setHideEarnings(v); saveConfig({ hideEarningsInWindow: v }).catch(() => {}); }}
              className="accent-indigo-500" />
            Hide earnings in window
          </label>

          {/* min fundamental quality — filter only, not scored */}
          <div className="flex flex-col gap-1">
            <label className="text-xs text-gray-400">Min Quality</label>
            <select value={minQuality}
              onChange={e => { const v = e.target.value; setMinQuality(v); saveConfig({ minQuality: v }).catch(() => {}); }}
              className="bg-gray-800 border border-gray-700 rounded px-2 py-1 text-sm font-mono text-indigo-300 focus:outline-none focus:ring-1 focus:ring-indigo-500">
              {['Any', 'C', 'B', 'A'].map(g => <option key={g} value={g}>{g === 'Any' ? 'Any' : `${g}+`}</option>)}
            </select>
          </div>

          {/* min ROC */}
          <div className="flex flex-col gap-1">
            <label className="text-xs text-gray-400">Min ROC %</label>
            <input type="number" min={0} max={20} step={0.1} value={minROC}
              onChange={e => { const v = parseFloat(e.target.value) || 0; setMinROC(v); saveConfig({ minROC: v }).catch(() => {}); }}
              className="w-20 bg-gray-800 border border-gray-700 rounded px-2 py-1 text-sm font-mono text-indigo-300 focus:outline-none focus:ring-1 focus:ring-indigo-500 text-right" />
          </div>

          {/* DTE range */}
          <div className="flex flex-col gap-1">
            <label className="text-xs text-gray-400">DTE Range</label>
            <div className="flex items-center gap-1">
              <input type="number" min={1} max={90} step={1} value={dteLow}
                onChange={e => { const v = parseInt(e.target.value) || 1; setDteLow(v); saveConfig({ dteLow: v }).catch(() => {}); }}
                className="w-16 bg-gray-800 border border-gray-700 rounded px-2 py-1 text-sm font-mono text-indigo-300 focus:outline-none focus:ring-1 focus:ring-indigo-500 text-right" />
              <span className="text-gray-600 text-xs">–</span>
              <input type="number" min={1} max={90} step={1} value={dteHigh}
                onChange={e => { const v = parseInt(e.target.value) || 1; setDteHigh(v); saveConfig({ dteHigh: v }).catch(() => {}); }}
                className="w-16 bg-gray-800 border border-gray-700 rounded px-2 py-1 text-sm font-mono text-indigo-300 focus:outline-none focus:ring-1 focus:ring-indigo-500 text-right" />
            </div>
          </div>

          {/* target DTE */}
          <div className="flex flex-col gap-1">
            <label className="text-xs text-gray-400">Target DTE</label>
            <input type="number" min={1} max={90} step={1} value={targetDTE}
              onChange={e => { const v = parseInt(e.target.value) || 1; setTargetDTE(v); saveConfig({ targetDTE: v }).catch(() => {}); }}
              className="w-16 bg-gray-800 border border-gray-700 rounded px-2 py-1 text-sm font-mono text-indigo-300 focus:outline-none focus:ring-1 focus:ring-indigo-500 text-right" />
          </div>

          </div>

          {/* AI spend + tab switcher */}
          <div className="ml-auto max-w-full flex flex-wrap items-center justify-end gap-3">
          {(hasFilters || tab === 'memo') && <CouncilSpend />}
          <div className="max-w-full overflow-x-auto flex items-center gap-0.5 bg-gray-800 rounded-lg p-0.5">
            {['watch', 'screener', 'positions', 'pnl', 'congress', 'memo'].map(t => (
              <button key={t} onClick={() => setTab(t)}
                className={`px-2 sm:px-4 py-1.5 rounded-md text-[13px] sm:text-sm font-medium transition-colors capitalize
                  ${tab === t ? 'bg-indigo-600 text-white' : 'text-gray-400 hover:text-gray-200'}`}>
                {t === 'pnl' ? 'P/L' : t.charAt(0).toUpperCase() + t.slice(1)}
              </button>
            ))}
          </div>
          </div>
        </div>
      </div>

      {/* ── TAB CONTENT ── */}
      {tab === 'screener'   && <ScreenerTab minROC={minROC} collateralFloor={collateralFloor}
                                 collateralCap={collateralCap} minPremium={minPremium}
                                 hideEarnings={hideEarnings} minQuality={minQuality} />}
      {tab === 'positions'  && <PositionsTab />}
      {tab === 'watch'      && <WatchTab />}
      {tab === 'pnl'        && <PnlTab />}
      {tab === 'congress'   && <CongressTab />}
      {tab === 'memo'       && <MemoTab />}
    </div>
  );
}
