import { fetchWeeklyAsset } from './unity-weekly-asset.js';
import { fetchMonthlyFree, autoCheck, markAssetClaimed, isAssetClaimed, getUnclaimedAssets } from './fab-monthly-free.js';
import { STORAGE_KEY_PREFIX, MAX_ATTEMPTS, ATTEMPT_WINDOW_MS, extractLicenseKey, isValidEmail, isValidCode, toSortedObject } from '../premium/premium-shared.js';

var activeTabs = new Map();
var claimTabs = new Map();

// ── Premium: HMAC secret & signing ─────────────────────────────
var PREMIUM_SECRET_STORAGE_KEY = 'premium_hmac_secret_v1';

async function getPremiumSecret() {
  var data = await chrome.storage.local.get(PREMIUM_SECRET_STORAGE_KEY);
  var secret = data[PREMIUM_SECRET_STORAGE_KEY];
  if (!secret) {
    var bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    secret = Array.from(bytes).map(function(b) { return b.toString(16).padStart(2, '0'); }).join('');
    await chrome.storage.local.set({ [PREMIUM_SECRET_STORAGE_KEY]: secret });
  }
  return secret;
}

var textEncoder = new TextEncoder();
async function premiumHmacSign(key, message) {
  var cryptoKey = await crypto.subtle.importKey(
    'raw',
    textEncoder.encode(key),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  var signature = await crypto.subtle.sign('HMAC', cryptoKey, textEncoder.encode(message));
  return Array.from(new Uint8Array(signature)).map(function(b) { return b.toString(16).padStart(2, '0'); }).join('');
}

// ── Premium: Port-based broadcast ──────────────────────────────
var premiumPorts = [];

try {
  chrome.runtime.onConnect.addListener(function(port) {
    if (port.name === 'premium-status') {
      premiumPorts.push(port);
      port.onDisconnect.addListener(function() {
        var idx = premiumPorts.indexOf(port);
        if (idx > -1) premiumPorts.splice(idx, 1);
      });
    }
  });
} catch (_) {}

function broadcastPremiumUpdate() {
  premiumPorts.forEach(function(p) {
    try { p.postMessage({ type: 'PREMIUM_STATUS_UPDATED' }); } catch (_) {}
  });
}

var LICENSE_API_BASE = 'https://api.artistscompany.net/v1/licenses';
var PREMIUM_INSTANCE_ID_KEY = 'premium_instance_id_v1';
var ALLOWED_PRODUCT_SLUGS = new Set([
  'ac_game_asset_auto_redeemer_monthly',
  'ac_game_asset_auto_redeemer_onetime',
  'legacy_ls'
]);

async function getOrCreateInstanceId() {
  var stored = await chrome.storage.local.get(PREMIUM_INSTANCE_ID_KEY);
  if (typeof stored[PREMIUM_INSTANCE_ID_KEY] === 'string' && stored[PREMIUM_INSTANCE_ID_KEY]) {
    return stored[PREMIUM_INSTANCE_ID_KEY];
  }
  var id = typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : Date.now() + '-' + Math.random().toString(16).slice(2);
  await chrome.storage.local.set({ [PREMIUM_INSTANCE_ID_KEY]: id });
  return id;
}

async function handlePremiumCheck(payload) {
  var email = String(payload.email || '').trim().toLowerCase();
  var code = extractLicenseKey(payload.code || '');

  if (!code) return { success: false, isPremium: false, error: chrome.i18n.getMessage('premium_error_invalid_key') || 'Invalid license key format' };
  if (email && !isValidEmail(email)) return { success: false, isPremium: false, error: chrome.i18n.getMessage('premium_error_invalid_email') || 'Invalid email' };
  if (!isValidCode(code)) return { success: false, isPremium: false, error: chrome.i18n.getMessage('premium_error_invalid_key') || 'Invalid license key format' };

  var identity = email || ('lic:' + code.toLowerCase().slice(0, 8));
  var key = '' + STORAGE_KEY_PREFIX + identity;
  var storedData = await chrome.storage.local.get(key);
  var existing = storedData[key] || {};
  var attempts = Array.isArray(existing.attempts) ? existing.attempts : [];

  var now = Date.now();
  var recent = attempts.filter(function(t) { return now - t < ATTEMPT_WINDOW_MS; });
  if (recent.length >= MAX_ATTEMPTS) {
    return { success: false, isPremium: false, error: chrome.i18n.getMessage('premium_error_too_many') || 'Too many attempts' };
  }

  try {
    var instanceId = await getOrCreateInstanceId();
    var resp = await fetch(LICENSE_API_BASE + '/activate', {
      method: 'POST',
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        license_key: code,
        instance_id: instanceId,
        instance_label: 'Game Asset Auto Redeemer'
      })
    });

    if (resp.status === 429 || resp.status >= 500) {
      return { success: false, isPremium: false, error: chrome.i18n.getMessage('error_network') || 'Network error' };
    }
    var data = await resp.json().catch(function() { return null; });
    if (!data) {
      return { success: false, isPremium: false, error: chrome.i18n.getMessage('premium_error_api_response') || 'Unexpected API response' };
    }

    if (data.error === 'seat_limit_reached') {
      return { success: false, isPremium: false, error: 'Device limit reached (up to 3 devices)' };
    }

    if (!resp.ok || data.ok !== true) {
      var baseData = { isPremium: false, email: identity, lastChecked: now, checkPeriodDays: existing.checkPeriodDays || 7, attempts: recent.concat([now]) };
      var sortedData = toSortedObject(baseData);
      var secret = await getPremiumSecret();
      var signature = await premiumHmacSign(secret, JSON.stringify(sortedData));
      await chrome.storage.local.set({ [key]: Object.assign({}, sortedData, { signature: signature }) });
      broadcastPremiumUpdate();
      return { success: true, isPremium: false };
    }

    var productSlug = typeof data.product_slug === 'string' ? data.product_slug.trim() : '';
    var licenseStatus = typeof data.status === 'string' ? data.status.trim() : '';
    if (
      !productSlug ||
      !ALLOWED_PRODUCT_SLUGS.has(productSlug) ||
      (licenseStatus !== 'active' && licenseStatus !== 'trialing')
    ) {
      try {
        await fetch(LICENSE_API_BASE + '/deactivate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ license_key: code, instance_id: instanceId })
        });
      } catch (_) {}
      return { success: false, isPremium: false, error: 'This license belongs to a different product' };
    }

    var checkPeriodDays = 7;
    if (data.current_period_end) {
      var exp = Date.parse(data.current_period_end);
      if (!isNaN(exp) && exp > now) {
        checkPeriodDays = Math.ceil((exp - now) / (24 * 60 * 60 * 1000));
      }
    }

    var successBase = { isPremium: true, email: identity, lastChecked: now, checkPeriodDays: checkPeriodDays, attempts: [] };
    var successSorted = toSortedObject(successBase);
    var successSecret = await getPremiumSecret();
    var successSignature = await premiumHmacSign(successSecret, JSON.stringify(successSorted));
    await chrome.storage.local.set({ [key]: Object.assign({}, successSorted, { signature: successSignature }) });
    broadcastPremiumUpdate();
    return { success: true, isPremium: true, checkPeriodDays: checkPeriodDays };
  } catch (e) {
    return { success: false, isPremium: false, error: chrome.i18n.getMessage('premium_error_check_failed') || 'Failed to check premium status' };
  }
}

