// Small fetch wrapper: JSON in and out, session cookie, readable problems.
export class ApiError extends Error {
  constructor(public status: number, public problems: string[]) { super(problems.join(' ') || `Error ${status}`); }
}

export async function api<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
  const r = await fetch(path, { method, credentials: 'same-origin',
    headers: method === 'GET' ? {} : { 'content-type': 'application/json' }, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}) });
  if (r.status === 401) { window.location.href = '/login'; throw new ApiError(401, ['Please sign in.']); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const p = (j as { problems?: string[]; error?: string }).problems ?? [
      ({ forbidden: 'You do not have the right for this.', connection_off: 'Connection is off.' } as Record<string, string>)[(j as { error?: string }).error ?? '']
      ?? (j as { message?: string }).message ?? `Error ${r.status}`];
    throw new ApiError(r.status, p);
  }
  return j as T;
}
export const get = <T,>(path: string) => api<T>('GET', path);
export const post = <T,>(path: string, body?: unknown) => api<T>('POST', path, body);
export const patch = <T,>(path: string, body?: unknown) => api<T>('PATCH', path, body);
