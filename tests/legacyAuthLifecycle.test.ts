import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { supportCodeLibraryBuilder } from '@cucumber/cucumber';
import { IdGenerator } from '@cucumber/messages';
import { getScenarioProjectKey, setScenarioProjectKey } from '../src/config/projectEnv';
import {
  registerGeneratedLifecycle,
  resetGeneratedLifecycleRegistry,
} from '../src/core/lifecycle/lifecycleRegistry';

const load = createRequire(__filename);

const FEATURE_URI = 'src/features/LegacyAuthLifecycle/token.feature';
const FEATURE_KEY = 'LegacyAuthLifecycle/token.feature';

type HookFn = (this: { scenarioVars?: Record<string, string> }, scenario: unknown) => Promise<void>;

type RegisteredHook = { code: HookFn; uri: string };

let beforeHook: HookFn;
let afterHook: HookFn;

function scenario(name: string) {
  return {
    pickle: { uri: FEATURE_URI, name },
    gherkinDocument: {
      uri: FEATURE_URI,
      feature: { name: 'Legacy auth lifecycle' },
    },
  };
}

function legacyToken(): string | undefined {
  return (global as any).currentAuthToken;
}

async function invoke(hook: HookFn, name: string): Promise<void> {
  const world = { scenarioVars: {} as Record<string, string> };
  const originalLog = console.log;
  const originalWarn = console.warn;
  console.log = () => {};
  console.warn = () => {};
  try {
    await hook.call(world, scenario(name));
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
  }
}

describe('legacy global.currentAuthToken lifecycle', { concurrency: 1 }, () => {
  const savedFlow = process.env.COTESTER_FLOW_CONTEXT_PATH;
  const savedTokenCurl = process.env.COTESTER_TOKEN_CURL;
  const savedApiToken = process.env.API_TOKEN;
  const savedProjectKey = getScenarioProjectKey();

  before(() => {
    delete process.env.COTESTER_FLOW_CONTEXT_PATH;
    delete process.env.COTESTER_TOKEN_CURL;

    supportCodeLibraryBuilder.reset(process.cwd(), IdGenerator.incrementing());
    load('../src/core/hooks/beforeEach');

    const builder = supportCodeLibraryBuilder as unknown as {
      beforeTestCaseHookDefinitionConfigs: RegisteredHook[];
      afterTestCaseHookDefinitionConfigs: RegisteredHook[];
    };
    const befores = builder.beforeTestCaseHookDefinitionConfigs.filter((hook) =>
      String(hook.uri).includes('beforeEach'),
    );
    const afters = builder.afterTestCaseHookDefinitionConfigs.filter((hook) =>
      String(hook.uri).includes('beforeEach'),
    );
    assert.equal(befores.length, 1);
    assert.equal(afters.length, 1);
    beforeHook = befores[0].code;
    afterHook = afters[0].code;
  });

  after(() => {
    delete (global as any).currentAuthToken;
    resetGeneratedLifecycleRegistry();
    setScenarioProjectKey(savedProjectKey);
    if (savedFlow === undefined) {
      delete process.env.COTESTER_FLOW_CONTEXT_PATH;
    } else {
      process.env.COTESTER_FLOW_CONTEXT_PATH = savedFlow;
    }
    if (savedTokenCurl === undefined) {
      delete process.env.COTESTER_TOKEN_CURL;
    } else {
      process.env.COTESTER_TOKEN_CURL = savedTokenCurl;
    }
    if (process.env.API_TOKEN !== savedApiToken) {
      if (savedApiToken === undefined) {
        delete process.env.API_TOKEN;
      } else {
        process.env.API_TOKEN = savedApiToken;
      }
    }
  });

  it('does not show a token set in scenario A at the start of scenario B', async () => {
    await invoke(beforeHook, 'scenario A');
    (global as any).currentAuthToken = 'token-from-scenario-a';
    assert.equal(legacyToken(), 'token-from-scenario-a');

    await invoke(beforeHook, 'scenario B');
    assert.equal(legacyToken(), undefined);
    assert.equal(process.env.API_TOKEN, savedApiToken);
  });

  it('keeps a step token for later steps and successful generated teardown, then clears it', async () => {
    let seenByTeardown: string | undefined;
    registerGeneratedLifecycle(FEATURE_KEY, {
      before: [],
      after: [
        {
          id: 'read-token',
          ordinal: 1,
          run: () => {
            seenByTeardown = (global as any).currentAuthToken;
          },
        },
      ],
    });

    await invoke(beforeHook, 'same scenario');
    (global as any).currentAuthToken = 'token-from-step';
    assert.equal(legacyToken(), 'token-from-step');

    await invoke(afterHook, 'same scenario');
    assert.equal(seenByTeardown, 'token-from-step');
    assert.equal(legacyToken(), undefined);
  });

  it('lets generated teardown read the token when it throws, then clears it', async () => {
    let seenByTeardown: string | undefined;
    registerGeneratedLifecycle(FEATURE_KEY, {
      before: [],
      after: [
        {
          id: 'read-then-throw',
          ordinal: 1,
          run: () => {
            seenByTeardown = (global as any).currentAuthToken;
            throw new Error('teardown failed');
          },
        },
      ],
    });

    await invoke(beforeHook, 'throwing teardown');
    (global as any).currentAuthToken = 'token-before-throw';
    assert.equal(legacyToken(), 'token-before-throw');

    await assert.rejects(
      () => invoke(afterHook, 'throwing teardown'),
      /Generated AFTER lifecycle actions failed/,
    );
    assert.equal(seenByTeardown, 'token-before-throw');
    assert.equal(legacyToken(), undefined);
  });
});