async function handlePremiumGet() {
  var all = await chrome.storage.local.get(null);
  var tampered = [];
  var validRecords = 0;
  var isPremium = false;
  var secret = null;

  for (var k in all) {
    if (k.indexOf(STORAGE_KEY_PREFIX) !== 0) continue;
    var stored = all[k];
    if (!stored || typeof stored !== 'object' || !stored.signature) {
      tampered.push(k);
      continue;
    }
    var signature = stored.signature;
    var toVerify = Object.assign({}, stored);
    delete toVerify.signature;
    var sorted = toSortedObject(toVerify);
    if (!secret) secret = await getPremiumSecret();
    var expected = await premiumHmacSign(secret, JSON.stringify(sorted));
    if (expected !== signature) {
      tampered.push(k);
      continue;
    }
    validRecords += 1;
    if (stored.isPremium === true) {
      isPremium = true;
    }
  }

  if (tampered.length > 0) {
    await chrome.storage.local.remove(tampered);
  }
  if (isPremium) return { success: true, isPremium: true };
  if (validRecords > 0) return { success: true, isPremium: false };
  if (tampered.length > 0) {
    return { success: false, error: chrome.i18n.getMessage('premium_error_integrity') || 'Data integrity check failed' };
  }
  return { success: true, isPremium: undefined };
}

