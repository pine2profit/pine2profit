'use client';

import { useEffect, useRef, useState } from 'react';
import ioc from '@/lib';
import { usd } from '@/lib/base';
import { fmtDay } from '@/lib/services/helpers/MarkdownHelperService';
import { createLocalBarsProvider } from '@/lib/localBarsProvider';
import type { Bar, ChartRef, Theme, Trade } from '@/lib/types';
import { currentTheme } from './ThemeToggle';
import type { ThemeId, UiTheme, VelaTheme } from '@luxalgo/vela';

/** What `new Vela(host, { theme })` accepts: a built-in id or a full theme object. */
type VelaThemeOption = ThemeId | VelaTheme | UiTheme;

interface Props {
  /** the script id: the chart's symbol, served by the local provider */
  id: string;
  timeframe: string;
  /** the author's script; empty when there is no code for this script */
  source: string;
  /** the agent's trade rule as a Pine strategy; empty when the indicator is not tradeable */
  rule: string;
  bars: Bar[];
  trades: Trade[];
  refs: ChartRef[];
  /** ms; NaN when unknown */
  cycleStart: number;
  tvUrl?: string;
  usable: boolean;
}

/**
 * History is paged by Vela itself: the chart starts with the newest INITIAL bars and asks the local
 * provider for more only when it is needed — the view reaching the oldest loaded bar, a click on a
 * reference older than what is loaded, or the "all" button. Each deepening is `setMarket({ bars })`:
 * Vela refetches the depth in chunks and the scripts run again over it, in Web Workers, so a year of
 * 5-minute candles never blocks the page and is only computed when someone actually asks to see it.
 */
const INITIAL = 10_000;
const PAGE = 10_000;
/** bars loaded before a reference so the indicator has warm-up history and the jump has context */
const CONTEXT = 2_000;
/** the view is "at the edge" when its left end is this close (in bars) to the oldest loaded bar */
const EDGE = 150;

const TF_MS: Record<string, number> = { '1m': 60e3, '5m': 300e3, '15m': 900e3, '30m': 1800e3, '1h': 3600e3, '4h': 14400e3, '1D': 86400e3, D: 86400e3 };

/** Site palette for the chart canvas — the same values as the tokens in globals.css. */
const PALETTE = {
  light: { bg: '#ffffff', grid: '#f0f0f3', text: '#8e8e9b', up: '#13a35e', down: '#e5484d', accent: '#ff6a1a', warn: '#c99200' },
  dark: { bg: '#18181d', grid: '#24242b', text: '#6c6c79', up: '#3fd68a', down: '#ff6b6b', accent: '#ff7a2e', warn: '#f2c14e' },
};

/**
 * Vela theme in the site's palette. `createTheme` derives a full theme (canvas, axes, chrome tokens) from a few
 * colors; check the field names against the installed Vela's docs/user/options.md ("createTheme") — if the
 * call fails we fall back to the built-in 'light' / 'dark' themes so the chart always renders.
 */
async function velaTheme(t: Theme): Promise<VelaThemeOption> {
  const p = PALETTE[t];
  try {
    const mod = (await import('@luxalgo/vela')) as unknown as { createTheme?: (o: Record<string, unknown>) => VelaThemeOption };
    if (typeof mod.createTheme === 'function') {
      return mod.createTheme({ base: t, background: p.bg, grid: p.grid, text: p.text, upColor: p.up, downColor: p.down, accent: p.accent, font: 'JetBrains Mono, ui-monospace, monospace' });
    }
  } catch { /* fall back below */ }
  return t;
}

/** index of the first bar at or after `time` (binary search; bars are sorted) */
function indexAt(bars: Bar[], time: number) {
  let lo = 0, hi = bars.length - 1;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (bars[mid].time < time) lo = mid + 1; else hi = mid; }
  return lo;
}

const fmtN = (n: number) => n.toLocaleString('en-US');

/**
 * Vela chart with the author's script and the agent's trade rule (strategy → fill markers; a separate pane
 * appears automatically for overlay=false indicators). Every chart reference in the agent's text is pinned
 * as a timeline mark; a reference sent through chartService.goto frames the chart on it, loading older
 * history first when it has to.
 */
