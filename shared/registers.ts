// Modbus register map (CSV from the PLC's documentation): address,name,type,scale,unit,function,description.
// Same rules as edge/modbus.py: read functions 3/4 only, known types, unique names.

export interface RegisterEntry { address: number; name: string; type: string; scale: number; unit: string; function: number; description: string }
export const REGISTER_TYPES = ['int16', 'uint16', 'int32', 'uint32', 'float32', 'bool'];

function splitCsv(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (q) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c;
    } else if (c === '"') q = true;
    else if (c === ',') { out.push(cur); cur = ''; } else cur += c;
  }
  out.push(cur);
  return out.map((s) => s.trim());
}

export function parseRegisterMap(text: string): RegisterEntry[] {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) throw new Error('Register map: a header row and at least one register.');
  const head = splitCsv(lines[0]!).map((h) => h.toLowerCase());
  for (const need of ['address', 'name', 'type']) if (!head.includes(need)) throw new Error(`Register map: column "${need}" is missing.`);
  const col = (row: string[], name: string) => (head.indexOf(name) >= 0 ? row[head.indexOf(name)] ?? '' : '');
  const out: RegisterEntry[] = [];
  lines.slice(1).forEach((l, i) => {
    const r = splitCsv(l);
    const n = i + 2;
    const address = Number(col(r, 'address'));
    const name = col(r, 'name');
    const type = col(r, 'type');
    const fn = Number(col(r, 'function') || 3);
    const scale = Number(col(r, 'scale') || 1);
    if (!Number.isInteger(address) || address < 0 || address > 65535) throw new Error(`Register map row ${n}: address 0-65535.`);
    if (!/^[A-Za-z0-9_.-]{1,60}$/.test(name)) throw new Error(`Register map row ${n}: name (letters, digits, _ . -).`);
    if (!REGISTER_TYPES.includes(type)) throw new Error(`Register map row ${n}: type one of ${REGISTER_TYPES.join(', ')}.`);
    if (fn !== 3 && fn !== 4) throw new Error(`Register map row ${n}: function 3 or 4 (read only).`);
    if (!Number.isFinite(scale) || scale === 0) throw new Error(`Register map row ${n}: scale must be a number, not 0.`);
    out.push({ address, name, type, scale, unit: col(r, 'unit'), function: fn, description: col(r, 'description') });
  });
  const names = out.map((e) => e.name);
  if (new Set(names).size !== names.length) throw new Error('Register map: names must be unique.');
  return out;
}
