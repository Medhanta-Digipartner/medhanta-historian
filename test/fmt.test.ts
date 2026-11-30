import { describe, expect, it } from 'vitest';
import { when, whenSec } from '../web/src/fmt.js';

// One date style in every Medhanta product (round 1, 30 Nov 2026): day, month, year, 24 h, plant time with "IST".
describe('dates as people read them', () => {
  it('writes an instant as "30 Nov 2026, 22:30 IST"; raw readings with the seconds; September as "Sep"', () => {
    expect(when('2026-11-30T17:00:00Z')).toBe('30 Nov 2026, 22:30 IST');
    expect(whenSec('2026-11-30T17:00:15Z')).toBe('30 Nov 2026, 22:30:15 IST');
    expect(when('2026-09-01T03:30:00Z')).toBe('1 Sep 2026, 09:00 IST');
    expect(when(null)).toBe('-');
  });
});
