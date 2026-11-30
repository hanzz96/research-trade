import { beforeEach, describe, expect, it } from 'vitest';
import type { ChartSnapshot } from '../../src/chart-monitor/chart-reader.js';
import { checkOnce, type MonitorDeps } from '../../src/chart-monitor/monitor.js';
import { extractSignals } from '../../src/chart-monitor/signals.js';
import {
  BUY_A,
  BUY_B,
  FakeNotifier,
  FakePendingLog,
  MemoryStore,
  SELL_C,
  candleTime,
  combine,
  monitorConfig,
  silentLog,
  snapshotOf,
} from './support.js';

// Wednesday 16:01 WIB, one minute into the 09:00 UTC candle (M30).
const NOW = '2026-11-04T09:01:00Z';
const CURRENT = candleTime('2026-11-04T09:00:00Z');
const OLD = candleTime('2026-11-04T08:30:00Z');

const frozen = (study = combine(SELL_C, BUY_A)) => snapshotOf(study, { lastCandleTime: OLD });
const live = (study = combine(SELL_C, BUY_A, BUY_B)) => snapshotOf(study, { lastCandleTime: CURRENT });

/** What the page answers while it is still loading after a reload. */
const LOADING = new Error('the page script threw');

describe('checkOnce when the chart is frozen', () => {
  let notifier: FakeNotifier;
  let store: MemoryStore;
  let fallback: FakePendingLog;
  /** Reads before a reload answer with this. */
  let chart: ChartSnapshot;
  /** Reads after a reload take these in turn; the last one repeats. */
  let afterReload: (ChartSnapshot | Error)[];
  let reloads: number;
  let waits: number[];
  let reloadError: Error | null;

  const check = (overrides: Partial<MonitorDeps> = {}) =>
    checkOnce({
      config: monitorConfig,
      notifier,
      store,
      fallback,
      log: silentLog,
      now: () => new Date(NOW),
      wait: async (ms) => {
        waits.push(ms);
      },
      reloadChart: async () => {
        if (reloadError) throw reloadError;
        reloads += 1;
      },
      readChart: async () => {
        if (reloads === 0) return chart;
        const next = afterReload.length > 1 ? afterReload.shift()! : afterReload[0]!;
        if (next instanceof Error) throw next;
        return next;
      },
      ...overrides,
    });

  beforeEach(async () => {
    notifier = new FakeNotifier();
    store = new MemoryStore();
    // SELL_C and BUY_A are already known, so only BUY_B is new.
    await store.recordBaseline(extractSignals(combine(SELL_C, BUY_A)));
    fallback = new FakePendingLog();
    chart = live();
    afterReload = [live()];
    reloads = 0;
    waits = [];
    reloadError = null;
  });

  it('does not reload a chart whose candles are current', async () => {
    expect(await check()).toEqual({ status: 'ok', newSignals: 1, sent: 1 });
    expect(reloads).toBe(0);
    expect(waits).toEqual([]);
  });

  it('reloads once and sends the signal the frozen chart was hiding', async () => {
    chart = frozen();

    expect(await check()).toEqual({ status: 'ok', newSignals: 1, sent: 1 });
    expect(reloads).toBe(1);
    expect(notifier.sent).toHaveLength(1);
    expect(store.health.failures).toBe(0);
    expect(waits).toEqual([3000, 3000]);
  });

  it('waits through loading until two reads in a row show the same number of labels', async () => {
    chart = frozen();
    afterReload = [
      LOADING,
      snapshotOf(null, { lastCandleTime: CURRENT }),
      snapshotOf(combine(BUY_A), { lastCandleTime: null }),
      live(combine(BUY_A)),
      live(),
      live(),
    ];

    expect(await check()).toEqual({ status: 'ok', newSignals: 1, sent: 1 });
    expect(reloads).toBe(1);
    expect(waits).toHaveLength(6);
  });

  it('does not take an indicator that has drawn nothing yet after a reload', async () => {
    chart = frozen();
    afterReload = [live(combine()), live(combine()), live(), live()];

    expect(await check()).toEqual({ status: 'ok', newSignals: 1, sent: 1 });
    expect(waits).toHaveLength(4);
  });

  it('accepts an empty indicator after a reload when the old chart showed nothing either', async () => {
    chart = frozen(combine());
    afterReload = [live(combine())];

    expect(await check()).toEqual({ status: 'ok', newSignals: 0, sent: 0 });
    expect(waits).toHaveLength(2);
  });

  it('does not count matching reads that are separated by a failed one', async () => {
    chart = frozen();
    afterReload = [live(), LOADING, live(), live()];

    await check();
    expect(waits).toHaveLength(4);
  });

  it('still sends what the old chart holds, then counts a failure, when the reload does not help', async () => {
    chart = frozen(combine(SELL_C, BUY_A, BUY_B));
    afterReload = [chart];

    const result = await check();

    expect(result).toMatchObject({ status: 'failed' });
    expect(result.status === 'failed' && result.reason).toMatch(/newest candle.*even after a reload/);
    expect(reloads).toBe(1);
    expect(waits).toHaveLength(20);
    expect(notifier.sent).toHaveLength(1);
    expect(notifier.sent[0]).toContain('BUY CANDIDATE');
    expect(store.health.failures).toBe(1);
  });

  it('falls back to the old chart when the labels never settle', async () => {
    chart = frozen();
    afterReload = Array.from({ length: 30 }, (_, i) => live(i % 2 ? combine(BUY_A) : combine(SELL_C, BUY_A)));

    expect(await check()).toMatchObject({ status: 'failed' });
    expect(waits).toHaveLength(20);
  });

  it('sends one "monitor is down" notice after two frozen checks, mentioning a closed market', async () => {
    chart = frozen();
    afterReload = [chart];

    await check();
    expect(notifier.sent).toEqual([]);
    reloads = 0;
    await check();
    reloads = 0;
    await check();

    expect(notifier.sent).toHaveLength(1);
    expect(notifier.sent[0]).toContain('bermasalah');
    expect(notifier.sent[0]).toContain('market may be closed');
    expect(store.health).toMatchObject({ failures: 3, alerted: true });
  });

  it('only reports recovery once the candles are current again', async () => {
    store.health = { baselined: true, failures: 2, alerted: true };
    chart = frozen();
    afterReload = [chart];

    await check();
    expect(notifier.sent).toEqual([]);
    expect(store.health).toMatchObject({ failures: 3, alerted: true });

    reloads = 0;
    chart = live(combine(SELL_C, BUY_A));
    await check();
    expect(notifier.sent).toEqual([expect.stringContaining('pulih')]);
    expect(store.health).toMatchObject({ failures: 0, alerted: false });
  });

  it('counts a failure, without waiting, when the reload itself fails', async () => {
    chart = frozen();
    reloadError = new Error('TradingView is offline');

    const result = await check();

    expect(result.status === 'failed' && result.reason).toContain('the reload failed: TradingView is offline');
    expect(waits).toEqual([]);
    expect(store.health.failures).toBe(1);
  });

  it('detects and reports a frozen chart without reloading when auto reload is off', async () => {
    chart = frozen();

    const result = await check({ reloadChart: undefined });

    expect(result.status === 'failed' && result.reason).toContain('auto reload is off');
    expect(reloads).toBe(0);
    expect(store.health.failures).toBe(1);
  });

  it('records the baseline from a frozen chart but still counts the failure', async () => {
    store.health = { baselined: false, failures: 0, alerted: false };
    store.signals.clear();
    chart = frozen();
    afterReload = [chart];

    expect(await check()).toMatchObject({ status: 'failed' });
    expect(store.health).toMatchObject({ baselined: true, failures: 1 });
    expect(notifier.sent).toEqual([]);
  });

  it('keeps the Discord reason when sending from a frozen chart fails', async () => {
    chart = frozen(combine(BUY_B));
    afterReload = [chart];
    notifier.failNext = 1;

    expect(await check()).toEqual({ status: 'failed', reason: 'Discord: discord responded with HTTP 503' });
    expect(store.health.failures).toBe(1);
  });

  it('does not call a chart frozen over the weekend', async () => {
    // Sunday in Jakarta; the newest candle is the last one of the week (Saturday 04:30 WIB).
    chart = snapshotOf(combine(SELL_C, BUY_A), { lastCandleTime: candleTime('2026-11-06T21:30:00Z') });

    const result = await check({ now: () => new Date('2026-11-08T10:00:00Z') });

    expect(result).toEqual({ status: 'ok', newSignals: 0, sent: 0 });
    expect(reloads).toBe(0);
  });

  it('fails, without reloading, when the newest candle cannot be read', async () => {
    chart = snapshotOf(combine(BUY_A), { lastCandleTime: null });

    const result = await check();

    expect(result.status === 'failed' && result.reason).toContain('newest candle');
    expect(reloads).toBe(0);
  });
});
