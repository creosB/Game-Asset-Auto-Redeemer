import test from 'node:test';
import assert from 'node:assert/strict';
import module from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

module.registerHooks({
  load(url, context, nextLoad) {
    if (url.startsWith('file://') && url.endsWith('.js') && url.includes('/src/')) {
      return {
        format: 'module',
        source: readFileSync(fileURLToPath(url), 'utf8'),
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const AC_KEY = 'AC-75NHA-BDSEJ-KXZKC-RKHAB-B0XJCW';
const LEGACY_UUID = '123e4567-e89b-12d3-a456-426614174000';

const store = {};
const messageListeners = [];

globalThis.chrome = {
  i18n: { getMessage: () => '' },
  action: {
    setBadgeText: async () => {},
    setBadgeBackgroundColor: async () => {},
    setBadgeTextColor: async () => {},
    setTitle: async () => {},
  },
  tabs: {
    create: () => {},
    onRemoved: { addListener: () => {} },
    onUpdated: { addListener: () => {} },
  },
  notifications: { create: async () => {} },
  permissions: {
    contains: async () => false,
    request: async () => false,
    remove: async () => true,
    onAdded: { addListener: () => {} },
    onRemoved: { addListener: () => {} },
  },
  scripting: {
    getRegisteredContentScripts: async () => [],
    registerContentScripts: async () => {},
    unregisterContentScripts: async () => {},
  },
  alarms: {
    get: (_name, cb) => cb && cb(null),
    create: () => {},
    onAlarm: { addListener: () => {} },
  },
  storage: {
    local: {
      get: async (keys, cb) => {
        let out = {};
        if (keys == null) {
          out = { ...store };
        } else if (typeof keys === 'string') {
          if (keys in store) out[keys] = store[keys];
        } else if (Array.isArray(keys)) {
          for (const k of keys) if (k in store) out[k] = store[k];
        } else {
          out = { ...keys };
          for (const k of Object.keys(keys)) if (k in store) out[k] = store[k];
        }
        if (typeof cb === 'function') cb(out);
        return out;
      },
      set: async (items) => {
        Object.assign(store, items);
      },
      remove: async (keys) => {
        const list = Array.isArray(keys) ? keys : [keys];
        for (const k of list) delete store[k];
      },
    },
    sync: { get: async (d) => d || {} },
    onChanged: { addListener: () => {} },
  },
  runtime: {
    getURL: (p) => `chrome-extension://test/${p}`,
    onInstalled: { addListener: () => {} },
    onStartup: { addListener: () => {} },
    onConnect: { addListener: () => {} },
    onMessage: {
      addListener: (fn) => messageListeners.push(fn),
    },
    sendMessage: async () => ({}),
  },
};

let fetchHandler = async () => ({ ok: false, status: 500, json: async () => null });
const fetchCalls = [];
globalThis.fetch = async (url, init) => {
  fetchCalls.push({ url: String(url), init });
  return fetchHandler(String(url), init);
};

const { extractLicenseKey, isValidCode, STORAGE_KEY_PREFIX } = await import('../src/premium/premium-shared.js');
await import('../src/background/service-worker.js');

function sendMessage(message) {
  return new Promise((resolve) => {
    for (const fn of messageListeners) {
      let replied = false;
      const asyncReply = fn(message, {}, (resp) => {
        replied = true;
        resolve(resp);
      });
      if (replied || asyncReply) return;
    }
    resolve(undefined);
  });
}

function reset() {
  for (const k of Object.keys(store)) delete store[k];
  fetchCalls.length = 0;
}

test('extractLicenseKey handles AC keys, legacy UUIDs, pasted text, and rejects invalid strings', () => {
  assert.equal(extractLicenseKey(`Key: ${AC_KEY.toLowerCase()}`), AC_KEY);
  assert.equal(extractLicenseKey(`\u200b${LEGACY_UUID}\u200b`), LEGACY_UUID.toUpperCase());
  assert.equal(extractLicenseKey('not-a-key'), '');
  assert.equal(isValidCode(AC_KEY), true);
  assert.equal(isValidCode('AC-SHORT'), false);
});

test('activates monthly and legacy_ls keys and returns premium on GET_PREMIUM_STATUS', async () => {
  reset();
  fetchHandler = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      ok: true,
      product_slug: 'ac_game_asset_auto_redeemer_monthly',
      status: 'active',
    }),
  });

  const check = await sendMessage({
    type: 'CHECK_PREMIUM_STATUS',
    payload: { email: '', code: AC_KEY },
  });
  assert.equal(check.success, true);
  assert.equal(check.isPremium, true);
  assert.equal(fetchCalls[0].url, 'https://api.artistscompany.net/v1/licenses/activate');

  const status = await sendMessage({ type: 'GET_PREMIUM_STATUS' });
  assert.deepEqual(status, { success: true, isPremium: true });
});

test('rejects wrong-product key and awaits /v1/licenses/deactivate', async () => {
  reset();
  let deactivated = false;
  fetchHandler = async (url) => {
    if (url.endsWith('/activate')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, product_slug: 'ac_prompt_flow_onetime', status: 'active' }),
      };
    }
    await new Promise((r) => setTimeout(r, 10));
    deactivated = true;
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };

  const check = await sendMessage({
    type: 'CHECK_PREMIUM_STATUS',
    payload: { email: 'user@example.com', code: AC_KEY },
  });
  assert.equal(deactivated, true);
  assert.deepEqual(check, {
    success: false,
    isPremium: false,
    error: 'This license belongs to a different product',
  });
});

