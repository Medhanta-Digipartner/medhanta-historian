// Live machine drawings ("mimics"): a simple picture of the machine with its live values on it.
// Colours: green inside limits, amber past an alert limit, red past an action limit, grey when the value is bad or old.
// Moving parts move with the real speed (turret, fan, pump shaft), and stop when the machine stops.
import type { ReactNode } from 'react';
import { num, tagValue, limitState, short, tagLabel } from '../fmt.js';
import { kindOf } from '../kind.js';

export interface LiveTag {
  id: number; name: string; unit: string; value: number | null; text: string | null; quality: number | null; ageS: number | null; scanMs: number;
  alertLo: number | null; alertHi: number | null; actionLo: number | null; actionHi: number | null; alarm: string | null; role: string; kind: string; dataType?: string;
  description: string; spark: [number, number][]; connState?: string | null;
}
export type Values = Record<string, LiveTag>;

export const byShort = (tags: LiveTag[]): Values => Object.fromEntries(tags.map((t) => [short(t.name), t]));

const STALE_CALC_S = 300;
// A source value is "old" only when its connection is down: OPC UA and Sparkplug send changes only, so a steady value
// can be minutes old and still true. A calculated tag is old when it has not been computed for 5 minutes.
export function stateOf(t?: LiveTag) {
  if (!t || t.value == null || t.quality === 2) return 'bad';
  if (t.kind === 'calc' ? (t.ageS ?? 0) > STALE_CALC_S : t.connState != null && t.connState !== 'connected') return 'stale';
  const s = limitState(t.value, t);
  return s === 'none' ? 'plain' : s;
}
const FILL: Record<string, string> = { ok: '#17803d', plain: '#2b2b2b', alert: '#b7791f', action: '#c0352b', bad: '#9aa1ab', stale: '#9aa1ab' };
const BG: Record<string, string> = { ok: '#e4f5ea', plain: '#ffffff', alert: '#fff6d6', action: '#fdebe9', bad: '#eef0f3', stale: '#eef0f3' };

/** A value label on the drawing: name, value + unit, coloured by state. */
function Val({ x, y, t, label, w = 118, onPick }: { x: number; y: number; t?: LiveTag; label: string; w?: number; onPick?: (t: LiveTag) => void }) {
  const s = stateOf(t);
  const v = t ? (t.value == null ? '?' : tagValue(t)) : '-';
  return (
    <g transform={`translate(${x},${y})`} className="mimic-val" onClick={() => t && onPick?.(t)} style={{ cursor: t ? 'pointer' : 'default' }}>
      <rect width={w} height={40} rx={8} fill={BG[s]} stroke={s === 'plain' ? '#d9d3ce' : FILL[s]} strokeWidth={s === 'action' ? 2 : 1} />
      <text x={8} y={14} fontSize={10.5} fill="#666b73">{label}</text>
      <text x={8} y={32} fontSize={15} fontWeight={700} fill={FILL[s]}>{v}<tspan fontSize={10.5} fontWeight={500} fill="#666b73"> {t?.unit ?? ''}</tspan></text>
      {(s === 'action' || s === 'alert') && <circle cx={w - 10} cy={10} r={4} fill={FILL[s]} className="blink" />}
      <title>{t ? `${tagLabel(t.name)}${t.description ? ` - ${t.description}` : ''}${s === 'stale' ? ' (no new value)' : ''}` : label}</title>
    </g>
  );
}

