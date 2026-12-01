import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  authModeForProfileType,
  getRuntimeProfile,
  profileCanRenew,
  resetCredentialProfileCacheForTests,
  tokenForProfile,
} from '../src/utils/credentialProfiles';
import {
  loadRuntimeCredentialsFile,
  loadRuntimeProfiles,
  resetRuntimeCredentialsCacheForTests,
} from '../src/utils/runtimeCredentials';
import { resolveRequestAuth } from '../src/utils/authResolution';
import { evaluateRecoveryEligibility, runAuthRecovery, type LastHttpSendSnapshot } from '../src/utils/authTokenRecovery';

describe('credentialProfiles (Aşama 4 named identities)', () => {
  let server: http.Server;
  let baseUrl = '';
  let issued = 0;
  const files: string[] = [];
  const prev: Record<string, string | undefined> = {};
  const keys = ['COTESTER_RUNTIME_CREDENTIALS_FILE', 'COTESTER_TOKEN_CURL', 'API_TOKEN', 'COTESTER_API_BASE_URL'];

  function writeCreds(content: unknown): void {
    const file = path.join(os.tmpdir(), `cotester-cred-${process.pid}-${files.length}.json`);
    fs.writeFileSync(file, JSON.stringify(content), { mode: 0o600 });
    files.push(file);
    process.env.COTESTER_RUNTIME_CREDENTIALS_FILE = file;
    resetRuntimeCredentialsCacheForTests();
    resetCredentialProfileCacheForTests();
  }

  function snapshot(extra: Partial<LastHttpSendSnapshot>): LastHttpSendSnapshot {
    return {
      method: 'GET',
      path: '/x',
      resolvedPath: '/x',
      resolvedUrl: `${baseUrl}/x`,
      headers: {},
      params: {},
      bodyPayload: null,
      resolvedBody: null,
      isForm: false,
      authMode: 'BEARER',
      ...extra,
    };
  }

  before(async () => {
    for (const k of keys) prev[k] = process.env[k];
    delete process.env.COTESTER_TOKEN_CURL;
    delete process.env.API_TOKEN;
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        if (req.url === '/token' && body.includes('username=admin')) {
          issued += 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ access_token: `admin-token-${issued}` }));
          return;
        }
        if (req.url === '/realms/r/protocol/openid-connect/token' && body.includes('grant_type=password')
          && body.includes('username=viewer') && body.includes('client_id=web')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ access_token: 'viewer-kc-token' }));
          return;
        }
        res.writeHead(401);
        res.end('{}');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('no port');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    for (const f of files) {
      try {
        fs.unlinkSync(f);
      } catch {
        /* ignore */
      }
    }
    resetRuntimeCredentialsCacheForTests();
    resetCredentialProfileCacheForTests();
  });

  beforeEach(() => {
    issued = 0;
  });

  it('v1 file still loads as the default identity with no profiles', () => {
    writeCreds({ type: 'BEARER_TOKEN', secrets: { token: 't' } });
    assert.equal(loadRuntimeCredentialsFile()?.type, 'BEARER_TOKEN');
    assert.deepEqual(loadRuntimeProfiles(), {});
  });

  it('profiles-only v2 file has no default identity', () => {
    writeCreds({ version: 2, profiles: { Admin: { type: 'BEARER_TOKEN', secrets: { token: 'a' } } } });
    assert.equal(loadRuntimeCredentialsFile(), null);
    assert.equal(getRuntimeProfile('admin')?.name, 'Admin');
    assert.equal(getRuntimeProfile('missing'), null);
  });

  it('maps profile types to auth modes', () => {
    assert.equal(authModeForProfileType('TOKEN_CURL'), 'BEARER');
    assert.equal(authModeForProfileType('BEARER_TOKEN'), 'BEARER');
    assert.equal(authModeForProfileType('KEYCLOAK'), 'KEYCLOAK');
    assert.equal(authModeForProfileType('BASIC_AUTH'), 'BASIC');
    assert.equal(authModeForProfileType('API_KEY'), 'API_KEY');
    assert.equal(authModeForProfileType('WEB_LOGIN'), null);
  });

  it('uses the BE token while valid, renews after expiry, single-flight', async () => {
    const profile = {
      type: 'TOKEN_CURL' as const,
      token: 'be-token',
      expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      secrets: { tokenUrl: `${baseUrl}/token`, tokenBody: 'username={{username}}', username: 'admin' },
    };
    writeCreds({ version: 2, profiles: { Admin: profile } });
    assert.equal(await tokenForProfile('Admin', profile), 'be-token');
    assert.equal(issued, 0);
    const later = Date.now() + 20 * 60_000;
    const [a, b] = await Promise.all([
      tokenForProfile('Admin', profile, { now: later }),
      tokenForProfile('Admin', profile, { now: later }),
    ]);
    assert.equal(a, 'admin-token-1');
    assert.equal(b, 'admin-token-1');
    assert.equal(issued, 1);
  });

  it('renews a token inside the expiry skew window', async () => {
    const profile = {
      type: 'TOKEN_CURL' as const,
      token: 'be-token',
      expiresAt: new Date(Date.now() + 10_000).toISOString(),
      secrets: { tokenUrl: `${baseUrl}/token`, tokenBody: 'username={{username}}', username: 'admin' },
    };
    writeCreds({ version: 2, profiles: { Admin: profile } });
    assert.equal(await tokenForProfile('Admin', profile), 'admin-token-1');
  });

  it('acquires a KEYCLOAK token per name without touching env', async () => {
    const profile = {
      type: 'KEYCLOAK' as const,
      secrets: {
        keycloakUrl: `${baseUrl}/realms/r/protocol/openid-connect/token`,
        clientId: 'web',
        username: 'viewer',
        password: 'pw',
      },
    };
    writeCreds({ version: 2, profiles: { Viewer: profile } });
    const auth = await resolveRequestAuth('KEYCLOAK', { credentialName: 'viewer' });
    assert.equal(auth.headers.Authorization, 'Bearer viewer-kc-token');
    assert.equal(process.env.API_TOKEN, undefined);
  });

  it('resolves BASIC and API_KEY from the named profile, not env', async () => {
    process.env.API_BASIC_USERNAME = 'env-user';
    process.env.API_BASIC_PASSWORD = 'env-pass';
    try {
      writeCreds({
        version: 2,
        profiles: {
          Ops: { type: 'BASIC_AUTH', secrets: { username: 'ops', password: 'secret' } },
          Partner: { type: 'API_KEY', secrets: { apiKeyValue: 'k-1', headerName: 'X-Partner-Key' } },
        },
      });
      const basic = await resolveRequestAuth('BASIC', { credentialName: 'Ops' });
      assert.equal(basic.headers.Authorization, `Basic ${Buffer.from('ops:secret').toString('base64')}`);
      const key = await resolveRequestAuth('API_KEY', { credentialName: 'Partner' });
      assert.deepEqual(key.headers, { 'X-Partner-Key': 'k-1' });
    } finally {
      delete process.env.API_BASIC_USERNAME;
      delete process.env.API_BASIC_PASSWORD;
    }
  });

  it('fails closed for an unknown name and for a mode/type mismatch', async () => {
    writeCreds({ type: 'BEARER_TOKEN', secrets: { token: 'default' }, version: 2,
      profiles: { Ops: { type: 'BASIC_AUTH', secrets: { username: 'ops', password: 'p' } } } });
    await assert.rejects(resolveRequestAuth('BEARER', { credentialName: 'Ghost' }), /was not provided to this run/);
    await assert.rejects(resolveRequestAuth('BEARER', { credentialName: 'Ops' }), /does not match credential/);
    // the default identity is still used when no name is given
    const auth = await resolveRequestAuth('BEARER');
    assert.equal(auth.headers.Authorization, 'Bearer default');
    delete process.env.API_TOKEN;
  });

  it('unexpected 401 renews only the named token; expected 401/403 never recovers', async () => {
    const profile = {
      type: 'TOKEN_CURL' as const,
      token: 'stale',
      secrets: { tokenUrl: `${baseUrl}/token`, tokenBody: 'username={{username}}', username: 'admin' },
    };
    writeCreds({ version: 2, profiles: { Admin: profile, Static: { type: 'BEARER_TOKEN', secrets: { token: 's' } } } });

    for (const expected of [401, 403]) {
      const e = evaluateRecoveryEligibility({ actualStatus: 401, expectedStatus: expected, snapshot: snapshot({ credentialName: 'Admin' }) });
      assert.equal(e.eligible, false);
    }
    const staticEl = evaluateRecoveryEligibility({ actualStatus: 401, expectedStatus: 200, snapshot: snapshot({ credentialName: 'Static' }) });
    assert.equal(staticEl.eligible, false);
    assert.equal(profileCanRenew('Static'), false);

    process.env.COTESTER_TOKEN_CURL = '1';
    process.env.API_TOKEN = 'default-untouched';
    try {
      const out = await runAuthRecovery({ expectedStatus: 200, actualStatus: 401, snapshot: snapshot({ credentialName: 'Admin' }) });
      assert.equal(out.tokenRefreshed, true);
      assert.equal(out.skipScenarioVars, true);
      assert.equal(out.httpRetried, true);
      assert.deepEqual(Object.values(out.values || {}), ['admin-token-1']);
      assert.equal(process.env.API_TOKEN, 'default-untouched', 'default token must not change');
      assert.equal(await tokenForProfile('Admin', profile), 'admin-token-1');

      const post = await runAuthRecovery({ expectedStatus: 200, actualStatus: 401, snapshot: snapshot({ credentialName: 'Admin', method: 'POST' }) });
      assert.equal(post.tokenRefreshed, true);
      assert.equal(post.httpRetried, false);
    } finally {
      delete process.env.COTESTER_TOKEN_CURL;
      delete process.env.API_TOKEN;
    }
  });
});
