import qrcode from 'qrcode-generator';

// C7: a printable label for a machine: a QR code with <historian>/m/<master equipment id>. Scanning it opens the
// machine's live page after sign-in. The id is the master-data equipment id (the Logbook keys off the same id).
export function qrSvg(text: string, cell = 4) {
  const q = qrcode(0, 'M');
  q.addData(text);
  q.make();
  return q.createSvgTag({ cellSize: cell, margin: 2, scalable: true });
}

export function QrLabel({ itemId, code, name, onClose }: { itemId: string; code: string; name: string; onClose: () => void }) {
  const url = `${window.location.origin}/m/${itemId}`;
  const print = () => {
    const w = window.open('', '_blank', 'width=420,height=560');
    if (!w) return;
    w.document.write(`<!doctype html><title>${code}</title><body style="font-family:system-ui,sans-serif;text-align:center;padding:16px">
      <div style="width:240px;margin:auto">${qrSvg(url, 6)}</div><h2 style="margin:8px 0 2px">${code}</h2><div>${name.replace(/[<>&]/g, '')}</div>
      <div style="font-size:11px;color:#555;margin-top:6px">Scan: live trend and alarms (Medhanta Historian)</div></body>`);
    w.document.close();
    w.focus();
    w.print();
  };
  return <div className="overlay" onClick={onClose}><div className="card dialog" onClick={(e) => e.stopPropagation()} style={{ textAlign: 'center' }}>
    <h2>Label for {code}</h2>
    <div style={{ width: 220, margin: '0 auto' }} dangerouslySetInnerHTML={{ __html: qrSvg(url) }} />
    <p className="small"><b>{code}</b> {name}</p>
    <p className="muted small" style={{ wordBreak: 'break-all' }}>{url}</p>
    <p className="muted small">Stick it on the machine. A phone that scans it opens this machine's live page (sign-in needed). It carries only the equipment id.</p>
    <div className="actions"><button onClick={onClose}>Close</button><button className="primary" onClick={print}>Print</button></div>
  </div></div>;
}
