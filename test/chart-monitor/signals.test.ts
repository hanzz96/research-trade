import { describe, expect, it } from 'vitest';
import { extractSignals, isSameSignal, type SignalLevels } from '../../src/chart-monitor/signals.js';
import { BUY_A, BUY_B, SELL_C, combine, drawSignal } from './support.js';

describe('extractSignals', () => {
  it('reads a BUY with its exact entry from the dotted line', () => {
    const [signal] = extractSignals(BUY_A);
    expect(signal).toEqual({
      direction: 'BUY',
      entry: 3952.56,
      stop: 3911.83267296,
      target: 4013.65099057,
      hit: null,
      key: 'BUY|3911.83|4013.65',
    });
  });

  it('calls it a SELL when the target is below the stop, and notes a stop that was hit', () => {
    const [signal] = extractSignals(SELL_C);
    expect(signal).toMatchObject({ direction: 'SELL', entry: 3920.6, hit: 'SL' });
  });

  it('notes a target that was hit', () => {
    expect(extractSignals(BUY_B)[0]).toMatchObject({ hit: 'TP' });
  });

  it('returns signals oldest first', () => {
    const signals = extractSignals(combine(SELL_C, BUY_A, BUY_B));
    expect(signals.map((signal) => signal.direction)).toEqual(['SELL', 'BUY', 'BUY']);
  });

  it('keeps the entry empty when the dotted line is missing', () => {
    const [signal] = extractSignals(drawSignal({ x: 2, stop: 3900, target: 3990 }));
    expect(signal?.entry).toBeNull();
  });

  it('skips a label without its partner and ignores other labels', () => {
    const study = combine(BUY_A);
    study.labels.push({ x: 120, text: 'SL 3900  -$40', price: 3900 });
    study.labels.push({ x: 122, text: 'something else', price: 4000 });
    expect(extractSignals(study)).toHaveLength(1);
  });

  it('gives different keys to different directions and levels', () => {
    const keys = extractSignals(combine(SELL_C, BUY_A, BUY_B)).map((signal) => signal.key);
    expect(new Set(keys).size).toBe(3);
  });
});

describe('isSameSignal', () => {
  const seen: SignalLevels = { direction: 'BUY', entry: 3632.45, stop: 3600.013064137622, target: 3681.1054037935664 };

  it('matches two real readings of one signal whose rounded targets differ', () => {
    const later = { ...seen, stop: 3600.0134510899206, target: 3681.1048233651186 };
    expect(later.target.toFixed(2)).not.toBe(seen.target.toFixed(2));
    expect(isSameSignal(seen, later)).toBe(true);
  });

  it.each(['entry', 'stop', 'target'] as const)('allows the %s to differ by up to 0.05 USD', (level) => {
    expect(isSameSignal(seen, { ...seen, [level]: seen[level]! + 0.04 })).toBe(true);
    expect(isSameSignal(seen, { ...seen, [level]: seen[level]! - 0.04 })).toBe(true);
    expect(isSameSignal(seen, { ...seen, [level]: seen[level]! + 0.06 })).toBe(false);
    expect(isSameSignal(seen, { ...seen, [level]: seen[level]! - 0.06 })).toBe(false);
  });

  it('never matches the other direction', () => {
    expect(isSameSignal(seen, { ...seen, direction: 'SELL' })).toBe(false);
  });

  it('compares only the stop and target when either side has no entry', () => {
    expect(isSameSignal(seen, { ...seen, entry: null })).toBe(true);
    expect(isSameSignal({ ...seen, entry: null }, seen)).toBe(true);
    expect(isSameSignal({ ...seen, entry: null }, { ...seen, stop: seen.stop + 1 })).toBe(false);
  });
});