export default function ChartPanel({ id, timeframe, source, rule, bars, trades, refs, cycleStart, tvUrl, usable }: Props) {
  const host = useRef<HTMLDivElement>(null);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const chartRef = useRef<any>(null);
  const focusIds = useRef<string[]>([]);
  const [status, setStatus] = useState('loading chart…');
  const [error, setError] = useState<string | null>(null);
  const [focus, setFocus] = useState<ChartRef | null>(null);
  const [loaded, setLoaded] = useState(0);
  const [busy, setBusy] = useState(false);
  const deepenRef = useRef<(depth: number) => Promise<void>>(async () => {});

  const total = bars.length;

  useEffect(() => {
    let cancelled = false;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let chart: any = null;
    // one worker per script: the author's script and the trade rule run on two threads at once
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let engines: any[] = [];
    const tf = TF_MS[timeframe] ?? 3600e3;
    let pal = PALETTE[currentTheme()];
    let depth = Math.min(INITIAL, total);         // bars requested from the provider
    let loading: Promise<void> | null = null;     // one deepening at a time
    const marked = new Set<number>();             // refs already pinned as marks
    let cycleLineAdded = false;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let handles: any[] = [];                      // the mounted scripts

    /** runs the author's script and the trade rule over the loaded history, in parallel, and waits for both */
    const runScripts = async (over: number) => {
      for (const h of handles) { try { h.remove(); } catch { /* ignore */ } }
      handles = [];
      if (cancelled) return;
      const what = [source.trim() && "the author's script", rule.trim() && 'the trade rule'].filter(Boolean).join(' and ');
      if (!what) return;
      setStatus(`running ${what} over ${fmtN(over)} bars…`);
      const [a, b] = await Promise.all([
        source.trim() ? chart.runIndicator(source, { language: 'pine' }) : null,
        rule.trim() ? chart.runIndicator(rule, { language: 'pine-rule' }) : null,
      ]);
      if (cancelled) return;
      if (a && !a.ok) setError(`author's script: ${a.error?.message ?? a.error}`);
      else if (a?.handle) handles.push(a.handle);
      if (b && !b.ok) setError((e) => `${e ? e + '\n' : ''}trade rule: ${b.error?.message ?? b.error}`);
      else if (b?.handle) handles.push(b.handle);
    };

    const oldestLoaded = () => bars[Math.max(0, total - depth)]?.time ?? Infinity;
    const timeOf = (r: ChartRef) => (r.kind === 'trade' ? trades.find((t) => t.id === r.trade)?.open_time : r.kind === 'range' ? r.from : r.time);
    const covered = (time: number | undefined) => time != null && time >= oldestLoaded();
    const refsCovered = () => refs.filter((r) => covered(timeOf(r))).length;

    const clearFocus = () => {
      for (const fid of focusIds.current) { try { chart?.drawings.remove(fid); } catch { /* ignore */ } }
      focusIds.current = [];
      try { chart?.renderer.setExternalCrosshair(null); } catch { /* ignore */ }
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const keep = (d: any) => { if (d?.id) { focusIds.current.push(d.id); try { chart.drawings.lock(d.id); } catch { /* ignore */ } } };

    const summary = () => {
      const refsNote = `${refsCovered()} of ${refs.length} agent references in the loaded history`;
      const depthNote = depth < total ? ` · ${fmtN(depth)} of ${fmtN(total)} bars loaded, from ${fmtDay(oldestLoaded())} — scroll left for more` : ` · all ${fmtN(total)} bars loaded`;
      return (usable && rule.trim()
        ? `${fmtN(trades.length)} rule trades in the journal · ${refsNote}`
        : `no trade rule — ${usable ? 'nothing to execute' : 'the signal is not tradeable (A2)'} · ${refsNote}`) + depthNote;
    };

    /** marks for the references inside the loaded history, and the cycle-start line once it is loaded */
    const decorate = () => {
      if (!chart) return;
      if (!cycleLineAdded && Number.isFinite(cycleStart) && covered(cycleStart)) {
        try {
          const d = chart.drawings.add('vline', { paneId: 'price', anchors: [{ time: cycleStart, price: 0 }], style: { lineColor: pal.warn, lineWidth: 2, lineStyle: 'dotted' }, text: { value: 'cycle start', size: 'small' } });
          if (d?.id) chart.drawings.lock(d.id);
          cycleLineAdded = true;
        } catch { /* ignore */ }
      }
      try {
        refs.forEach((r, i) => {
          if (marked.has(i)) return;
          const time = timeOf(r);
          if (!covered(time)) return;
          chart.marks.add({
            id: `ref-${i}`, time, group: 'agent', title: `${r.block}: ${r.label}`, tooltip: `${r.block} · ${r.label}`,
            glyph: { shape: 'circle', color: r.kind === 'trade' ? pal.warn : pal.accent, letter: r.block.charAt(0) },
            content: { text: `${r.block} — ${r.label}` },
          });
          marked.add(i);
        });
      } catch { /* marks are optional */ }
    };

    /** load history down to `wanted` bars (capped at the file); the scripts run again over the new depth; the view stays where it is */
    const deepen = async (wanted: number) => {
      const next = Math.min(total, Math.max(depth, wanted));
      if (!chart || next <= depth) return;
      if (loading) await loading;
      if (cancelled || next <= depth) return;
      loading = (async () => {
        setBusy(true);
        setStatus(`loading ${fmtN(next)} of ${fmtN(total)} bars…`);
        depth = next;
        setError(null);
        try {
          for (const h of handles) { try { h.remove(); } catch { /* ignore */ } }
          handles = [];
          let visibleRange;
          try { visibleRange = chart.getVisibleRange() ?? undefined; } catch { /* ignore */ }
          await chart.setMarket({ bars: next, visibleRange });
          await chart.historyComplete();
          if (cancelled) return;
          await runScripts(next);
        } catch (e) {
          if (!cancelled) setError(e instanceof Error ? e.message : String(e));
        }
        if (cancelled) return;
        setLoaded(depth);
        decorate();
        if (!error) setStatus(summary());
        setBusy(false);
      })();
      await loading;
      loading = null;
    };
    deepenRef.current = deepen;

    const goto = async (r: ChartRef) => {
      const time = timeOf(r);
      if (time == null) return;
      setFocus(r);
      if (!covered(time)) {
        await deepen(total - indexAt(bars, time) + CONTEXT);
        if (cancelled) return;
      }
      if (!chart) return;
      clearFocus();
      const A = pal.accent;
      if (r.kind === 't' && r.time != null) {
        chart.setVisibleRange({ from: r.time - 90 * tf, to: r.time + 40 * tf });
        if (r.price != null) {
          keep(chart.drawings.add('crossline', { paneId: 'price', anchors: [{ time: r.time, price: r.price }], style: { lineColor: A, lineWidth: 1, lineStyle: 'dashed' } }));
          keep(chart.drawings.add('pricelabel', { paneId: 'price', anchors: [{ time: r.time, price: r.price }], style: { lineColor: A, lineWidth: 1, lineStyle: 'solid', fillColor: A, fillOpacity: 0.9 } }));
          try { chart.renderer.setExternalCrosshair(r.time, r.price); } catch { /* ignore */ }
        } else {
          keep(chart.drawings.add('vline', { paneId: 'price', anchors: [{ time: r.time, price: 0 }], style: { lineColor: A, lineWidth: 2, lineStyle: 'dashed' }, text: { value: r.block, size: 'small' } }));
        }
      } else if (r.kind === 'range' && r.from != null && r.to != null) {
        chart.setVisibleRange({ from: r.from - 10 * tf, to: r.to + 10 * tf });
        for (const t of [r.from, r.to]) keep(chart.drawings.add('vline', { paneId: 'price', anchors: [{ time: t, price: 0 }], style: { lineColor: A, lineWidth: 2, lineStyle: 'dashed' } }));
      } else if (r.kind === 'trade' && r.trade != null) {
        const t = trades.find((x) => x.id === r.trade);
        if (!t) return;
        const end = t.close_time ?? t.open_time + 10 * tf, endPrice = t.close_price ?? t.open_price;
        const span = Math.max(end - t.open_time, 10 * tf);
        chart.setVisibleRange({ from: t.open_time - Math.max(30 * tf, span * 0.6), to: end + Math.max(30 * tf, span * 0.6) });
        const col = t.pnl_usd >= 0 ? pal.up : pal.down;
        keep(chart.drawings.add('box', {
          paneId: 'price',
          anchors: [{ time: t.open_time, price: t.open_price }, { time: end, price: endPrice }],
          style: { lineColor: col, lineWidth: 2, lineStyle: 'solid', fillColor: col, fillOpacity: 0.12 },
          text: { value: `#${t.id} ${usd(t.pnl_usd)}`, size: 'small' },
        }));
        keep(chart.drawings.add('arrowmarkup', { paneId: 'price', anchors: [{ time: t.open_time, price: t.open_price }] }));
        if (t.close_time != null) keep(chart.drawings.add('arrowmarkdown', { paneId: 'price', anchors: [{ time: t.close_time, price: endPrice }] }));
        try { chart.renderer.setExternalCrosshair(t.open_time, t.open_price); } catch { /* ignore */ }
      }
    };

    const onReset = () => { clearFocus(); setFocus(null); chart?.setVisibleRangePreset?.('ALL'); };
    const onTheme = async (t: Theme) => { pal = PALETTE[t]; try { chart?.setTheme(await velaTheme(t)); } catch { /* ignore */ } };
    const onResize = () => { try { chart?.resize(); } catch { /* ignore */ } };
    const unGoto = ioc.chartService.gotoSubject.subscribe((r: ChartRef) => { void goto(r); });
    const unReset = ioc.chartService.resetSubject.subscribe(onReset);
    const unTheme = ioc.chartService.themeSubject.subscribe(onTheme);
    window.addEventListener('resize', onResize);

    (async () => {
      setBusy(true);
      setStatus('loading chart…');
      setError(null);
      setLoaded(0);
      const [{ Vela }, { PineWorkerEngine }, theme] = await Promise.all([import('@luxalgo/vela'), import('@luxalgo/vela-pinets'), velaTheme(currentTheme())]);
      if (cancelled || !host.current) return;
      host.current.innerHTML = '';
      chart = new Vela(host.current, { symbol: `local:${id}`, timeframe, bars: depth, live: false, theme, height: '100%' });
      try { chart.renderer.set('attribution', false); } catch { /* ignore */ }
      chartRef.current = chart;
      engines = [new PineWorkerEngine(), new PineWorkerEngine()];
      chart.registerEngine('pine', engines[0]);
      chart.registerEngine('pine-rule', engines[1]);
      chart.data.registerProvider('local', createLocalBarsProvider(id, bars, timeframe));
      await chart.ready();
      await chart.historyComplete();
      if (cancelled) return;
      setLoaded(depth);

      await runScripts(depth);
      if (cancelled) return;
      setBusy(false);

      try { chart.marks.defineGroup({ id: 'agent', label: 'Agent references' }); } catch { /* ignore */ }
      decorate();
      try { chart.on('mark:click', ({ id: mid }: { id: string }) => { const r = refs[Number(String(mid).replace('ref-', ''))]; if (r) void goto(r); }); } catch { /* ignore */ }
      // panning to the oldest loaded bar loads the next page of history
      try {
        chart.on('viewport:changed', ({ from }: { from: number; to: number }) => {
          if (loading || depth >= total || !Number.isFinite(from)) return;
          if (from <= oldestLoaded() + EDGE * tf) void deepen(depth + PAGE);
        });
      } catch { /* ignore */ }
      setStatus(summary());
    })().catch((e: unknown) => { if (!cancelled) { setError(e instanceof Error ? e.message : String(e)); setBusy(false); } });

    return () => {
      cancelled = true;
      unGoto();
      unReset();
      unTheme();
      window.removeEventListener('resize', onResize);
      try { chart?.destroy?.(); } catch { /* ignore */ }
      for (const e of engines) { try { e?.terminate?.(); } catch { /* ignore */ } }
      engines = [];
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, bars, timeframe, source, rule, trades, refs, cycleStart, usable]);

  const canDeepen = loaded > 0 && loaded < total && !busy;

  return (
    <div className="chart-panel" id="chart">
      <div className="chart-bar">
        {focus
          ? <><span className="focus"><b>{focus.block}</b><span>{focus.label}</span></span><button className="pill-btn" onClick={() => ioc.chartService.reset()}>reset</button></>
          : <span className="hint">click a reference in the text — the chart jumps there</span>}
        {tvUrl && <a className="tv" href={tvUrl} target="_blank" rel="noreferrer">Open on TradingView ↗</a>}
      </div>
      <div className="chart-stage">
        <div ref={host} className="chart-host" />
        {busy && !error && (
          <div className="chart-busy" role="status" aria-live="polite">
            <i className="spinner" aria-hidden="true" />
            <span>{status}</span>
          </div>
        )}
      </div>
      <div className={`chart-status${error ? ' error' : ''}`}>
        {total > INITIAL && (
          <span className="window-nav">
            <button className="pill-btn mono" onClick={() => void deepenRef.current(total)} disabled={!canDeepen} title="load the whole history at once">all</button>
          </span>
        )}
        <span>{error ?? status}</span>
      </div>
    </div>
  );
}