async function handlePremiumClear(email) {
  var cleanEmail = String(email || '').trim().toLowerCase();
  if (!cleanEmail) return;
  var key = '' + STORAGE_KEY_PREFIX + cleanEmail;
  var data = await chrome.storage.local.get(key);
  var existing = data[key];
  if (!existing || typeof existing !== 'object') return;
  var unsigned = Object.assign({}, existing, { attempts: [] });
  delete unsigned.signature;
  var sorted = toSortedObject(unsigned);
  var secret = await getPremiumSecret();
  var signature = await premiumHmacSign(secret, JSON.stringify(sorted));
  await chrome.storage.local.set({ [key]: Object.assign({}, sorted, { signature: signature }) });
}

chrome.runtime.onInstalled.addListener(function(details) {
  if (details.reason === 'install') {
    chrome.tabs.create({ url: 'src/options/options.html' });
    autoCheck().then(function() { updateBadge(); }).catch(function() { updateBadge(); });
  } else {
    updateBadge();
  }
});

chrome.runtime.onStartup.addListener(function() {
  updateBadge();
});

// ── Superhive: optional host permission + lazy content script ──────
// Superhive ships as optional_host_permissions so existing users don't get
// the extension disabled on update. The content script is registered at
// runtime (via chrome.scripting) only after the user grants the permission
// from the popup or options page. This is the no-disruption path.
var SUPERHIVE_SCRIPT_ID = 'superhive-content-script';
var SUPERHIVE_MATCHES = [
  'https://superhivemarket.com/*',
  'https://*.superhivemarket.com/*'
];

async function ensureSuperhiveScriptRegistered(shouldRegister) {
  try {
    var existing = await chrome.scripting.getRegisteredContentScripts();
    var isRegistered = existing.some(function(s) { return s.id === SUPERHIVE_SCRIPT_ID; });
    if (shouldRegister) {
      if (isRegistered) {
        await chrome.scripting.unregisterContentScripts({ ids: [SUPERHIVE_SCRIPT_ID] });
      }
      await chrome.scripting.registerContentScripts([{
        id: SUPERHIVE_SCRIPT_ID,
        matches: SUPERHIVE_MATCHES,
        js: [
          'src/shared/i18n.js',
          'src/content/shared/utils.js',
          'src/content/shared/state.js',
          'src/content/shared/config.js',
          'src/content/shared/ui/styles.js',
          'src/content/shared/ui/drag.js',
          'src/content/shared/ui/search.js',
          'src/content/shared/ui/assets-list.js',
          'src/content/shared/ui/expanded-panel.js',
          'src/content/shared/ui/claim-history.js',
          'src/content/shared/ui/dynamic-island.js',
          'src/content/shared/controller.js',
          'src/content/superhive/asset-processor.js',
          'src/content/superhive/index.js'
        ],
        runAt: 'document_idle'
      }]);
    } else if (isRegistered) {
      await chrome.scripting.unregisterContentScripts({ ids: [SUPERHIVE_SCRIPT_ID] });
    }
  } catch (e) {
    console.warn('[Service Worker] Superhive script registration error:', e);
  }
}

// Sync registration state with the optional permission at SW startup (covers
// SW restarts while the user already granted the permission earlier).
chrome.permissions.contains({ origins: SUPERHIVE_MATCHES }).then(function(granted) {
  ensureSuperhiveScriptRegistered(granted);
}).catch(function() {});

