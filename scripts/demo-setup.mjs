// Sets up the simulated plant through the app's own API, the way a person would on the screens:
// machines from master data, one collector, three connections (OPC UA, Modbus, MQTT Sparkplug B), browse, import
// tags, tag roles, a few calculated tags and signed limits. Dev only (uses the dev sign-on stand-in).
//   node scripts/demo-setup.mjs http://127.0.0.1:8131 > data/collector.key
import { readFileSync } from 'node:fs';
import { signIn } from './devclient.mjs';

const log = (...a) => console.error(...a);

const eng = await signIn('admin.dev');
const qa = await signIn('qa.demo');

const equipment = await eng.api('GET', '/api/master/equipment');
const machines = {};
for (const e of equipment.filter((x) => ['PRESS-01', 'AHU-03', 'PUMP-07'].includes(x.code))) {
  if (!e.used) await eng.api('POST', '/api/machines', { itemId: e.itemId });
}
for (const m of await eng.api('GET', '/api/machines')) machines[m.code] = m.id;
log('machines', machines);

let collectors = await eng.api('GET', '/api/collectors');
let key = null;
if (!collectors.find((c) => c.name === 'edge-1')) {
  const c = await eng.api('POST', '/api/collectors', { name: 'edge-1' });
  key = c.key;
  collectors = await eng.api('GET', '/api/collectors');
}
const collectorId = collectors.find((c) => c.name === 'edge-1').id;

const want = [
  { name: 'Press OPC UA', kind: 'opcua', endpoint: 'opc.tcp://127.0.0.1:4840/medhanta/press', machineId: machines['PRESS-01'], settings: { publish_ms: 1000 } },
  { name: 'AHU-03 PLC (Modbus)', kind: 'modbus', endpoint: '127.0.0.1:15020', machineId: machines['AHU-03'],
    settings: { unit: 1, poll_ms: 2000, heartbeat: 'Heartbeat', register_csv: readFileSync(new URL('../sim/ahu_register_map.csv', import.meta.url), 'utf8') } },
  { name: 'Utilities Sparkplug', kind: 'mqtt', endpoint: '127.0.0.1:1883', machineId: machines['PUMP-07'], settings: { topic: 'spBv1.0/Utilities/#', format: 'sparkplug' } },
];
let conns = await eng.api('GET', '/api/connections');
for (const w of want) if (!conns.find((c) => c.name === w.name)) await eng.api('POST', '/api/connections', { collectorId, ...w });
conns = await eng.api('GET', '/api/connections');
if (key) console.log(key);
log('connections', conns.map((c) => `${c.id} ${c.name}`));
log('start the collector now if it is not running; waiting for browse results ...');

const scan = { 'Press OPC UA': 1000, 'AHU-03 PLC (Modbus)': 5000, 'Utilities Sparkplug': 2000 };
for (const c of conns) {
  if (c.tags > 0) continue;
  let res = null;
  for (let i = 0; i < 30 && !res; i++) {
    const { jobId } = await eng.api('POST', `/api/connections/${c.id}/browse`);
    for (let k = 0; k < 15; k++) {
      await new Promise((r) => setTimeout(r, 2000));
      const b = await eng.api('GET', `/api/browse/${jobId}`);
      if (b.done) { res = b; break; }
    }
    if (res && (res.error || !res.items.length)) { log(c.name, 'browse:', res.error ?? 'empty, retry'); res = null; await new Promise((r) => setTimeout(r, 5000)); }
  }
  if (!res) throw new Error(`browse failed for ${c.name}`);
  const items = res.items.filter((i) => !i.tag && i.name !== 'Heartbeat');
  const r = await eng.api('POST', '/api/tags/import', { connectionId: c.id, scanMs: scan[c.name], group: c.kind === 'opcua' ? 'Compression' : c.kind === 'modbus' ? 'HVAC' : 'Utilities',
    items: items.map((i) => ({ ref: i.ref, name: i.name, unit: i.unit, dataType: i.dataType, description: i.description })) });
  log(c.name, 'imported', r.created, 'tags');
}