function Frame({ children, title, state }: { children: ReactNode; title: string; state: string }) {
  return (
    <svg viewBox="0 0 900 470" className="mimic" role="img" aria-label={title}>
      <defs>
        <linearGradient id="steel" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stopColor="#f3f4f6" /><stop offset="1" stopColor="#cfd4da" /></linearGradient>
        <linearGradient id="steelH" x1="0" x2="1" y1="0" y2="0"><stop offset="0" stopColor="#d6dbe1" /><stop offset=".5" stopColor="#f5f6f8" /><stop offset="1" stopColor="#c9ced5" /></linearGradient>
        <linearGradient id="brand" x1="0" x2="1"><stop offset="0" stopColor="#dd1a10" /><stop offset=".55" stopColor="#f4511e" /><stop offset="1" stopColor="#f7941d" /></linearGradient>
        <pattern id="hatch" width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="8" stroke="#e3ded9" strokeWidth="3" /></pattern>
        <marker id="arrow" markerWidth="10" markerHeight="10" refX="8" refY="5" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="#1f63b8" /></marker>
      </defs>
      <rect width="900" height="470" fill="#fbfaf9" rx="14" />
      <rect x="0" y="440" width="900" height="30" fill="url(#hatch)" />
      <text x="20" y="30" fontSize="15" fontWeight="700" fill="#2b2b2b">{title}</text>
      <g transform="translate(760,14)"><rect width="120" height="26" rx="13" fill={state === 'running' ? '#e4f5ea' : state === 'fault' ? '#fdebe9' : '#eef0f3'} />
        <circle cx="16" cy="13" r="5" fill={state === 'running' ? '#17803d' : state === 'fault' ? '#c0352b' : '#9aa1ab'} className={state === 'running' ? 'pulse' : ''} />
        <text x="28" y="17.5" fontSize="12" fontWeight="650" fill="#2b2b2b">{state.toUpperCase()}</text></g>
      {children}
    </svg>
  );
}

// ----------------------------------------------------------------------------------------------- tablet press
export function PressMimic({ v, onPick, batch, fallback }: { v: Values; onPick?: (t: LiveTag) => void; batch?: { batchNo: string; product: string } | null; fallback?: string }) {
  const speed = v.TurretSpeed?.value ?? 0;
  const st = v.State?.value;
  const state = st === 1 ? 'running' : st === 2 ? 'fault' : st === 3 ? 'changeover' : st === 0 ? 'idle' : fallback ?? 'idle';   // no State tag: the Now card's state
  const rot = speed > 0.5 ? `${(60 / speed).toFixed(2)}s` : '0s';
  const stations = Array.from({ length: 18 }, (_, i) => i);
  return (
    <Frame title="Rotary tablet press" state={state}>
      {/* hopper + feed frame */}
      <path d="M330 70 L450 70 L420 140 L360 140 Z" fill="url(#steel)" stroke="#9aa1ab" />
      <rect x="372" y="140" width="36" height="40" fill="url(#steelH)" stroke="#9aa1ab" />
      <text x="390" y="62" textAnchor="middle" fontSize="11" fill="#666b73">Hopper / feeder</text>
      {/* turret */}
      <g transform="translate(390,280)">
        <ellipse rx="190" ry="58" cy="58" fill="#e7e9ec" stroke="#b9c0c8" />
        <rect x="-190" y="-10" width="380" height="68" fill="url(#steelH)" stroke="#b9c0c8" />
        <ellipse rx="190" ry="58" cy="-10" fill="url(#steel)" stroke="#9aa1ab" />
        {/* punches go round the turret: a rotating ring, squashed into perspective */}
        <g transform="translate(0,-10) scale(1,0.29)">
          <g className="spin" style={{ animationDuration: rot, animationPlayState: speed > 0.5 ? 'running' : 'paused' }}>
            {stations.map((i) => {
              const a = (i / stations.length) * 360;
              return <rect key={i} x={150} y={-9} width={26} height={18} rx={5} fill="#8b939c" transform={`rotate(${a})`} />;
            })}
          </g>
        </g>
        <circle r="18" cy="-10" fill="url(#brand)" />
      </g>
      {/* compression rollers */}
      <circle cx="240" cy="200" r="24" fill="url(#steel)" stroke="#9aa1ab" /><text x="240" y="204" textAnchor="middle" fontSize="10" fill="#666b73">pre</text>
      <circle cx="545" cy="196" r="30" fill="url(#steel)" stroke="#9aa1ab" /><text x="545" y="200" textAnchor="middle" fontSize="10" fill="#666b73">main</text>
      {/* discharge chute */}
      <path d="M560 300 L700 330 L700 350 L560 322 Z" fill="url(#steelH)" stroke="#9aa1ab" />
      {speed > 0.5 && [0, 1, 2].map((i) => <ellipse key={i} cx="600" cy="318" rx="7" ry="3.5" fill="#fff" stroke="#9aa1ab" className="tablet" style={{ animationDelay: `${i * 0.35}s` }} />)}
      <Val x={130} y={140} t={v.PreForce} label="Pre-compression" onPick={onPick} />
      <Val x={600} y={150} t={v.MainForce} label="Main compression" onPick={onPick} />
      <Val x={600} y={210} t={v.EjectionForce} label="Ejection force" onPick={onPick} />
      <Val x={470} y={84} t={v.FillDepth} label="Fill depth" onPick={onPick} />
      <Val x={180} y={84} t={v.TabletWeight} label="Tablet weight" onPick={onPick} />
      <Val x={40} y={360} t={v.TurretSpeed} label="Turret speed" onPick={onPick} />
      <Val x={168} y={386} t={v.MotorCurrent} label="Motor current" onPick={onPick} />
      <Val x={712} y={300} t={v.Output} label="Output" w={150} onPick={onPick} />
      <Val x={712} y={346} t={v.GoodCount} label="Good tablets" w={150} onPick={onPick} />
      <Val x={712} y={392} t={v.RejectCount} label="Rejected" w={150} onPick={onPick} />
      {v.RejectRate_pct && <Val x={560} y={392} t={v.RejectRate_pct} label="Reject rate (calc)" w={140} onPick={onPick} />}
      <g transform="translate(20,44)"><text fontSize="12" fill="#666b73">Batch <tspan fontWeight="700" fill="#2b2b2b">{batch?.batchNo || v.BatchId?.text || (state === 'changeover' ? 'none (changeover)' : '-')}</tspan>
        {'  '}Product <tspan fontWeight="700" fill="#2b2b2b">{batch?.product ?? v.Product?.text ?? '-'}</tspan></text></g>
    </Frame>
  );
}

