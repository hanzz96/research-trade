import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import {
  RELOAD_EXPRESSION,
  buildReadExpression,
  readChart,
  reloadChart,
} from '../../src/chart-monitor/chart-reader.js';
import { loadMonitorConfig } from '../../src/chart-monitor/config.js';
import { BUY_A } from './support.js';

describe('loadMonitorConfig', () => {
  const webhook = 'https://discord.com/api/webhooks/123/secret-token';
  const database = 'postgres://user:pass@localhost:5432/trade_view';
  const base = { DISCORD_WEBHOOK_URL: webhook, DATABASE_URL: database };

  it('fills in the defaults', () => {
    expect(loadMonitorConfig(base)).toMatchObject({
      CDP_HOST: '127.0.0.1',
      CDP_PORT: 9222,
      MONITOR_SYMBOL: 'XAUUSD',
      MONITOR_TIMEFRAME: '15',
      MONITOR_STUDY: 'XAUUSD Entry Reminder',
      MONITOR_MARKET_HOURS: 'gold',
      MONITOR_AUTO_RELOAD: 'on',
      MONITOR_FALLBACK_FILE: '.monitor-pending.jsonl',
      MONITOR_DELAY_SECONDS: 60,
      DISPLAY_TIMEZONE: 'Asia/Jakarta',
    });
  });

  it('needs an https Discord webhook and a Postgres URL', () => {
    expect(() => loadMonitorConfig({ DATABASE_URL: database })).toThrow('DISCORD_WEBHOOK_URL');
    expect(() => loadMonitorConfig({ ...base, DISCORD_WEBHOOK_URL: 'http://example.com/hook' })).toThrow(
      'https://',
    );
    expect(() => loadMonitorConfig({ DISCORD_WEBHOOK_URL: webhook })).toThrow('DATABASE_URL');
    expect(() => loadMonitorConfig({ ...base, DATABASE_URL: 'mysql://x' })).toThrow('postgres://');
  });

  it('only accepts candle lengths that divide the hour', () => {
    expect(loadMonitorConfig({ ...base, MONITOR_TIMEFRAME: '15' }).MONITOR_TIMEFRAME).toBe('15');
    expect(() => loadMonitorConfig({ ...base, MONITOR_TIMEFRAME: '45' })).toThrow('divide 60');
    expect(() => loadMonitorConfig({ ...base, MONITOR_TIMEFRAME: '1D' })).toThrow('minutes');
  });

  it('accepts the market hours setting and nothing else', () => {
    expect(loadMonitorConfig({ ...base, MONITOR_MARKET_HOURS: 'always' }).MONITOR_MARKET_HOURS).toBe('always');
    expect(() => loadMonitorConfig({ ...base, MONITOR_MARKET_HOURS: 'forex' })).toThrow('MONITOR_MARKET_HOURS');
  });

  it('lets auto reload be turned off, and accepts nothing else', () => {
    expect(loadMonitorConfig({ ...base, MONITOR_AUTO_RELOAD: 'off' }).MONITOR_AUTO_RELOAD).toBe('off');
    expect(() => loadMonitorConfig({ ...base, MONITOR_AUTO_RELOAD: 'yes' })).toThrow('MONITOR_AUTO_RELOAD');
  });

  it('needs the delay to be shorter than the candle', () => {
    expect(loadMonitorConfig({ ...base, MONITOR_TIMEFRAME: '1', MONITOR_DELAY_SECONDS: '5' }).MONITOR_DELAY_SECONDS).toBe(5);
    expect(() => loadMonitorConfig({ ...base, MONITOR_TIMEFRAME: '1' })).toThrow('MONITOR_DELAY_SECONDS');
    expect(() => loadMonitorConfig({ ...base, MONITOR_DELAY_SECONDS: '1800' })).toThrow('shorter than the candle');
  });

  it('does not echo the webhook URL in its errors', () => {
    expect(() => loadMonitorConfig({ ...base, MONITOR_TIMEFRAME: 'x' })).toThrow(
      /MONITOR_TIMEFRAME/,
    );
    try {
      loadMonitorConfig({ ...base, MONITOR_TIMEFRAME: 'x' });
    } catch (err) {
      expect(String(err)).not.toContain('secret-token');
    }
  });
});

describe('chart reader', () => {
  it('passes the study name as a quoted string, so it cannot change the script', () => {
    const expression = buildReadExpression('Evil") ; alert(1); ("');
    expect(expression.endsWith(`(${JSON.stringify('Evil") ; alert(1); ("')})`)).toBe(true);
  });

  /** A stand-in for the TradingView page with one indicator-less chart. */
  const chartPage = (lastBar: () => unknown) => ({
    window: {
      TradingViewApi: {
        _activeChartWidgetWV: {
          value: () => ({
            symbol: () => 'FOREXCOM:XAUUSD',
            resolution: () => '15',
            _chartWidget: {
              model: () => ({
                model: () => ({ dataSources: () => [], mainSeries: () => ({ bars: () => ({ last: lastBar }) }) }),
              }),
            },
          }),
        },
      },
    },
  });

  it('reads the open time of the newest candle', () => {
    const page = chartPage(() => ({ value: [1_795_993_200, 1, 2, 0.5, 1.5] }));
    expect(runInNewContext(buildReadExpression('x'), page)).toMatchObject({ lastCandleTime: 1_795_993_200 });
  });

  it('reports no candle time, without failing the rest of the read, when the bars cannot be read', () => {
    const page = chartPage(() => {
      throw new Error('internals changed');
    });
    const result = runInNewContext(buildReadExpression('x'), page);
    expect(result).toMatchObject({ symbol: 'FOREXCOM:XAUUSD', lastCandleTime: null });
    expect(result.error).toBeUndefined();
  });

  it('returns what the page answered when it has the expected shape', async () => {
    const page = { symbol: 'OANDA:XAUUSD', resolution: '30', lastCandleTime: 1_795_993_200, study: BUY_A };
    expect(await readChart(async () => page, 'XAUUSD Entry Reminder')).toEqual(page);
  });

  it('rejects an answer in a shape it does not know', async () => {
    await expect(readChart(async () => ({ hello: 'world' }), 'x')).rejects.toThrow('unexpected reply');
    await expect(readChart(async () => null, 'x')).rejects.toThrow('unexpected reply');
  });
});

describe('chart reload', () => {
  function runReload(onLine: boolean) {
    const scheduled: (() => void)[] = [];
    let reloaded = 0;
    const result = runInNewContext(RELOAD_EXPRESSION, {
      navigator: { onLine },
      location: { reload: () => void (reloaded += 1) },
      setTimeout: (task: () => void) => void scheduled.push(task),
    });
    return { result, scheduled, reloaded: () => reloaded };
  }

  it('schedules the reload, so the reply gets back before the page goes away', () => {
    const run = runReload(true);
    expect(run.result).toBe('reloading');
    expect(run.reloaded()).toBe(0);
    run.scheduled.forEach((task) => task());
    expect(run.reloaded()).toBe(1);
  });

  it('does not reload while offline, which would replace the chart with an error page', () => {
    const run = runReload(false);
    expect(run.result).toBe('offline');
    expect(run.scheduled).toEqual([]);
  });

  it('succeeds only when the page says it is reloading', async () => {
    await expect(reloadChart(async () => 'reloading')).resolves.toBeUndefined();
    await expect(reloadChart(async () => 'offline')).rejects.toThrow('TradingView is offline');
    await expect(reloadChart(async () => undefined)).rejects.toThrow('unexpected reply');
  });
});
