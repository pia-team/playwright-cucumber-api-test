/**
 * Aşama 4: named credential identities (`the API request uses credential "X"`).
 * The BE writes only the names the run's features reference into the runtime credentials file (v2 `profiles`).
 * Token values are cached per name inside this worker and never logged.
 */
import { loadRuntimeProfiles, type RuntimeCredentialType, type RuntimeProfile } from './runtimeCredentials';
import { acquireKeycloakTokenFromSecrets, acquireTokenFromCurlSecrets } from './tokenCurlAuth';

export type ProfileAuthMode = 'BEARER' | 'KEYCLOAK' | 'BASIC' | 'API_KEY';

/** Renew this long before the BE-reported expiry. */
const EXPIRY_SKEW_MS = 30_000;

type CachedToken = { token: string; expiresAtMs: number | null };

const tokenCache = new Map<string, CachedToken>();
const inflight = new Map<string, Promise<string>>();

export function resetCredentialProfileCacheForTests(): void {
  tokenCache.clear();
  inflight.clear();
}

export function credentialNotProvidedError(name: string): Error {
  return new Error(
    `Credential "${name}" was not provided to this run. Create a Credential Profile with that name `
      + 'for the environment and run again. The request was not sent.',
  );
}

/** Case-insensitive lookup; returns the canonical name with the profile. */
export function getRuntimeProfile(name: string): { name: string; profile: RuntimeProfile } | null {
  const wanted = (name || '').trim();
  if (!wanted) return null;
  const profiles = loadRuntimeProfiles();
  if (profiles[wanted]) return { name: wanted, profile: profiles[wanted] };
  const lower = wanted.toLowerCase();
  for (const [key, profile] of Object.entries(profiles)) {
    if (key.toLowerCase() === lower) return { name: key, profile };
  }
  return null;
}

export function authModeForProfileType(type: RuntimeCredentialType): ProfileAuthMode | null {
  switch (type) {
    case 'BEARER_TOKEN':
    case 'TOKEN_CURL':
      return 'BEARER';
    case 'KEYCLOAK':
      return 'KEYCLOAK';
    case 'BASIC_AUTH':
      return 'BASIC';
    case 'API_KEY':
      return 'API_KEY';
    default:
      return null;
  }
}

function parseExpiry(value: string | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function fresh(entry: CachedToken | undefined, now: number): boolean {
  if (!entry || !entry.token) return false;
  return entry.expiresAtMs == null || entry.expiresAtMs - EXPIRY_SKEW_MS > now;
}

async function acquire(profile: RuntimeProfile): Promise<string> {
  const secrets = profile.secrets || {};
  if (profile.type === 'TOKEN_CURL') return acquireTokenFromCurlSecrets(secrets);
  if (profile.type === 'KEYCLOAK') return acquireKeycloakTokenFromSecrets(secrets);
  throw new Error(`Credential type ${profile.type} cannot acquire a token.`);
}

/**
 * Bearer token for a named identity.
 * BEARER_TOKEN: the stored token (never refreshed).
 * TOKEN_CURL / KEYCLOAK: BE token while valid, then renewed from the profile secrets (single-flight per name).
 * `forceRefresh` drops the cached token (unexpected 401 recovery).
 */
export async function tokenForProfile(
  name: string,
  profile: RuntimeProfile,
  options?: { forceRefresh?: boolean; now?: number },
): Promise<string> {
  const key = name.toLowerCase();
  if (profile.type === 'BEARER_TOKEN') {
    const token = (profile.secrets?.token || profile.token || '').trim();
    if (!token) throw new Error(`Credential "${name}" has no token. The request was not sent.`);
    return token;
  }
  const now = options?.now ?? Date.now();
  if (options?.forceRefresh) {
    tokenCache.set(key, { token: '', expiresAtMs: null });
  } else {
    if (!tokenCache.has(key) && profile.token) {
      tokenCache.set(key, { token: profile.token, expiresAtMs: parseExpiry(profile.expiresAt) });
    }
    const cached = tokenCache.get(key);
    if (fresh(cached, now)) return cached!.token;
  }
  const running = inflight.get(key);
  if (running) return running;
  const pending = acquire(profile)
    .then((token) => {
      // Renewed tokens carry no expiry from the endpoint here; keep until a 401 forces renewal.
      tokenCache.set(key, { token, expiresAtMs: null });
      return token;
    })
    .finally(() => inflight.delete(key));
  inflight.set(key, pending);
  return pending;
}

/** True when an unexpected 401 for this name may renew the token (only token-issuing types). */
export function profileCanRenew(name: string): boolean {
  const found = getRuntimeProfile(name);
  return !!found && (found.profile.type === 'TOKEN_CURL' || found.profile.type === 'KEYCLOAK');
}