chrome.runtime.onMessage.addListener(function(message, sender, sendResponse) {
  if (message.type === 'SUPERHIVE_PERMISSION_GRANTED') {
    ensureSuperhiveScriptRegistered(true).then(function() {
      sendResponse({ granted: true });
    }).catch(function() { sendResponse({ granted: false }); });
    return true;
  }
  if (message.type === 'SUPERHIVE_PERMISSION_STATUS') {
    chrome.permissions.contains({ origins: SUPERHIVE_MATCHES }).then(function(g) {
      sendResponse({ granted: g });
    }).catch(function() { sendResponse({ granted: false }); });
    return true;
  }
  if (message.type === 'SUPERHIVE_REQUEST_PERMISSION') {
    chrome.permissions.request({ origins: SUPERHIVE_MATCHES }).then(function(granted) {
      return ensureSuperhiveScriptRegistered(granted).then(function() {
        sendResponse({ granted: granted });
      });
    }).catch(function() {
      sendResponse({ granted: false, error: 'request_failed' });
    });
    return true;
  }
  if (message.type === 'SUPERHIVE_REVOKE_PERMISSION') {
    ensureSuperhiveScriptRegistered(false).then(function() {
      return chrome.permissions.remove({ origins: SUPERHIVE_MATCHES });
    }).then(function() {
      sendResponse({ granted: false });
    }).catch(function() {
      sendResponse({ granted: true, error: 'revoke_failed' });
    });
    return true;
  }
  return false;
});

// Keep registration in sync if the optional permission is granted or revoked
// from the Chrome extensions detail page directly.
chrome.permissions.onAdded.addListener(function() {
  chrome.permissions.contains({ origins: SUPERHIVE_MATCHES }).then(function(g) {
    if (g) ensureSuperhiveScriptRegistered(true);
  });
});

chrome.permissions.onRemoved.addListener(function() {
  chrome.permissions.contains({ origins: SUPERHIVE_MATCHES }).then(function(g) {
    if (!g) ensureSuperhiveScriptRegistered(false);
  });
});

