// Which drawing and defaults fit a machine, from its master-data type or code (same rule as the server's simKind).
export type Kind = 'press' | 'ahu' | 'pump' | null;
export const kindOf = (type: string | null, code = ''): Kind =>
  /press|compress/i.test(type ?? '') || /CMP|PRESS/i.test(code) ? 'press'
    : /AHU|air handl/i.test(type ?? '') || /AHU/i.test(code) ? 'ahu'
    : /pump|water/i.test(type ?? '') || /PMP|PUMP|PWS/i.test(code) ? 'pump' : null;