const tags = Object.fromEntries((await eng.api('GET', '/api/tags')).map((t) => [t.name, t]));
const patch = async (name, body) => tags[name] && eng.api('PATCH', `/api/tags/${tags[name].id}`, { ...body, reason: 'Initial set-up of the simulated plant' });
// Roles feed batches (from the batch-id tag) and the OEE signals to RISE.
await patch('PRESS-01.BatchId', { role: 'batch_id' });
await patch('PRESS-01.Product', { role: 'product' });
await patch('PRESS-01.Running', { role: 'run' });
await patch('PRESS-01.TurretSpeed', { role: 'speed', deadband: 0.2 });
await patch('PRESS-01.GoodCount', { role: 'good_count' });
await patch('PRESS-01.RejectCount', { role: 'reject_count' });
await patch('PRESS-01.State', { role: 'state' });
await patch('PUMP-07.Running', { role: 'run' });
await patch('AHU-03.Particles05', { rawDays: 400 });
// Sparkplug metrics carry no unit: the engineer sets them once here.
const pumpUnits = { VibRMS: 'mm/s', VibPeak: 'mm/s', BearingTemp: 'degC', MotorCurrent: 'A', DischargePressure: 'bar', SuctionPressure: 'bar', Flow: 'm3/h', Speed: 'rpm' };
for (const [k, u] of Object.entries(pumpUnits)) if (tags[`PUMP-07.${k}`] && !tags[`PUMP-07.${k}`].unit) await patch(`PUMP-07.${k}`, { unit: u });

// Calculated tags (owner: "we will need")
const calcs = [
  { name: 'PRESS-01.RejectRate_pct', expression: 'if([PRESS-01.Output] > 0, 100 * rate([PRESS-01.RejectCount], 10) / (rate([PRESS-01.GoodCount], 10) + rate([PRESS-01.RejectCount], 10)), 0)', unit: '%', machineId: machines['PRESS-01'] },
  { name: 'PUMP-07.HydraulicPower_kW', expression: '([PUMP-07.DischargePressure] - [PUMP-07.SuctionPressure]) * 100 * [PUMP-07.Flow] / 3600', unit: 'kW', machineId: machines['PUMP-07'] },
  { name: 'PUMP-07.VibRMS_avg15', expression: 'avg([PUMP-07.VibRMS], 15)', unit: 'mm/s', machineId: machines['PUMP-07'] },
  { name: 'AHU-03.FilterLoad_pct', expression: 'clamp(100 * ([AHU-03.FilterDP] - 140) / (450 - 140), 0, 100)', unit: '%', machineId: machines['AHU-03'] },
];
for (const c of calcs) if (!tags[c.name]) await eng.api('POST', '/api/tags/calc', { ...c, description: 'Calculated', group: 'Calculated' });

// Signed limits (QA). Clean-room and utility limits as a site would set them; press limits from the recipe.
const limits = {
  'AHU-03.RoomDP': { actionLo: 10, alertLo: 12, alertHi: null, actionHi: null, delayS: 60 },
  'AHU-03.RoomRH': { actionLo: 30, alertLo: 35, alertHi: 55, actionHi: 60, delayS: 300 },
  'AHU-03.RoomTemp': { actionLo: 18, alertLo: 19, alertHi: 24, actionHi: 25, delayS: 300 },
  'AHU-03.Particles05': { alertLo: null, actionLo: null, alertHi: 20000, actionHi: 35200, delayS: 60 },
  'PUMP-07.VibRMS': { alertLo: null, actionLo: null, alertHi: 4.5, actionHi: 7.1, delayS: 120 },
  'PUMP-07.BearingTemp': { alertLo: null, actionLo: null, alertHi: 70, actionHi: 80, delayS: 120 },
  'PRESS-01.EjectionForce': { alertLo: null, actionLo: null, alertHi: 450, actionHi: 600, delayS: 120 },
};
for (const [name, l] of Object.entries(limits)) {
  const t = tags[name] ?? Object.fromEntries((await eng.api('GET', '/api/tags')).map((x) => [x.name, x]))[name];
  if (!t || t.limitVersion) continue;
  await qa.sign('limits.set', { tagId: t.id, ...l }, 'Initial limits for the simulated plant (dev)');
  log('limits signed', name);
}
log('done');
