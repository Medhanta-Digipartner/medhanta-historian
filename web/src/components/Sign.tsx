import { useState } from 'react';
import { post } from '../api.js';

// E-signature (Part 11): the person sees what they sign and its meaning, writes a reason, then signs in again at
// Medhanta core (prompt=login). The browser comes back to /#signed=<id>; App shows the outcome.
export function SignDialog({ action, payload, title, onClose }: { action: string; payload: unknown; title: string; onClose: () => void }) {
  const [reason, setReason] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true); setErr(null);
    try {
      const r = await post<{ url: string; meaning: string; summary: string }>('/api/sign', { action, payload, reason });
      sessionStorage.setItem('historian.return', window.location.hash || '#/');
      window.location.href = r.url;
    } catch (e) { setErr((e as Error).message); setBusy(false); }
  };
  return (
    <div className="overlay" onClick={onClose}>
      <div className="card dialog" onClick={(e) => e.stopPropagation()}>
        <h2>E-signature</h2>
        <div className="signbox"><p><b>{title}</b></p><p className="muted small">You will sign in again to confirm it is you. Your name, the time, the meaning and your reason are kept with the record.</p></div>
        <label>Reason<textarea value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Why you sign this" /></label>
        {err && <p className="error">{err}</p>}
        <div className="actions"><button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={busy || reason.trim().length < 3} onClick={go}>Sign in again and sign</button></div>
      </div>
    </div>
  );
}
