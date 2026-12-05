import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { fakeSignOn, freshApp, type TestApp } from './helpers.js';
import { buildApp } from '../server/app.js';
import { serverNow, serverNowMs, setServerTime } from '../web/src/clock.js';

// Plant step 2: a simulated plant (MEDHANTA_SIMULATED=1) says so in health; the screens' "now" follows the server.
describe('health on a simulated plant', () => {
  let plain: TestApp, sim: FastifyInstance;
  beforeAll(async () => {
    plain = await freshApp();
    sim = await buildApp({ sql: plain.sql, signOn: fakeSignOn(), master: plain.master, webRoot: '/nonexistent', cookieSecure: false, simulated: true });
  });
  afterAll(async () => { await sim.close(); await plain.close(); });

  it('says simulated: true with the server time; a normal installation leaves simulated out', async () => {
    const s = (await sim.inject({ method: 'GET', url: '/api/health' })).json();
    expect(s).toMatchObject({ status: 'ok', simulated: true });
    expect(Number.isNaN(Date.parse(s.serverTime))).toBe(false);
    const p = (await plain.app.inject({ method: 'GET', url: '/api/health' })).json();
    expect(p.status).toBe('ok');
    expect(p).not.toHaveProperty('simulated');
    expect(Number.isNaN(Date.parse(p.serverTime))).toBe(false);
  });
});

describe('screen "now" follows the server clock', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('keeps the offset between the server time and the browser clock', () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-05T10:00:00Z') });
    setServerTime('2025-03-01T08:00:00Z');
    expect(serverNow().toISOString()).toBe('2025-03-01T08:00:00.000Z');
    vi.advanceTimersByTime(60_000);
    expect(new Date(serverNowMs()).toISOString()).toBe('2025-03-01T08:01:00.000Z');
  });

  it('ignores a missing or unreadable server time', () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-05T10:00:00Z') });
    setServerTime('2026-12-05T10:00:00Z');
    setServerTime(undefined);
    setServerTime('not a time');
    expect(serverNow().toISOString()).toBe('2026-12-05T10:00:00.000Z');
  });
});
