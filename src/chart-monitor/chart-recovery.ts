import { setTimeout as sleep } from 'node:timers/promises';
import moment from 'moment-timezone';
import type { ChartSnapshot, StudySnapshot } from './chart-reader.js';
import type { MonitorConfig } from './config.js';
import { findStaleness } from './freshness.js';

/** After a reload the chart is read again every few seconds, for about a minute. */
const RELOAD_POLL_MS = 3_000;
const RELOAD_POLL_ATTEMPTS = 20;

/** What reading the chart needs. */
export interface ChartDeps {
  config: Pick<
    MonitorConfig,
    'MONITOR_SYMBOL' | 'MONITOR_TIMEFRAME' | 'MONITOR_STUDY' | 'DISPLAY_TIMEZONE'
  >;
  readChart: () => Promise<ChartSnapshot>;
  /** Reloads the chart page. Left out when auto reload is off. */
  reloadChart?: () => Promise<void>;
  wait?: (ms: number) => Promise<unknown>;
  now?: () => Date;
  log: {
    info(obj: object, msg?: string): void;
    warn(obj: object, msg?: string): void;
  };
}

export interface ChartReading {
  study: StudySnapshot;
  /** Why the chart these drawings came from is behind, or null when its candles are current. */
  frozen: string | null;
}

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : 'unknown error');

/** The chart must show the expected symbol and timeframe with the indicator on it. */
function requireStudy(snapshot: ChartSnapshot, config: ChartDeps['config']) {
  if (snapshot.error) throw new Error(`the chart page reported an error: ${snapshot.error}`);
  if (!snapshot.symbol?.toUpperCase().includes(config.MONITOR_SYMBOL)) {
    throw new Error(`the chart shows ${snapshot.symbol ?? 'no symbol'}, expected ${config.MONITOR_SYMBOL}`);
  }
  if (snapshot.resolution !== config.MONITOR_TIMEFRAME) {
    throw new Error(`the chart timeframe is ${snapshot.resolution ?? 'unknown'}, expected ${config.MONITOR_TIMEFRAME}`);
  }
  if (!snapshot.study) {
    throw new Error(`the indicator "${config.MONITOR_STUDY}" is not on the chart`);
  }
  if (snapshot.lastCandleTime === null) {
    throw new Error('could not read the time of the newest candle (TradingView internals may have changed)');
  }
  return { study: snapshot.study, lastCandleTime: snapshot.lastCandleTime };
}

async function readOnce(deps: ChartDeps) {
  const { study, lastCandleTime } = requireStudy(await deps.readChart(), deps.config);
  const now = (deps.now ?? (() => moment().toDate()))();
  const { MONITOR_TIMEFRAME, DISPLAY_TIMEZONE } = deps.config;
  return { study, stale: findStaleness(lastCandleTime, now, Number(MONITOR_TIMEFRAME), DISPLAY_TIMEZONE) };
}

/**
 * Reads a reloading chart until it is current and two reads in a row show the same number of
 * labels, so a half-drawn indicator is not taken. An indicator with no labels is only taken when
 * it had none before the reload (`hadLabels` false): otherwise it has simply not drawn yet.
 * Returns null if that never happens.
 */
async function waitForCurrentChart(deps: ChartDeps, hadLabels: boolean): Promise<StudySnapshot | null> {
  const wait = deps.wait ?? sleep;
  let previousLabels: number | null = null;
  let lastProblem: string | null = null;

  for (let attempt = 0; attempt < RELOAD_POLL_ATTEMPTS; attempt += 1) {
    await wait(RELOAD_POLL_MS);
    let labels: number | null = null;
    try {
      const reading = await readOnce(deps);
      lastProblem = reading.stale;
      if (reading.stale === null && !(hadLabels && reading.study.labels.length === 0)) {
        labels = reading.study.labels.length;
        if (labels === previousLabels) return reading.study;
      }
    } catch (err) {
      lastProblem = errorMessage(err); // expected while the page is still loading
    }
    previousLabels = labels;
  }

  deps.log.warn({ lastProblem }, 'the chart was not ready after the reload');
  return null;
}

/**
 * Reads the chart and, if its candles are behind, reloads it once and reads it again. When that
 * does not help, the drawings of the old chart are returned with the reason, so signals already on
 * it are not held back (the market may simply have closed early).
 * Throws when the chart cannot be read at all.
 */
export async function readCurrentChart(deps: ChartDeps): Promise<ChartReading> {
  const first = await readOnce(deps);
  const { stale } = first;
  if (stale === null) return { study: first.study, frozen: null };

  const asItIs = (outcome: string): ChartReading => ({
    study: first.study,
    frozen: `${stale}; ${outcome}. TradingView may be frozen, or the market may be closed`,
  });
  if (!deps.reloadChart) return asItIs('auto reload is off');

  deps.log.warn({ reason: stale }, 'the chart looks frozen; reloading it');
  try {
    await deps.reloadChart();
  } catch (err) {
    return asItIs(`the reload failed: ${errorMessage(err)}`);
  }

  const study = await waitForCurrentChart(deps, first.study.labels.length > 0);
  if (!study) return asItIs('not current and ready even after a reload');
  deps.log.info({}, 'the chart is current again after the reload');
  return { study, frozen: null };
}
