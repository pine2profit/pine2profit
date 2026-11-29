import { DataUnavailableError } from '@luxalgo/vela';
import type { Bar } from './types';

/**
 * A Vela DataProvider over the bars of one script's `<id>_candles.json`. The chart asks it for
 * history in bounded ranged requests (`{ to, limit }`), so the page never has to hand Vela the
 * whole year at once; `request.security` asks it for higher timeframes, which are aggregated
 * from the base bars. Finer timeframes than the base are refused with DataUnavailableError.
 */

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const WEEK = 7 * DAY;
/** epoch day 0 is a Thursday; weeks are bucketed from Monday */
const WEEK_ANCHOR = 4 * DAY;

type Bucket = { ms: number } | { month: number };

/** '5', '5m', '60', '1h', '4h', 'D', '1D', 'W', '1W', 'M', '3M' → bucket length; null when unknown */
function parseTimeframe(tf: string): Bucket | null {
  const s = tf.trim();
  let m: RegExpExecArray | null;
  if ((m = /^(\d+)$/.exec(s))) return { ms: Number(m[1]) * MINUTE };
  if ((m = /^(\d+)m$/.exec(s))) return { ms: Number(m[1]) * MINUTE };
  if ((m = /^(\d+)h$/i.exec(s))) return { ms: Number(m[1]) * 60 * MINUTE };
  if ((m = /^(\d*)[dD]$/.exec(s))) return { ms: Number(m[1] || 1) * DAY };
  if ((m = /^(\d*)[wW]$/.exec(s))) return { ms: Number(m[1] || 1) * WEEK };
  if ((m = /^(\d*)M$/.exec(s))) return { month: Number(m[1] || 1) };
  return null;
}

/** the uppercase canonical form Vela uses in symbol facts: bare minutes, '1D', '1W', '1M' */
function canonical(tf: string): string {
  const b = parseTimeframe(tf);
  if (!b) return tf;
  if ('month' in b) return `${b.month}M`;
  if (b.ms % WEEK === 0) return `${b.ms / WEEK}W`;
  if (b.ms % DAY === 0) return `${b.ms / DAY}D`;
  return String(b.ms / MINUTE);
}

const bucketStart = (time: number, b: Bucket): number => {
  if ('month' in b) {
    const d = new Date(time);
    const months = d.getUTCFullYear() * 12 + d.getUTCMonth();
    const first = months - (months % b.month);
    return Date.UTC(Math.floor(first / 12), first % 12, 1);
  }
  if (b.ms % WEEK === 0) return Math.floor((time - WEEK_ANCHOR) / b.ms) * b.ms + WEEK_ANCHOR;
  return Math.floor(time / b.ms) * b.ms;
};

const bucketLength = (b: Bucket): number => ('month' in b ? b.month * 30 * DAY : b.ms);

/** median distance between consecutive bars, when the candles file does not say its timeframe */
function inferBaseMs(bars: Bar[]): number {
  const deltas = [];
  for (let i = 1; i < Math.min(bars.length, 200); i += 1) deltas.push(bars[i].time - bars[i - 1].time);
  deltas.sort((a, b) => a - b);
  return deltas[deltas.length >> 1] ?? 60 * MINUTE;
}

function aggregate(bars: Bar[], b: Bucket): Bar[] {
  const out: Bar[] = [];
  let cur: Bar | null = null;
  let curStart = NaN;
  for (const bar of bars) {
    const start = bucketStart(bar.time, b);
    if (cur && start === curStart) {
      cur.high = Math.max(cur.high, bar.high);
      cur.low = Math.min(cur.low, bar.low);
      cur.close = bar.close;
      cur.volume = (cur.volume ?? 0) + (bar.volume ?? 0);
    } else {
      cur = { time: start, open: bar.open, high: bar.high, low: bar.low, close: bar.close, volume: bar.volume ?? 0 };
      curStart = start;
      out.push(cur);
    }
  }
  return out;
}

export interface BarRangeLike {
  from?: number;
  to?: number;
  limit?: number;
}

export function createLocalBarsProvider(ticker: string, bars: Bar[], baseTimeframe?: string) {
  const baseBucket = (baseTimeframe && parseTimeframe(baseTimeframe)) || { ms: inferBaseMs(bars) };
  const baseMs = bucketLength(baseBucket);
  const finest = canonical(baseTimeframe || `${Math.round(baseMs / MINUTE)}`);
  const series = new Map<string, Bar[]>();

  const seriesFor = (timeframe: string): Bar[] => {
    const b = parseTimeframe(timeframe);
    if (!b) throw new DataUnavailableError({ reason: 'timeframe', symbol: ticker, timeframe, finest, default: finest });
    const len = bucketLength(b);
    if (len < baseMs) throw new DataUnavailableError({ reason: 'timeframe', symbol: ticker, timeframe, finest, default: finest });
    if (len === baseMs) return bars;
    const key = canonical(timeframe);
    let s = series.get(key);
    if (!s) { s = aggregate(bars, b); series.set(key, s); }
    return s;
  };

  /** index of the first bar at or after `time` (bars are sorted) */
  const lowerBound = (s: Bar[], time: number) => {
    let lo = 0, hi = s.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (s[mid].time < time) lo = mid + 1; else hi = mid; }
    return lo;
  };

  return {
    info() {
      return { name: 'local', displayName: 'local candles', requiresApiKey: false };
    },
    async listSymbols() {
      return [{ ticker, description: 'candles written by the agent' }];
    },
    async getSymbolInfo(t: string) {
      return { ticker: t, timezone: 'Etc/UTC', session: '24x7', volume: true, timeframes: { finest, default: finest } };
    },
    async getBars(_t: string, timeframe: string, range: BarRangeLike = {}) {
      const s = seriesFor(timeframe);
      const startIdx = range.from != null ? lowerBound(s, range.from) : 0;
      let endIdx = s.length; // exclusive
      if (range.to != null) { let i = lowerBound(s, range.to); if (i < s.length && s[i].time === range.to) i += 1; endIdx = i; }
      let slice = s.slice(startIdx, endIdx);
      if (range.limit != null && slice.length > range.limit) slice = slice.slice(slice.length - range.limit);
      return slice;
    },
  };
}

export type LocalBarsProvider = ReturnType<typeof createLocalBarsProvider>;