// ----------------------------------------------------------------------------------------------- air handling unit
export function AhuMimic({ v, onPick }: { v: Values; onPick?: (t: LiveTag) => void }) {
  const fan = v.FanSpeed?.value ?? 0;
  const running = (v.FanRunning?.value ?? 0) >= 0.5;
  const load = Math.max(0, Math.min(100, v.FilterLoad_pct?.value ?? (((v.FilterDP?.value ?? 140) - 140) / 310) * 100));
  const flowDur = fan > 1 ? `${(120 / fan).toFixed(2)}s` : '0s';
  return (
    <Frame title="Air handling unit and clean room" state={running ? 'running' : 'idle'}>
      {/* casing */}
      <rect x="40" y="120" width="520" height="150" rx="10" fill="url(#steel)" stroke="#9aa1ab" />
      <text x="56" y="112" fontSize="11" fill="#666b73">Outside / return air</text>
      <path d="M10 195 L40 195" stroke="#1f63b8" strokeWidth="3" markerEnd="url(#arrow)" />
      {/* filter with load fill */}
      <g transform="translate(90,135)">
        <rect width="60" height="120" fill="#fff" stroke="#9aa1ab" />
        <rect y={120 - (load / 100) * 120} width="60" height={(load / 100) * 120} fill={load > 70 ? '#f6c9c4' : load > 40 ? '#ffe7a3' : '#d8efe0'} />
        {Array.from({ length: 9 }, (_, i) => <line key={i} x1={6 + i * 6} y1="4" x2={6 + i * 6} y2="116" stroke="#c3c9d0" />)}
        <text x="30" y="-6" textAnchor="middle" fontSize="11" fill="#666b73">Filter {Math.round(load)} %</text>
      </g>
      {/* fan */}
      <g transform="translate(270,195)">
        <circle r="52" fill="#fff" stroke="#9aa1ab" />
        <g className="spin" style={{ animationDuration: flowDur, animationPlayState: running && fan > 1 ? 'running' : 'paused' }}>
          {[0, 72, 144, 216, 288].map((a) => <path key={a} d="M0 0 C 12 -10, 30 -14, 44 -6 C 30 0, 14 4, 0 0 Z" fill="url(#brand)" transform={`rotate(${a})`} />)}
        </g>
        <circle r="7" fill="#5f5f5f" />
        <text y="70" textAnchor="middle" fontSize="11" fill="#666b73">Supply fan</text>
      </g>
      {/* coil */}
      <g transform="translate(380,140)">
        <rect width="50" height="110" fill="#eaf2fb" stroke="#9aa1ab" />
        {Array.from({ length: 7 }, (_, i) => <path key={i} d={`M5 ${10 + i * 14} q 10 -6 20 0 t 20 0`} stroke="#1f63b8" fill="none" />)}
        <text x="25" y="-6" textAnchor="middle" fontSize="11" fill="#666b73">Coil</text>
      </g>
      {/* duct to room */}
      <path d="M560 180 L640 180 L640 110 L700 110" fill="none" stroke="#b9c0c8" strokeWidth="28" strokeLinejoin="round" />
      <path d="M560 180 L640 180 L640 110 L700 110" fill="none" stroke="#1f63b8" strokeWidth="3" strokeDasharray="10 12" className="flow"
        style={{ animationDuration: flowDur, animationPlayState: running && fan > 1 ? 'running' : 'paused' }} />
      {/* room */}
      <rect x="690" y="90" width="190" height="300" rx="8" fill="#ffffff" stroke="#5f5f5f" strokeWidth="2" />
      <text x="785" y="84" textAnchor="middle" fontSize="12" fontWeight="650" fill="#2b2b2b">Compression suite (Grade D)</text>
      <rect x="690" y="330" width="10" height="50" fill="#5f5f5f" /><text x="706" y="378" fontSize="10" fill="#666b73">door</text>
      <Val x={140} y={292} t={v.FilterDP} label="Filter dP" onPick={onPick} />
      <Val x={270} y={292} t={v.FanSpeed} label="Fan speed" onPick={onPick} />
      <Val x={400} y={292} t={v.Airflow} label="Airflow" onPick={onPick} />
      <Val x={400} y={60} t={v.SupplyTemp} label="Supply air temp" onPick={onPick} />
      <Val x={726} y={130} t={v.RoomDP} label="Room dP" onPick={onPick} />
      <Val x={726} y={178} t={v.RoomTemp} label="Room temp" onPick={onPick} />
      <Val x={726} y={226} t={v.RoomRH} label="Room RH" onPick={onPick} />
      <Val x={726} y={274} t={v.Particles05} label="Particles >=0.5 um" onPick={onPick} />
      <Val x={560} y={392} t={v.Particles5} label="Particles >=5 um" onPick={onPick} />
    </Frame>
  );
}

