import { AuthHelper } from './authHelper';
import { envConfig } from '../config/env.config';
import { logger } from './logger';
import { hydrateRuntimeCredentialEnv } from './runtimeCredentials';
import { acquireTokenFromCurlCredential, isTokenCurlCredential } from './tokenCurlAuth';
import { credentialNotProvidedError, getRuntimeProfile, tokenForProfile } from './credentialProfiles';

export type RuntimeAuthMode = 'NONE' | 'BEARER' | 'KEYCLOAK' | 'BASIC' | 'API_KEY';

export type ResolvedRequestAuth = {
  headers: Record<string, string>;
  query: Record<string, string>;
};

export type ResolveAuthOptions = {
  /** Step-level Bearer token (wins over API_TOKEN / env profile). */
  bearerToken?: string;
  /** Header name from the feature. The value always comes from the credential profile. */
  apiKeyHeader?: string;
  /** Query name from the feature. The value always comes from the credential profile. */
  apiKeyQuery?: string;
  /** Named identity from `the API request uses credential "X"`; its values replace the default profile. */
  credentialName?: string;
};

const CONFIG_ERROR =
  'The request was not sent. Bind a Credential Profile and run again.';

/**
 * Strips repeated leading "Bearer " prefixes so the Authorization header has exactly one.
 * Does not log the token value.
 */
export function normalizeBearerToken(raw: string | undefined | null): string {
  let token = String(raw ?? '').trim();
  // Strip one or more leading "Bearer" labels (with or without following whitespace).
  while (/^bearer(\s+|$)/i.test(token)) {
    token = token.replace(/^bearer\s*/i, '').trim();
  }
  return token;
}

/**
 * Resolves auth for generic HTTP steps.
 * Precedence: step options (e.g. bearerToken) → runtime Credential Profile env / credentials file → legacy config.
 * Step auth mode NONE explicitly skips Authorization and profile auth headers.
 */
export async function resolveRequestAuth(
  mode: RuntimeAuthMode,
  options?: ResolveAuthOptions,
): Promise<ResolvedRequestAuth> {
  hydrateRuntimeCredentialEnv();
  const normalized = (mode || 'NONE').toUpperCase() as RuntimeAuthMode;

  if (normalized === 'NONE') {
    logger.debug('API auth mode NONE — no auth headers or query from profile');
    return { headers: {}, query: {} };
  }

  const credentialName = options?.credentialName?.trim();
  if (credentialName) {
    return resolveNamedAuth(normalized, credentialName, options);
  }

  if (normalized === 'BEARER') {
    let raw =
      options?.bearerToken?.trim() ||
      process.env.API_TOKEN?.trim() ||
      envConfig.token?.trim();
    if (!normalizeBearerToken(raw) && isTokenCurlCredential()) {
      logger.info('API auth mode BEARER — acquiring token via TOKEN_CURL credential (value not logged)');
      raw = await acquireTokenFromCurlCredential();
    }
    const token = normalizeBearerToken(raw);
    if (!token) {
      throw new Error(
        `BEARER auth selected but no token is available. Use a BEARER_TOKEN or TOKEN_CURL Credential Profile. ${CONFIG_ERROR}`,
      );
    }
    logger.info('API auth mode BEARER — token applied (value not logged)');
    return { headers: { Authorization: `Bearer ${token}` }, query: {} };
  }

  if (normalized === 'BASIC') {
    const username = process.env.API_BASIC_USERNAME?.trim();
    const password = process.env.API_BASIC_PASSWORD;
    if (!username || password == null || password === '') {
      throw new Error(
        `BASIC auth selected but API_BASIC_USERNAME/API_BASIC_PASSWORD are not set. Configure a BASIC_AUTH Credential Profile. ${CONFIG_ERROR}`,
      );
    }
    const encoded = Buffer.from(`${username}:${password}`, 'utf-8').toString('base64');
    logger.info('API auth mode BASIC — credentials applied (values not logged)');
    return { headers: { Authorization: `Basic ${encoded}` }, query: {} };
  }

  if (normalized === 'API_KEY') {
    const value = process.env.API_KEY_VALUE?.trim();
    if (!value) {
      throw new Error(
        `API_KEY auth selected but API_KEY_VALUE is not set. Configure an API_KEY Credential Profile. ${CONFIG_ERROR}`,
      );
    }
    const stepQuery = options?.apiKeyQuery?.trim();
    const stepHeader = options?.apiKeyHeader?.trim();
    const placement = (process.env.API_KEY_PLACEMENT || 'header').trim().toLowerCase();
    if (stepQuery || (!stepHeader && placement === 'query')) {
      const queryName = stepQuery || process.env.API_KEY_QUERY?.trim() || 'api_key';
      logger.info(`API auth mode API_KEY — query param "${queryName}" applied (value not logged)`);
      return { headers: {}, query: { [queryName]: value } };
    }
    const headerName = stepHeader || process.env.API_KEY_HEADER?.trim() || 'X-API-Key';
    logger.info(`API auth mode API_KEY — header "${headerName}" applied (value not logged)`);
    return { headers: { [headerName]: value }, query: {} };
  }

  if (normalized === 'KEYCLOAK') {
    const existing = normalizeBearerToken(AuthHelper.getAccessToken());
    if (existing) {
      logger.info('API auth mode KEYCLOAK — using scenario-scoped cached access token');
      return { headers: { Authorization: `Bearer ${existing}` }, query: {} };
    }
    const credentials = AuthHelper.getConfiguredCredentials();
    await AuthHelper.getToken(credentials);
    const token = normalizeBearerToken(AuthHelper.getAccessToken());
    if (!token) {
      throw new Error(
        `KEYCLOAK auth failed — could not obtain an access token. Configure a KEYCLOAK Credential Profile. ${CONFIG_ERROR}`,
      );
    }
    logger.info('API auth mode KEYCLOAK — token obtained (value not logged)');
    return { headers: { Authorization: `Bearer ${token}` }, query: {} };
  }

  throw new Error(`Unsupported auth mode: ${mode}`);
}

