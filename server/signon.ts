import { createHash, randomBytes } from 'node:crypto';

// Sign-on through Medhanta core, OIDC code flow with PKCE (platform PL-01). No passwords here; who someone is and
// which historian permissions they hold come from core's token only. An e-signature re-authenticates with
// prompt=login (PL-05): the re-authenticated sub must be the signer.

export interface Identity {
  sub: string;            // core employee id
  login: string;
  name: string;
  permissions: string[];  // this product's permission codes in core's register (A10)
  refreshToken?: string;
  idToken?: string;
}

export interface SignOn {
  authUrl(o: { state: string; challenge: string; loginHint?: string; prompt?: 'login' }): string;
  exchange(code: string, verifier: string): Promise<Identity>;
  // Renews the tokens; throws when the person may no longer sign on (deactivated, locked, grant revoked).
  refresh(refreshToken: string): Promise<Identity>;
  // Where the browser goes after logout, so core's own session ends too (shared terminals).
  logoutUrl(idToken: string | null): string | null;
}

export const newVerifier = () => randomBytes(32).toString('base64url');
export const challengeOf = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');

export interface OidcSettings { issuer: string; clientId: string; clientSecret: string; redirectUri: string }

export function oidcSignOn(s: OidcSettings): SignOn {
  const basic = `Basic ${Buffer.from(`${encodeURIComponent(s.clientId)}:${encodeURIComponent(s.clientSecret)}`).toString('base64')}`;
  async function tokens(body: Record<string, string>): Promise<Identity> {
    const res = await fetch(`${s.issuer}/token`, {
      method: 'POST',
      headers: { authorization: basic, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(body),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`sign-on refused (${res.status})`);
    const t = (await res.json()) as { access_token: string; refresh_token?: string; id_token?: string };
    const me = await fetch(`${s.issuer}/me`, { headers: { authorization: `Bearer ${t.access_token}` }, signal: AbortSignal.timeout(10_000) });
    if (!me.ok) throw new Error(`sign-on refused (${me.status})`);
    const c = (await me.json()) as { sub: string; name?: string; preferred_username?: string; permissions?: string[] };
    // The ID token comes straight from core's token endpoint over TLS (OIDC Core 3.1.3.7): its claims are read as is.
    const id = t.id_token ? JSON.parse(Buffer.from(t.id_token.split('.')[1] ?? '', 'base64url').toString('utf8')) as { sub?: string } : {};
    if (id.sub !== undefined && id.sub !== c.sub) throw new Error('sign-on refused (token mismatch)');
    return { sub: c.sub, login: c.preferred_username ?? '', name: c.name ?? '', permissions: c.permissions ?? [],
      refreshToken: t.refresh_token, idToken: t.id_token };
  }
  return {
    authUrl: ({ state, challenge, loginHint, prompt }) => `${s.issuer}/auth?${new URLSearchParams({
      client_id: s.clientId, response_type: 'code', redirect_uri: s.redirectUri, scope: 'openid profile permissions', state,
      code_challenge: challenge, code_challenge_method: 'S256', ...(loginHint ? { login_hint: loginHint } : {}), ...(prompt ? { prompt, max_age: '0' } : {}),
    })}`,
    exchange: (code, verifier) => tokens({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: s.redirectUri }),
    refresh: (refreshToken) => tokens({ grant_type: 'refresh_token', refresh_token: refreshToken }),
    logoutUrl: (idToken) => `${s.issuer}/session/end${idToken ? `?${new URLSearchParams({ id_token_hint: idToken, client_id: s.clientId })}` : ''}`,
  };
}