chrome.runtime.onMessage.addListener(function(message, sender, sendResponse) {
  if (message.type === 'UPDATE_BADGE') {
    updateBadge().then(function() {
      sendResponse({ ok: true });
    }).catch(function() {
      sendResponse({ ok: false });
    });
    return true;
  }

  if (message.type === 'FETCH_WEEKLY_ASSET') {
    fetchWeeklyAsset(!!message.forceRefresh).then(function(result) {
      updateBadge();
      sendResponse(result);
    }).catch(function(err) {
      sendResponse({ success: false, error: err.message || 'Unknown error' });
    });
    return true;
  }

  if (message.type === 'FETCH_MONTHLY_FREE') {
    fetchMonthlyFree(!!message.forceRefresh).then(function(result) {
      updateBadge();
      sendResponse(result);
    }).catch(function(err) {
      sendResponse({ success: false, error: err.message || 'Unknown error' });
    });
    return true;
  }

  if (message.type === 'CLAIM_MONTHLY_FREE') {
    var assetUid = message.assetUid;
    var assetUrl = message.assetUrl;
    var assetName = message.assetName || 'Unknown';
    if (!assetUrl) {
      sendResponse({ success: false, error: chrome.i18n.getMessage('error_no_url') || 'No URL provided' });
      return false;
    }
    markAssetClaimed(assetUid).then(function() {
      updateBadge();
    }).catch(function() {});
    chrome.tabs.create({ url: assetUrl, active: false }, function(tab) {
      claimTabs.set(tab.id, {
        assetUid: assetUid,
        assetName: assetName,
        startTime: Date.now()
      });
      sendResponse({ success: true, tabId: tab.id });
    });
    return true;
  }

  if (message.type === 'MONTHLY_FREE_CLAIMED') {
    var claimUid = message.assetUid;
    if (claimUid) {
      markAssetClaimed(claimUid).then(function() {
        updateBadge();
      }).catch(function() { updateBadge(); });
      try {
        chrome.notifications.create('fab-claimed-' + Date.now(), {
          type: 'basic',
          iconUrl: chrome.runtime.getURL('icons/icon-128.png'),
          title: chrome.i18n.getMessage('notif_claimed_title') || 'FAB Asset Claimed',
          message: chrome.i18n.getMessage('notif_claimed_message', [message.assetName || 'Asset']) || (message.assetName || 'Asset') + ' added to your library!',
          priority: 1
        }).catch(function() {});
      } catch (e) {}
    } else {
      updateBadge();
    }
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === 'GET_CLAIMED_STATUS') {
    var uids = message.assetUids || [];
    var results = {};
    var pending = uids.length;
    if (pending === 0) {
      sendResponse(results);
      return false;
    }
    for (var ci = 0; ci < uids.length; ci++) {
      (function(uid) {
        isAssetClaimed(uid).then(function(claimed) {
          results[uid] = claimed;
          pending--;
          if (pending === 0) sendResponse(results);
        }).catch(function() {
          results[uid] = false;
          pending--;
          if (pending === 0) sendResponse(results);
        });
      })(uids[ci]);
    }
    return true;
  }

  var tabId = sender.tab && sender.tab.id;
  if (!tabId) return false;

  if (message.type === 'PROCESSING_STARTED') {
    activeTabs.set(tabId, {
      site: message.site || 'unknown',
      url: sender.tab.url,
      startTime: Date.now()
    });
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === 'PROCESSING_COMPLETE') {
    var info = activeTabs.get(tabId);
    activeTabs.delete(tabId);

    if (claimTabs.has(tabId)) {
      var claimInfo = claimTabs.get(tabId);
      claimTabs.delete(tabId);
      if (claimInfo.assetUid) {
        markAssetClaimed(claimInfo.assetUid).then(function() {
          updateBadge();
        }).catch(function() { updateBadge(); });
        try {
          chrome.notifications.create('fab-claimed-' + Date.now(), {
            type: 'basic',
            iconUrl: chrome.runtime.getURL('icons/icon-128.png'),
            title: chrome.i18n.getMessage('notif_claimed_title') || 'FAB Asset Claimed',
            message: chrome.i18n.getMessage('notif_claimed_message', [claimInfo.assetName || 'Asset']) || (claimInfo.assetName || 'Asset') + ' added to your library!',
            priority: 1
          }).catch(function() {});
        } catch (e) {}
      } else {
        updateBadge();
      }
    } else {
      updateBadge();
    }

    var siteName = (info && info.site === 'unity') ? 'Unity'
                 : (info && info.site === 'superhive') ? 'Superhive'
                 : 'FAB';
    var summary = message.summary || 'Processing finished.';

    try {
      chrome.notifications.create('grab-complete-' + tabId, {
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icons/icon-128.png'),
        title: chrome.i18n.getMessage('notif_complete_title', [siteName]) || siteName + ' Auto Redeem Complete',
        message: summary,
        priority: 2,
        requireInteraction: true
      }).catch(function() {});
    } catch (e) {
      console.error('[Service Worker] Notification error:', e);
    }

    sendResponse({ ok: true });
    return false;
  }

  if (message.type === 'PROCESSING_STOPPED') {
    activeTabs.delete(tabId);
    claimTabs.delete(tabId);
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === 'PROCESSING_ERROR') {
    var errInfo = activeTabs.get(tabId);
    activeTabs.delete(tabId);
    claimTabs.delete(tabId);

    var errSiteName = (errInfo && errInfo.site === 'unity') ? 'Unity'
                    : (errInfo && errInfo.site === 'superhive') ? 'Superhive'
                    : 'FAB';

    try {
      chrome.notifications.create('grab-error-' + tabId, {
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icons/icon-128.png'),
        title: chrome.i18n.getMessage('notif_error_title', [errSiteName]) || errSiteName + ' Auto Redeem Error',
        message: message.error || chrome.i18n.getMessage('notif_error_default') || 'An error occurred during processing.',
        priority: 2,
        requireInteraction: true
      }).catch(function() {});
    } catch (e) {
      console.error('[Service Worker] Notification error:', e);
    }

    sendResponse({ ok: true });
    return false;
  }

  if (message.type === 'KEEP_ALIVE') {
    sendResponse({ ok: true, active: activeTabs.has(tabId) });
    return false;
  }

  return false;
});

