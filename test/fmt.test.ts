import { describe, expect, it } from 'vitest';
import { when, whenSec, tagLabel, short as tagShort } from '../web/src/fmt.js';
import { machineState } from '../web/src/pages/Overview.js';
import type { LiveTag } from '../web/src/components/Mimic.js';
import { why } from '../web/src/components/Rec.js';
import { remainingDays } from '../server/maintenance.js';
import { csv, displayNum, gridStart, plantIso } from '../server/routes/query.js';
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

// Round 9 screen check (D9-8): a value past the failure threshold is due now, never "about 1 h left".
describe('maintenance past the failure threshold', () => {
  const ev = { signal: 'EQ-CMP-02.VibRMS', status: 'alarm', value: 9.2, baseline: 2, threshold: 6, progress_pct: 184, onset: null, rul_days: 0,
    rul_range_days: [0, 0], reset_at: null, note: null, planned_stop: null, effect: '' };
  it('says due now (overdue) and no hours left', () => {
    expect(why(ev)).toContain('past the failure threshold: due now (overdue)');
    expect(why(ev)).not.toContain('left');
    expect(why({ ...ev, rul_days: 3, progress_pct: 50, rul_range_days: null })).toContain('about 3.0 days left');
  });
  it('plans with 0 days left once 100 % of the way, whatever the trend fit says', () => {
    expect(remainingDays(5, 184)).toBe(0);
    expect(remainingDays(5, 100)).toBe(0);
    expect(remainingDays(5, 99)).toBe(5);
    expect(remainingDays(null, null)).toBeNull();
  });
});

// Round 9 screen check (D9-6, D9-7): resample rows on round plant-time boundaries; CSV at display precision in IST.
describe('resample grid and CSV', () => {
  it('starts 15 min rows at :00/:15/:30/:45 and 1 h rows at :00 plant time', () => {
    const from = new Date('2026-12-01T11:09:31.365Z');                 // 16:39:31 IST
    expect(plantIso(gridStart(from, 900_000, 'Asia/Kolkata'), 'Asia/Kolkata')).toBe('2026-12-01T16:45:00+05:30');
    expect(plantIso(gridStart(from, 3600_000, 'Asia/Kolkata'), 'Asia/Kolkata')).toBe('2026-12-01T17:00:00+05:30');
    expect(plantIso(gridStart(from, 86400_000, 'Asia/Kolkata'), 'Asia/Kolkata')).toBe('2026-12-02T00:00:00+05:30');
  });
  it('writes values at the screens precision and times in IST with the offset', () => {
    expect([displayNum(209.61819090454773), displayNum(9116.787106446776), displayNum(12.3456), displayNum(0.123456)]).toEqual(['209.6', '9117', '12.35', '0.123']);
    const t = Date.parse('2026-12-01T11:15:00Z');
    expect(csv([{ name: 'EQ-AHU-01.FilterDP', points: [{ t: t / 1000, v: 209.618 }] }], [t], 'avg', 'Asia/Kolkata'))
      .toBe('time_plant,time_epoch,EQ-AHU-01.FilterDP (avg)\n2026-12-01T16:45:00+05:30,1796123700,209.6\n');
  });
});

// January check J-7: tag names with one dot on every screen, and no "running" for a machine that never sent a value.
describe('tag names and machine state as people read them', () => {
  it('shows a stored "EQ-TPR-01..MainForce" as EQ-TPR-01.MainForce and its own part as MainForce', () => {
    expect(tagLabel('EQ-TPR-01..MainForce')).toBe('EQ-TPR-01.MainForce');
    expect(tagLabel('PUMP-07.Flow')).toBe('PUMP-07.Flow');
    expect(tagShort('EQ-AFS-21..FillVolume')).toBe('FillVolume');
    expect(tagShort('PUMP-07.Flow')).toBe('Flow');
  });
  it('says "no data" when no tag of the machine has a value, not "running"', () => {
    const tag = (name: string, value: number | null, role = '') => ({ id: 1, name, unit: '', value, text: null, quality: null, ageS: null, scanMs: 1000,
      alertLo: null, alertHi: null, actionLo: null, actionHi: null, alarm: null, role, kind: 'source', description: '', spark: [] }) as LiveTag;
    expect(machineState('blender', [tag('EQ-BLD-01..Speed', null), tag('EQ-BLD-01..Running', null, 'run')], 'EQ-BLD-01')).toBe('no data');
    expect(machineState('blender', [tag('EQ-BLD-01..Speed', 12), tag('EQ-BLD-01..Running', 1, 'run')], 'EQ-BLD-01')).toBe('running');
    expect(machineState('press', [tag('EQ-TPR-01..State', 2)], 'EQ-TPR-01')).toBe('fault');
  });
});
