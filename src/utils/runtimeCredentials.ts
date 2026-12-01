import * as fs from 'fs';

export type RuntimeCredentialType =
  | 'WEB_LOGIN'
  | 'MOBILE_LOGIN'
  | 'KEYCLOAK'
  | 'BEARER_TOKEN'
  | 'TOKEN_CURL'
  | 'BASIC_AUTH'
  | 'API_KEY';

export interface RuntimeCredentialsFile {
  type: RuntimeCredentialType;
  secrets: Record<string, string>;
}

/**
 * Aşama 4 (file version 2): a named identity the feature selects with
 * `the API request uses credential "X"` / `I act as "X"`. The BE writes only names the run's features use.
 * `token`/`expiresAt` are a BE-acquired token (TOKEN_CURL / KEYCLOAK); `storageStatePath` is a WEB session.
 */
export interface RuntimeProfile {
  type: RuntimeCredentialType;
  secrets?: Record<string, string>;
  token?: string;
  expiresAt?: string;
  storageStatePath?: string;
}

let cachedFile: RuntimeCredentialsFile | null | undefined;
let cachedProfiles: Record<string, RuntimeProfile> | undefined;

/** Test-only: clear in-memory credentials cache between cases. */
export function resetRuntimeCredentialsCacheForTests(): void {
  cachedFile = undefined;
  cachedProfiles = undefined;
}

function isProfile(value: unknown): value is RuntimeProfile {
  if (!value || typeof value !== 'object') return false;
  const v = value as RuntimeProfile;
  return typeof v.type === 'string' && (v.secrets == null || typeof v.secrets === 'object');
}

function readCredentialsJson(): unknown {
  const filePath = process.env.COTESTER_RUNTIME_CREDENTIALS_FILE?.trim();
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch {
    return null;
  }
}

function loadAll(): void {
  const parsed = readCredentialsJson();
  cachedFile = null;
  cachedProfiles = {};
  if (!parsed || typeof parsed !== 'object') return;
  const p = parsed as RuntimeCredentialsFile & { profiles?: unknown };
  if (typeof p.type === 'string' && p.secrets && typeof p.secrets === 'object') {
    cachedFile = { type: p.type, secrets: p.secrets };
  }
  if (p.profiles && typeof p.profiles === 'object') {
    for (const [name, value] of Object.entries(p.profiles as Record<string, unknown>)) {
      if (name && isProfile(value)) cachedProfiles[name] = value;
    }
  }
}

/** Named identities from the credentials file (v2). Empty when none were provided. */
export function loadRuntimeProfiles(): Record<string, RuntimeProfile> {
  if (cachedProfiles === undefined) loadAll();
  return cachedProfiles ?? {};
}

/**
 * Read the job's default identity (COTESTER_RUNTIME_CREDENTIALS_FILE); never log contents.
 * Returns null when the file only carries named profiles (see {@link loadRuntimeProfiles}).
 */
export function loadRuntimeCredentialsFile(): RuntimeCredentialsFile | null {
  if (cachedFile === undefined) loadAll();
  return cachedFile ?? null;
}

function putIfBlank(key: string, value: string | undefined): void {
  if (value == null || value === '') {
    return;
  }
  const existing = process.env[key];
  if (existing == null || existing.trim() === '') {
    process.env[key] = value;
  }
}

/** Fill process env from runtime credentials file when CoTester did not inject a specific key. */
export function hydrateRuntimeCredentialEnv(): void {
  const file = loadRuntimeCredentialsFile();
  if (!file) {
    return;
  }
  const s = file.secrets;
  switch (file.type) {
    case 'BEARER_TOKEN':
      putIfBlank('API_TOKEN', s.token);
      break;
    case 'TOKEN_CURL':
      // API_TOKEN is set by RuntimeConfigService acquire or tokenCurlAuth reacquire.
      putIfBlank('COTESTER_TOKEN_CURL', '1');
      break;
    case 'BASIC_AUTH':
      putIfBlank('API_BASIC_USERNAME', s.username);
      putIfBlank('API_BASIC_PASSWORD', s.password);
      break;
    case 'API_KEY':
      putIfBlank('API_KEY_VALUE', s.apiKeyValue);
      putIfBlank('API_KEY_HEADER', s.headerName ?? s.keyName);
      putIfBlank('API_KEY_QUERY', s.queryName);
      putIfBlank('API_KEY_PLACEMENT', s.placement);
      break;
    case 'KEYCLOAK':
      putIfBlank('API_TEST_USERNAME', s.username);
      putIfBlank('API_TEST_PASSWORD', s.password);
      putIfBlank('API_TEST_CLIENT_ID', s.clientId);
      putIfBlank('API_TEST_CLIENT_SECRET', s.clientSecret);
      putIfBlank('API_KEYCLOAK_URL', s.keycloakUrl);
      break;
    default:
      break;
  }
}