// ── Premium message handling ────────────────────────────────────
chrome.runtime.onMessage.addListener(function(message, sender, sendResponse) {
  if (!message || !message.type) return false;

  if (message.type === 'CHECK_PREMIUM_STATUS') {
    handlePremiumCheck(message.payload || {}).then(function(result) {
      sendResponse(result);
    });
    return true;
  }

  if (message.type === 'GET_PREMIUM_STATUS') {
    handlePremiumGet().then(function(result) {
      sendResponse(result);
    });
    return true;
  }

  if (message.type === 'CLEAR_ATTEMPTS') {
    handlePremiumClear((message.payload || {}).email)
      .then(function() { sendResponse({ success: true }); })
      .catch(function() { sendResponse({ success: false }); });
    return true;
  }

  if (message.type === 'OPEN_PREMIUM_MODAL') {
    chrome.runtime.sendMessage({ type: 'OPEN_PREMIUM_MODAL' }).catch(function() {});
    sendResponse({ ok: true });
    return false;
  }

  return false;
});

chrome.tabs.onRemoved.addListener(function(tabId) {
  if (activeTabs.has(tabId)) {
    activeTabs.delete(tabId);
  }
  if (claimTabs.has(tabId)) {
    claimTabs.delete(tabId);
  }
});

chrome.tabs.onUpdated.addListener(function(tabId, changeInfo, tab) {
  if (activeTabs.has(tabId) && changeInfo.url) {
    var info = activeTabs.get(tabId);
    var url = changeInfo.url;
    var isFab = url.indexOf('fab.com') !== -1;
    var isUnity = url.indexOf('assetstore.unity.com') !== -1;
    var isSuperhive = url.indexOf('superhivemarket.com') !== -1;

    if (!isFab && !isUnity && !isSuperhive) {
      activeTabs.delete(tabId);
    }
  }
});

function getUnityAssetId(asset) {
  if (!asset) return null;
  var url = asset.url || '';
  if (url) {
    var cleanUrl = url.split('?')[0].split('#')[0].replace(/\/+$/, '').toLowerCase();
    if (cleanUrl) return cleanUrl;
  }
  return asset.name ? asset.name.trim().toLowerCase() : null;
}

async function updateBadge() {
  try {
    var storage = await chrome.storage.local.get([
      'fabMonthlyFreeCache',
      'unityWeeklyAssetCache',
      'lastSeenUnityAssetId',
      'lastSeenFabAssetIds'
    ]);

    var fabCache = storage.fabMonthlyFreeCache;
    var fabCount = 0;
    if (fabCache && Array.isArray(fabCache.assets)) {
      var unclaimed = await getUnclaimedAssets(fabCache.assets);
      var lastSeenFab = Array.isArray(storage.lastSeenFabAssetIds) ? storage.lastSeenFabAssetIds : [];
      var lastSeenFabMap = {};
      for (var s = 0; s < lastSeenFab.length; s++) {
        lastSeenFabMap[lastSeenFab[s]] = true;
      }
      var newUnclaimed = [];
      for (var f = 0; f < unclaimed.length; f++) {
        if (!lastSeenFabMap[unclaimed[f].uid]) {
          newUnclaimed.push(unclaimed[f]);
        }
      }
      fabCount = newUnclaimed.length;
    }

    var unityCache = storage.unityWeeklyAssetCache;
    var unityCount = 0;
    if (unityCache) {
      var currentUnityId = getUnityAssetId(unityCache);
      var lastSeenId = storage.lastSeenUnityAssetId;
      if (currentUnityId && currentUnityId !== lastSeenId) {
        unityCount = 1;
      }
    }

    var total = fabCount + unityCount;
    var text = '';
    if (total > 9) {
      text = '9+';
    } else if (total > 0) {
      text = String(total);
    }

    await chrome.action.setBadgeText({ text: text });
    await chrome.action.setBadgeBackgroundColor({ color: '#E53935' });
    try {
      await chrome.action.setBadgeTextColor({ color: '#FFFFFF' });
    } catch (_) {}

    if (total === 0) {
      var defaultTitle = chrome.i18n.getMessage('manifest_name') || 'Game Asset Auto Redeemer';
      await chrome.action.setTitle({ title: defaultTitle });
    } else {
      var title = '';
      if (fabCount > 0 && unityCount > 0) {
        title = chrome.i18n.getMessage('badge_title_both', [String(fabCount)]) || (fabCount + ' unclaimed FAB free asset(s), 1 new Unity weekly asset');
      } else if (fabCount > 0) {
        title = chrome.i18n.getMessage('badge_title_fab', [String(fabCount)]) || (fabCount + ' unclaimed FAB free asset(s)');
      } else if (unityCount > 0) {
        title = chrome.i18n.getMessage('badge_title_unity') || '1 new Unity weekly asset';
      }
      await chrome.action.setTitle({ title: title });
    }
  } catch (e) {
    console.warn('[Service Worker] Badge update error:', e);
  }
}