/** Auth from a named identity; never falls back to the default profile (fail-closed). */
async function resolveNamedAuth(
  mode: RuntimeAuthMode,
  name: string,
  options: ResolveAuthOptions | undefined,
): Promise<ResolvedRequestAuth> {
  const found = getRuntimeProfile(name);
  if (!found) throw credentialNotProvidedError(name);
  const { profile } = found;
  const s = profile.secrets || {};
  const mismatch = () =>
    new Error(
      `Auth mode ${mode} does not match credential "${found.name}" (${profile.type}). ${CONFIG_ERROR}`,
    );

  if (mode === 'BEARER' || mode === 'KEYCLOAK') {
    if (!['BEARER_TOKEN', 'TOKEN_CURL', 'KEYCLOAK'].includes(profile.type)) throw mismatch();
    const token = normalizeBearerToken(
      options?.bearerToken?.trim() || (await tokenForProfile(found.name, profile)),
    );
    if (!token) throw new Error(`Credential "${found.name}" produced no token. ${CONFIG_ERROR}`);
    logger.info(`API auth ${mode} via credential "${found.name}" — token applied (value not logged)`);
    return { headers: { Authorization: `Bearer ${token}` }, query: {} };
  }

  if (mode === 'BASIC') {
    if (profile.type !== 'BASIC_AUTH') throw mismatch();
    const username = s.username?.trim();
    if (!username || !s.password) {
      throw new Error(`Credential "${found.name}" is missing username/password. ${CONFIG_ERROR}`);
    }
    const encoded = Buffer.from(`${username}:${s.password}`, 'utf-8').toString('base64');
    logger.info(`API auth BASIC via credential "${found.name}" (values not logged)`);
    return { headers: { Authorization: `Basic ${encoded}` }, query: {} };
  }

  if (mode === 'API_KEY') {
    if (profile.type !== 'API_KEY') throw mismatch();
    const value = s.apiKeyValue?.trim();
    if (!value) throw new Error(`Credential "${found.name}" has no API key value. ${CONFIG_ERROR}`);
    const stepQuery = options?.apiKeyQuery?.trim();
    const stepHeader = options?.apiKeyHeader?.trim();
    const placement = (s.placement || 'header').trim().toLowerCase();
    if (stepQuery || (!stepHeader && placement === 'query')) {
      const queryName = stepQuery || s.queryName?.trim() || 'api_key';
      logger.info(`API auth API_KEY via credential "${found.name}" — query "${queryName}" (value not logged)`);
      return { headers: {}, query: { [queryName]: value } };
    }
    const headerName = stepHeader || (s.headerName ?? s.keyName)?.trim() || 'X-API-Key';
    logger.info(`API auth API_KEY via credential "${found.name}" — header "${headerName}" (value not logged)`);
    return { headers: { [headerName]: value }, query: {} };
  }

  throw new Error(`Unsupported auth mode: ${mode}`);
}

/** @deprecated Use resolveRequestAuth — returns Authorization / API key headers only. */
export async function resolveAuthorizationHeader(
  mode: RuntimeAuthMode,
  options?: ResolveAuthOptions,
): Promise<Record<string, string>> {
  const resolved = await resolveRequestAuth(mode, options);
  return resolved.headers;
}

/**
 * Sensitive header names found in a Gherkin table must not be sent, and auth mode NONE
 * must not continue as an unauthenticated call.
 */
export function embeddedSecretConfigurationError(headerNames: string[]): Error {
  const name = headerNames.find((item) => item && item.trim()) || 'secret header';
  return new Error(
    `Configuration error: sensitive header "${name}" was embedded in the feature and ignored. `
      + `Bind a Credential Profile and set auth mode to BEARER, BASIC, API_KEY, or KEYCLOAK. ${CONFIG_ERROR}`,
  );
}

/** Merge request headers/query with auth; profile auth wins over duplicate keys in step tables. */
export function mergeHeadersWithoutAuthConflict(
  base: Record<string, string>,
  authHeaders: Record<string, string>,
): Record<string, string> {
  const merged: Record<string, string> = {};
  const authKeysLower = new Set(Object.keys(authHeaders || {}).map((k) => k.toLowerCase()));
  for (const [k, v] of Object.entries(base || {})) {
    if (!k) {
      continue;
    }
    const lower = k.toLowerCase();
    if (lower === 'authorization' || authKeysLower.has(lower)) {
      continue;
    }
    merged[k] = v;
  }
  for (const [k, v] of Object.entries(authHeaders || {})) {
    merged[k] = v;
  }
  return merged;
}

export function mergeQueryWithAuth(
  base: Record<string, string>,
  authQuery: Record<string, string>,
): Record<string, string> {
  if (!authQuery || Object.keys(authQuery).length === 0) {
    return { ...base };
  }
  const merged = { ...base };
  for (const [k, v] of Object.entries(authQuery)) {
    merged[k] = v;
  }
  return merged;
}