// ----------------------------------------------------------------------------------------------- pump
export function PumpMimic({ v, onPick }: { v: Values; onPick?: (t: LiveTag) => void }) {
  const running = (v.Running?.value ?? 0) >= 0.5;
  const vib = v.VibRMS?.value ?? 0;
  const zoneMax = 11.2;
  const zones = [[0, 2.8, '#d8efe0'], [2.8, 4.5, '#fff1c2'], [4.5, 7.1, '#ffd9b8'], [7.1, zoneMax, '#f6c9c4']] as const;
  const shake = running && vib > 4.5 ? 'shake-hard' : running && vib > 2.8 ? 'shake' : '';
  return (
    <Frame title="Purified water loop pump" state={running ? 'running' : 'idle'}>
      {/* pipes */}
      <path d="M40 330 L300 330" stroke="#b9c0c8" strokeWidth="26" /><path d="M40 330 L300 330" stroke="#1f63b8" strokeWidth="3" strokeDasharray="10 12" className="flow" style={{ animationPlayState: running ? 'running' : 'paused' }} />
      <path d="M390 250 L390 120 L860 120" fill="none" stroke="#b9c0c8" strokeWidth="26" strokeLinejoin="round" />
      <path d="M390 250 L390 120 L860 120" fill="none" stroke="#1f63b8" strokeWidth="3" strokeDasharray="10 12" className="flow" style={{ animationPlayState: running ? 'running' : 'paused' }} />
      <text x="50" y="364" fontSize="11" fill="#666b73">Suction (from tank)</text><text x="700" y="100" fontSize="11" fill="#666b73">Discharge (to loop)</text>
      <g className={shake}>
        {/* pump casing (volute) */}
        <circle cx="390" cy="320" r="70" fill="url(#steel)" stroke="#9aa1ab" />
        <g transform="translate(390,320)"><g className="spin" style={{ animationDuration: '0.6s', animationPlayState: running ? 'running' : 'paused' }}>
          {[0, 60, 120, 180, 240, 300].map((a) => <path key={a} d="M0 0 C 10 -8, 26 -12, 44 -4" stroke="#5f5f5f" strokeWidth="5" fill="none" transform={`rotate(${a})`} />)}
        </g><circle r="9" fill="#5f5f5f" /></g>
        {/* coupling + motor */}
        <rect x="460" y="306" width="50" height="28" fill="#5f5f5f" />
        <rect x="510" y="262" width="210" height="116" rx="12" fill="url(#brand)" />
        {Array.from({ length: 8 }, (_, i) => <line key={i} x1={530 + i * 24} y1="270" x2={530 + i * 24} y2="370" stroke="#ffffff55" strokeWidth="5" />)}
        <text x="615" y="398" textAnchor="middle" fontSize="11" fill="#666b73">Motor</text>
        <circle cx="490" cy="300" r="9" fill="#fff" stroke="#c0352b" strokeWidth="2" /><text x="490" y="290" textAnchor="middle" fontSize="9" fill="#666b73">bearing</text>
      </g>
      <rect x="300" y="400" width="440" height="20" fill="#d6dbe1" />
      {/* vibration meter (ISO 10816 zones) */}
      <g transform="translate(40,90)">
        <text fontSize="11" fill="#666b73">Vibration (ISO 10816 zones A-D)</text>
        {zones.map(([a, b, c]) => <rect key={a} x={(a / zoneMax) * 280} y={8} width={((b - a) / zoneMax) * 280} height={18} fill={c} />)}
        <rect x={0} y={8} width={280} height={18} fill="none" stroke="#9aa1ab" />
        <path d={`M${Math.min(vib, zoneMax) / zoneMax * 280} 30 l-6 9 h12 z`} fill="#2b2b2b" />
        {['A', 'B', 'C', 'D'].map((z, i) => <text key={z} x={([1.4, 3.65, 5.8, 9.1][i]! / zoneMax) * 280} y={21} fontSize={10} textAnchor="middle" fill="#5f5f5f">{z}</text>)}
      </g>
      <Val x={40} y={140} t={v.VibRMS} label="Vibration RMS" onPick={onPick} />
      <Val x={168} y={140} t={v.VibPeak} label="Vibration peak" onPick={onPick} />
      <Val x={420} y={200} t={v.BearingTemp} label="Bearing temp" onPick={onPick} />
      <Val x={560} y={196} t={v.MotorCurrent} label="Motor current" onPick={onPick} />
      <Val x={110} y={250} t={v.SuctionPressure} label="Suction pressure" onPick={onPick} />
      <Val x={420} y={60} t={v.DischargePressure} label="Discharge pressure" onPick={onPick} />
      <Val x={560} y={60} t={v.Flow} label="Flow" onPick={onPick} />
      <Val x={740} y={300} t={v.Speed} label="Speed" onPick={onPick} />
      {v.HydraulicPower_kW && <Val x={740} y={346} t={v.HydraulicPower_kW} label="Hydraulic power (calc)" w={140} onPick={onPick} />}
    </Frame>
  );
}

