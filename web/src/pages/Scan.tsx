import { useEffect, useState } from 'react';
import { get } from '../api.js';

// C7: opened from a machine label (/m/<master equipment id>): goes to the machine's live page, or says it is not monitored.
export function Scan({ itemId }: { itemId: string }) {
  const [r, setR] = useState<{ machineId: number | null; equipment: { code: string; name: string } | null } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    get<typeof r>(`/api/machines/by-item/${itemId}`).then((x) => {
      if (x?.machineId) window.location.replace(`#/machine/${x.machineId}`); else setR(x);
    }).catch((e) => setErr(e.message));
  }, [itemId]);
  if (err) return <p className="error">{err}</p>;
  if (!r) return <p className="muted">Opening the machine ...</p>;
  return <div className="card"><h1>Not monitored here</h1>
    <p>{r.equipment ? <><b>{r.equipment.code}</b> {r.equipment.name} is in master data but has no connection in the Historian.</> : 'This label does not match any equipment in master data.'}</p>
    <p><a className="button" href="#/">Plant overview</a></p></div>;
}
