// The one place that talks to the auth, media and notifications services.
// The access token stays in memory; the rotating refresh token is kept in localStorage so a reload stays signed in.
// Any script running on this origin can read it: keep third-party scripts off the portal.

export const AUTH_URL = process.env.NEXT_PUBLIC_AUTH_URL ?? 'http://localhost:8101/api';
export const MEDIA_URL = process.env.NEXT_PUBLIC_MEDIA_URL ?? 'http://localhost:8102/api';
export const NOTIFICATIONS_URL = process.env.NEXT_PUBLIC_NOTIFICATIONS_URL ?? 'http://localhost:8103/api';

export type User = { id: string; name: string; email: string; roles: string[]; email_verified: boolean; two_factor: boolean };
export type Tokens = { access_token: string; refresh_token: string; expires_in: number };

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly errors: Record<string, string[]> = {},
    readonly twoFactorRequired = false,
  ) {
    super(message);
  }
}

const REFRESH_KEY = 'refresh_token';
let access: { token: string; expires: number } | null = null;

export function signedIn(): boolean {
  return window.localStorage.getItem(REFRESH_KEY) !== null;
}

export function keep(tokens: Tokens): void {
  access = { token: tokens.access_token, expires: Date.now() + (tokens.expires_in - 30) * 1000 };
  window.localStorage.setItem(REFRESH_KEY, tokens.refresh_token);
}

export function forget(): void {
  access = null;
  window.localStorage.removeItem(REFRESH_KEY);
}

type Options = { method?: string; body?: unknown; token?: string | null };

async function send(url: string, { method = 'GET', body, token }: Options): Promise<Response> {
  const headers = new Headers({ Accept: 'application/json' });
  const form = body instanceof FormData;
  if (body !== undefined && !form) headers.set('Content-Type', 'application/json');
  if (token) headers.set('Authorization', `Bearer ${token}`);
  try {
    return await fetch(url, { method, headers, body: body === undefined ? undefined : form ? body : JSON.stringify(body) });
  } catch {
    throw new ApiError('The service could not be reached. Is it running?', 0);
  }
}

async function fail(response: Response): Promise<never> {
  const body = await response.json().catch(() => null);
  throw new ApiError(body?.message ?? `Request failed (${response.status})`, response.status, body?.errors ?? {}, body?.two_factor_required === true);
}

/** A call that needs no sign-in (register, login, password reset…). */
export async function guest<T>(path: string, body: unknown): Promise<T> {
  const response = await send(`${AUTH_URL}${path}`, { method: 'POST', body });
  return response.ok ? ((await response.json()) as T) : fail(response);
}

// A refresh token works once, and using one twice signs the session out. Tabs therefore take turns.
async function refresh(): Promise<string | null> {
  return navigator.locks.request('platform-refresh', async () => {
    if (access && access.expires > Date.now()) return access.token;
    const token = window.localStorage.getItem(REFRESH_KEY);
    if (!token) return null;
    const response = await send(`${AUTH_URL}/auth/refresh`, { method: 'POST', body: { refresh_token: token } });
    if (response.status === 401) {
      forget();
      return null;
    }
    if (!response.ok) return fail(response);
    keep((await response.json()).data as Tokens);
    return access!.token;
  });
}

async function authorised(url: string, options: Options): Promise<Response> {
  const token = access && access.expires > Date.now() ? access.token : await refresh();
  if (!token) throw new ApiError('Unauthenticated.', 401);
  const response = await send(url, { ...options, token });
  if (response.status !== 401) return response;
  access = null;
  const again = await refresh();
  if (!again) throw new ApiError('Unauthenticated.', 401);
  return send(url, { ...options, token: again });
}

/** A signed-in call. Returns the response body, or undefined for "204 No Content". */
export async function call<T>(url: string, options: Options = {}): Promise<T> {
  const response = await authorised(url, options);
  if (!response.ok) return fail(response);
  return (response.status === 204 ? undefined : await response.json()) as T;
}

/** A private file as an object URL: <img> and <a> cannot send the Authorization header themselves. */
export async function fileUrl(url: string): Promise<string> {
  const response = await authorised(url, {});
  if (!response.ok) return fail(response);
  return URL.createObjectURL(await response.blob());
}
