import { describe, expect, it } from 'vitest';
import { when, whenSec } from '../web/src/fmt.js';
import { actionWords, label, objectWords, short, shownKeys } from '../web/src/pages/Audit.js';

// One date style in every Medhanta product (round 1, 30 Nov 2026): day, month, year, 24 h, plant time with "IST".
describe('dates as people read them', () => {
  it('writes an instant as "30 Nov 2026, 22:30 IST"; raw readings with the seconds; September as "Sep"', () => {
    expect(when('2026-11-30T17:00:00Z')).toBe('30 Nov 2026, 22:30 IST');
    expect(whenSec('2026-11-30T17:00:15Z')).toBe('30 Nov 2026, 22:30:15 IST');
    expect(when('2026-09-01T03:30:00Z')).toBe('1 Sep 2026, 09:00 IST');
    expect(when(null)).toBe('-');
  });
});

// Round 2 (1.28.13 screen check): audit rows in words with labels and suite dates, never raw keys.
describe('the audit trail in words', () => {
  it('labels a maintenance recommendation: Due, Mode, Signal, Priority, Remaining useful life', () => {
    expect(['due', 'mode', 'signal', 'priority', 'rul_days'].map(label)).toEqual(['Due', 'Mode', 'Signal', 'Priority', 'Remaining useful life']);
    expect(short('2026-12-03', 'due')).toBe('3 Dec 2026');
    expect(short(12.5, 'rul_days')).toBe('12.5 days');
    expect(short(1, 'rul_days')).toBe('1 day');
    expect(short('medium', 'priority')).toBe('Medium');
    expect(short('2026-11-30T17:00:00Z')).toBe('30 Nov 2026, 22:30 IST');
    expect(label('alertLo')).toBe('Alert low');
    expect(label('someNewKey')).toBe('Some new key');
    expect(actionWords('maintenance.recommend')).toBe('Maintenance recommended');
    expect(actionWords('login')).toBe('Signed in');
    expect(actionWords('maintenance.plan')).toBe('Maintenance plan');
  });
});

// Round 3: the object by its name under its kind; the raw master-data id is not shown next to its code and name.
describe('the audit object by name', () => {
  it('names the object; falls back to the type and id only when there is no name', () => {
    expect(objectWords('machine', '3', 'TP-01 Tablet press')).toEqual({ kind: 'Machine', name: 'TP-01 Tablet press' });
    expect(objectWords('user', '4', 'A Person')).toEqual({ kind: 'Person', name: 'A Person' });
    expect(objectWords('failure_mode', 'bearing', 'Pump / motor bearing wear').kind).toBe('Failure mode');
    expect(objectWords('machine', '3', null)).toEqual({ kind: '', name: 'machine 3' });
    expect(shownKeys(['itemId', 'code', 'name', 'version'], { itemId: 'x', code: 'TP-01', name: 'Tablet press' })).toEqual(['code', 'name', 'version']);
    expect(shownKeys(['itemId'], { itemId: 'x' })).toEqual(['itemId']);
    expect(label('machineId')).toBe('Machine');
  });
});