/** Any other machine: its tags as a neat grid around a machine block. */
export function GenericMimic({ tags, title, onPick, state }: { tags: LiveTag[]; title: string; onPick?: (t: LiveTag) => void; state?: string }) {
  const num_ = tags.filter((t) => t.text == null).slice(0, 16);
  const run = tags.find((t) => t.role === 'run');
  return (
    <Frame title={title} state={state ?? (run ? ((run.value ?? 0) >= 0.5 ? 'running' : 'idle') : 'running')}>
      <rect x="330" y="150" width="240" height="170" rx="16" fill="url(#steel)" stroke="#9aa1ab" />
      <rect x="330" y="150" width="240" height="10" rx="5" fill="url(#brand)" />
      {num_.map((t, i) => <Val key={t.id} x={i % 2 ? 610 : 160} y={70 + Math.floor(i / 2) * 46} t={t} label={short(t.name)} w={140} onPick={onPick} />)}
    </Frame>
  );
}

// `state`: the machine's state as the Now card shows it (running / idle ...), for drawings without their own state tag.
export function Mimic({ type, code, tags, title, onPick, batch, state }: { type: string | null; code?: string; tags: LiveTag[]; title: string; onPick?: (t: LiveTag) => void; batch?: { batchNo: string; product: string } | null; state?: string }) {
  const v = byShort(tags);
  const k = kindOf(type, code);
  if (k === 'press' && v.MainForce) return <PressMimic v={v} onPick={onPick} batch={batch} fallback={state} />;
  if (k === 'ahu' && v.RoomDP) return <AhuMimic v={v} onPick={onPick} />;
  if (k === 'pump' && v.VibRMS) return <PumpMimic v={v} onPick={onPick} />;
  return <GenericMimic tags={tags} title={title} onPick={onPick} state={state} />;
}