var badgeDebounceTimer = null;
var WATCHED_BADGE_KEYS = [
  'fabMonthlyFreeClaimed',
  'fabGrabClaimHistory',
  'fabMonthlyFreeCache',
  'unityWeeklyAssetCache',
  'lastSeenFabAssetIds',
  'lastSeenUnityAssetId'
];

chrome.storage.onChanged.addListener(function(changes, areaName) {
  if (areaName !== 'local') return;
  var shouldRecompute = false;
  var isImmediate = false;

  for (var i = 0; i < WATCHED_BADGE_KEYS.length; i++) {
    var k = WATCHED_BADGE_KEYS[i];
    if (k in changes) {
      shouldRecompute = true;
      if (k === 'lastSeenFabAssetIds' || k === 'lastSeenUnityAssetId' || changes[k].newValue === undefined) {
        isImmediate = true;
      }
    }
  }

  if (shouldRecompute) {
    if (badgeDebounceTimer) {
      clearTimeout(badgeDebounceTimer);
      badgeDebounceTimer = null;
    }
    if (isImmediate) {
      updateBadge();
    } else {
      badgeDebounceTimer = setTimeout(function() {
        badgeDebounceTimer = null;
        updateBadge();
      }, 250);
    }
  }
});

var FAB_MONTHLY_CHECK_ALARM = 'fab-monthly-free-check';

chrome.alarms.get(FAB_MONTHLY_CHECK_ALARM, function(alarm) {
  if (!alarm) {
    chrome.alarms.create(FAB_MONTHLY_CHECK_ALARM, {
      periodInMinutes: 6 * 60
    });
  }
});

chrome.alarms.onAlarm.addListener(function(alarm) {
  if (alarm.name === FAB_MONTHLY_CHECK_ALARM) {
    var pFab = chrome.storage.sync.get({ fabAutoClaim: false }).then(function(cfg) {
      return autoCheck().then(function(result) {
        if (result && result.success && result.data) {
          try {
            chrome.notifications.create('fab-monthly-free-' + Date.now(), {
              type: 'basic',
              iconUrl: chrome.runtime.getURL('icons/icon-128.png'),
              title: chrome.i18n.getMessage('notif_monthly_title') || 'FAB Free Assets Available',
              message: chrome.i18n.getMessage('notif_monthly_message', [result.data.title, String(result.data.assets.length)]) || result.data.title + ' — ' + result.data.assets.length + ' free asset(s) this month!',
              priority: 1
            }).catch(function() {});
          } catch (e) {}
          if (cfg.fabAutoClaim) {
            autoClaimAssets(result.data.assets);
          }
        }
      });
    }).catch(function(e) {
      console.warn('[Service Worker] Alarm autoCheck error:', e);
    });

    var pUnity = fetchWeeklyAsset(false).catch(function(e) {
      console.warn('[Service Worker] Alarm fetchWeeklyAsset error:', e);
    });

    Promise.allSettled([pFab, pUnity]).then(function() {
      updateBadge();
    });
  }
});

updateBadge();

function autoClaimAssets(assets) {
  if (!assets || !assets.length) return;
  getUnclaimedAssets(assets).then(function(unclaimed) {
    for (var i = 0; i < unclaimed.length; i++) {
      (function(asset, delay) {
        setTimeout(function() {
          chrome.tabs.create({ url: asset.url, active: false }, function(tab) {
            claimTabs.set(tab.id, {
              assetUid: asset.uid,
              assetName: asset.title,
              startTime: Date.now()
            });
          });
        }, delay);
      })(unclaimed[i], i * 5000);
    }
  }).catch(function() {});
}
