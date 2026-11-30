import moment from 'moment-timezone';
import type { Notifier } from '../shared/discord.js';
import { toIsoString } from '../shared/time.js';
import { readCurrentChart, type ChartDeps, type ChartReading } from './chart-recovery.js';
import type { StudySnapshot } from './chart-reader.js';
import type { PendingLog } from './fallback.js';
import {
  formatProblemNotice,
  formatRecoveryNotice,
  formatSignalNotice,
  type NoticeContext,
} from './format.js';
import { extractSignals, isSameSignal, type ChartSignal } from './signals.js';
import type { MonitorHealth, MonitorStore } from './store.js';

interface Logger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

export interface MonitorDeps extends ChartDeps {
  notifier: Notifier;
  store: MonitorStore;
  /** Where an announced signal waits when the database refuses it. */
  fallback: PendingLog;
  log: Logger;
}

export type CheckResult =
  | { status: 'baseline'; signals: number }
  | { status: 'ok'; newSignals: number; sent: number }
  | { status: 'failed'; reason: string };

/** A "monitor is down" notice goes out after this many consecutive failed reads, then once. */
const FAILURES_BEFORE_NOTICE = 2;

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : 'unknown error');

const noticeContext = (config: MonitorDeps['config']): NoticeContext => ({
  symbol: config.MONITOR_SYMBOL,
  timeframe: config.MONITOR_TIMEFRAME,
  timeZone: config.DISPLAY_TIMEZONE,
});

/**
 * Sends a notice about the monitor itself. A notice is not worth stopping a check for, so a
 * failure is only logged. Returns whether it went out.
 */
async function sendNotice(deps: MonitorDeps, message: string, what: string): Promise<boolean> {
  try {
    await deps.notifier.send(message);
    return true;
  } catch (err) {
    deps.log.error({ err: errorMessage(err) }, `could not send the ${what}`);
    return false;
  }
}

/** The chart could not be read: count it, and send the "monitor is down" notice once enough pile up. */
async function recordReadFailure(
  deps: MonitorDeps,
  health: MonitorHealth,
  context: NoticeContext,
  reason: string,
): Promise<CheckResult> {
  const failures = health.failures + 1;
  let alerted = health.alerted;
  if (failures >= FAILURES_BEFORE_NOTICE && !alerted) {
    alerted = await sendNotice(deps, formatProblemNotice(reason, failures, context), 'monitor problem notice');
  }
  await deps.store.saveHealth({ failures, alerted });
  deps.log.warn({ reason, failures }, 'could not read the chart');
  return { status: 'failed', reason };
}

/** The chart was read: if the monitor had been failing, say it recovered and reset the count. */
async function settleHealth(deps: MonitorDeps, health: MonitorHealth, context: NoticeContext): Promise<void> {
  if (health.failures === 0 && !health.alerted) return;
  if (health.alerted) await sendNotice(deps, formatRecoveryNotice(context), 'recovery notice');
  await deps.store.saveHealth({ failures: 0, alerted: false });
}

/**
 * Copies the signals waiting in the fallback file into the database. Returns them: they count as
 * seen whether or not the copy worked, so nothing is announced twice.
 */
async function flushPending(deps: MonitorDeps): Promise<ChartSignal[]> {
  const { store, fallback, log } = deps;
  const { entries, skipped } = await fallback.read();
  if (skipped > 0) log.warn({ skipped }, 'ignored damaged lines in the fallback file');

  const signals = entries.map((entry) => entry.signal);
  if (entries.length === 0) return signals;

  try {
    await store.recordAnnounced(
      entries.map((entry) => ({ signal: entry.signal, announcedAt: moment(entry.announcedAt).toDate() })),
    );
    await fallback.remove(new Set(signals.map((signal) => signal.key)));
    log.info({ count: entries.length }, 'copied pending signals from the fallback file into the database');
  } catch (err) {
    log.warn({ err: errorMessage(err) }, 'could not copy pending signals into the database yet');
  }
  return signals;
}

/**
 * Sends one signal to Discord, then remembers it. If the database refuses the record, the signal
 * goes to the fallback file instead, because it was announced and must not be forgotten.
 * Returns null when delivered, or why Discord refused it (the signal is then retried next check).
 */
async function announce(
  deps: MonitorDeps,
  signal: ChartSignal,
  detectedAt: Date,
  context: NoticeContext,
): Promise<string | null> {
  const { notifier, store, fallback, log } = deps;
  try {
    await notifier.send(formatSignalNotice(signal, detectedAt, context));
  } catch (err) {
    const reason = errorMessage(err);
    log.error({ err: reason, key: signal.key }, 'could not send the signal to Discord');
    return `Discord: ${reason}`;
  }

  try {
    await store.recordAnnounced([{ signal, announcedAt: detectedAt }]);
  } catch (err) {
    log.error(
      { err: errorMessage(err), key: signal.key },
      'could not record the signal in the database; keeping it in the fallback file',
    );
    await fallback.append({ signal, announcedAt: toIsoString(detectedAt) });
  }
  log.info({ direction: signal.direction, key: signal.key }, 'signal sent to Discord');
  return null;
}

/** Deals with what is on the chart: the first read is only recorded, later ones announce what is new. */
async function processSignals(
  deps: MonitorDeps,
  study: StudySnapshot,
  baselined: boolean,
  detectedAt: Date,
  context: NoticeContext,
): Promise<CheckResult> {
  const { store } = deps;
  const signals = extractSignals(study);
  if (!baselined) {
    await store.recordBaseline(signals);
    return { status: 'baseline', signals: signals.length };
  }

  // Signals waiting in the fallback file were already announced, so they are not new either.
  const pending = await flushPending(deps);
  const seen = [...(await store.seenSignals()), ...pending];
  const fresh = signals.filter((signal) => !seen.some((known) => isSameSignal(signal, known)));

  for (const signal of fresh) {
    const failure = await announce(deps, signal, detectedAt, context);
    if (failure !== null) return { status: 'failed', reason: failure };
  }
  return { status: 'ok', newSignals: fresh.length, sent: fresh.length };
}

/**
 * One check: read the chart, announce signals not seen before, remember them.
 * The first successful read only records what is already on the chart, so old signals are never
 * announced as new. A signal is remembered right after its Discord message was delivered, so a
 * failed send is retried at the next check.
 *
 * If the message went out but the database refused the record, the signal is written to the
 * fallback file instead. Every check reads that file as well as the database: its keys count as
 * seen (so nothing is announced twice) and its entries are copied into the database, before new
 * signals are announced, as soon as the database accepts them.
 *
 * A chart whose candles stopped is reloaded first (see readCurrentChart). If it stays behind, what
 * it shows is still processed, and the check then counts as a failed read.
 */
export async function checkOnce(deps: MonitorDeps): Promise<CheckResult> {
  const { config, store } = deps;
  const detectedAt = (deps.now ?? (() => moment().toDate()))();
  const context = noticeContext(config);
  const health = await store.loadHealth();

  let chart: ChartReading;
  try {
    chart = await readCurrentChart(deps);
  } catch (err) {
    return recordReadFailure(deps, health, context, errorMessage(err));
  }
  // A chart that is still behind has not recovered, so the failure count must not be reset.
  if (chart.frozen === null) await settleHealth(deps, health, context);

  const result = await processSignals(deps, chart.study, health.baselined, detectedAt, context);
  if (chart.frozen === null) return result;

  const failure = await recordReadFailure(deps, health, context, chart.frozen);
  return result.status === 'failed' ? result : failure;
}