test('returns seat limit error on seat_limit_reached', async () => {
  reset();
  fetchHandler = async () => ({
    ok: false,
    status: 403,
    json: async () => ({ error: 'seat_limit_reached', max_activations: 3 }),
  });

  const check = await sendMessage({
    type: 'CHECK_PREMIUM_STATUS',
    payload: { email: 'seat@example.com', code: AC_KEY },
  });
  assert.deepEqual(check, {
    success: false,
    isPremium: false,
    error: 'Device limit reached (up to 3 devices)',
  });
});

test('keeps paid user premium even when failed or tampered records appear first in storage', async () => {
  reset();
  fetchHandler = async () => ({
    ok: false,
    status: 404,
    json: async () => ({ error: 'license_not_found' }),
  });
  await sendMessage({
    type: 'CHECK_PREMIUM_STATUS',
    payload: { email: 'a-failed@example.com', code: AC_KEY },
  });

  store[`${STORAGE_KEY_PREFIX}b-tampered@example.com`] = {
    isPremium: true,
    email: 'b-tampered@example.com',
    signature: 'tampered',
  };

  fetchHandler = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, product_slug: 'legacy_ls', status: 'active' }),
  });
  await sendMessage({
    type: 'CHECK_PREMIUM_STATUS',
    payload: { email: 'z-paid@example.com', code: LEGACY_UUID },
  });

  const status = await sendMessage({ type: 'GET_PREMIUM_STATUS' });
  assert.deepEqual(status, { success: true, isPremium: true });
  assert.equal(store[`${STORAGE_KEY_PREFIX}b-tampered@example.com`], undefined);
});

test('CLEAR_ATTEMPTS re-signs stored HMAC record so paid user stays premium', async () => {
  reset();
  fetchHandler = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      ok: true,
      product_slug: 'ac_game_asset_auto_redeemer_onetime',
      status: 'active',
    }),
  });
  await sendMessage({
    type: 'CHECK_PREMIUM_STATUS',
    payload: { email: 'clear@example.com', code: AC_KEY },
  });

  const clearRes = await sendMessage({
    type: 'CLEAR_ATTEMPTS',
    payload: { email: 'clear@example.com' },
  });
  assert.equal(clearRes.success, true);

  const status = await sendMessage({ type: 'GET_PREMIUM_STATUS' });
  assert.deepEqual(status, { success: true, isPremium: true });
});

test('fails closed and deactivates when product_slug is missing or status is inactive', async () => {
  for (const badBody of [
    { ok: true, status: 'active' },
    { ok: true, product_slug: 'ac_game_asset_auto_redeemer_monthly', status: 'paused' },
  ]) {
    reset();
    let deactivated = false;
    fetchHandler = async (url) => {
      if (url.endsWith('/deactivate')) {
        deactivated = true;
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      return { ok: true, status: 200, json: async () => badBody };
    };
    const check = await sendMessage({
      type: 'CHECK_PREMIUM_STATUS',
      payload: { email: 'bad@example.com', code: AC_KEY },
    });
    assert.equal(check.success, false);
    assert.equal(check.isPremium, false);
    assert.equal(deactivated, true);
  }
});
