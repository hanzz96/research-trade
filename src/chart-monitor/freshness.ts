import moment from 'moment-timezone';
import { formatTime } from '../shared/display.js';
import { hasGoldCandle } from './market.js';
import { candleOpenAt } from './schedule.js';

/** How long a new candle gets to appear on the chart before its absence counts. */
const NEW_CANDLE_GRACE_SECONDS = 30;

/**
 * Open time of the newest candle a live chart must show at `now`: the one forming right now, or,
 * while gold does not trade, the last one before the break or the weekend.
 */
export function expectedCandleOpen(now: moment.MomentInput, periodMinutes: number): Date {
  const open = candleOpenAt(moment.utc(now).subtract(NEW_CANDLE_GRACE_SECONDS, 'seconds'), periodMinutes);
  while (!hasGoldCandle(open)) open.subtract(periodMinutes, 'minutes');
  return open.toDate();
}

/**
 * Why the chart is behind, or null when it is current. A frozen chart still answers every read, so
 * the age of its newest candle (`lastCandleTime`, Unix seconds) is the only thing that gives it away.
 */
export function findStaleness(
  lastCandleTime: number,
  now: Date,
  periodMinutes: number,
  timeZone: string,
): string | null {
  const newest = moment.unix(lastCandleTime);
  const expected = expectedCandleOpen(now, periodMinutes);
  if (!newest.isBefore(expected)) return null;
  return `the newest candle on the chart opened ${formatTime(newest.toDate(), timeZone)}, expected ${formatTime(expected, timeZone)}`;
}
