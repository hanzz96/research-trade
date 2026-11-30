import { describe, expect, it } from 'vitest';
import { expectedCandleOpen, findStaleness } from '../../src/chart-monitor/freshness.js';

const expected = (now: string, period = 15) => expectedCandleOpen(new Date(now), period).toISOString();
const seconds = (time: string) => new Date(time).getTime() / 1000;

describe('expectedCandleOpen', () => {
  it('expects the candle that is forming now', () => {
    // Monday 06:46 WIB.
    expect(expected('2026-11-29T23:46:00Z')).toBe('2026-11-29T23:45:00.000Z');
    expect(expected('2026-11-04T09:01:00Z', 30)).toBe('2026-11-04T09:00:00.000Z');
  });

  it('gives a new candle 30 seconds to appear', () => {
    expect(expected('2026-11-04T09:15:29Z')).toBe('2026-11-04T09:00:00.000Z');
    expect(expected('2026-11-04T09:15:30Z')).toBe('2026-11-04T09:15:00.000Z');
  });

  it('expects nothing new during the daily break in US winter time (05:00-06:00 WIB)', () => {
    expect(expected('2026-12-01T22:16:00Z')).toBe('2026-12-01T21:45:00.000Z');
    expect(expected('2026-12-01T23:01:00Z')).toBe('2026-12-01T23:00:00.000Z');
  });

  it('moves the daily break one hour earlier in US summer time (04:00-05:00 WIB)', () => {
    expect(expected('2026-07-07T21:16:00Z')).toBe('2026-07-07T20:45:00.000Z');
    expect(expected('2026-07-07T22:01:00Z')).toBe('2026-07-07T22:00:00.000Z');
  });

  it('expects the last candle of the week during the weekend', () => {
    // Sunday afternoon in Jakarta: the last candle opened Saturday 04:45 WIB.
    expect(expected('2026-11-29T10:00:00Z')).toBe('2026-11-27T21:45:00.000Z');
  });

  it('still expects that candle on Monday 05:30 WIB, before the winter session opens', () => {
    expect(expected('2026-11-29T22:30:00Z')).toBe('2026-11-27T21:45:00.000Z');
  });
});

describe('findStaleness', () => {
  const now = new Date('2026-11-29T23:46:00Z');

  it('accepts a chart that has the expected candle, or a newer one', () => {
    expect(findStaleness(seconds('2026-11-29T23:45:00Z'), now, 15, 'Asia/Jakarta')).toBeNull();
    expect(findStaleness(seconds('2026-11-30T00:00:00Z'), now, 15, 'Asia/Jakarta')).toBeNull();
  });

  it('says which candle is the newest and which one is missing, in local time', () => {
    expect(findStaleness(seconds('2026-11-29T23:30:00Z'), now, 15, 'Asia/Jakarta')).toBe(
      'the newest candle on the chart opened 2026-11-30 06:30, expected 2026-11-30 06:45',
    );
  });
});
