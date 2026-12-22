(function() {
  'use strict';

  var PREMIUM_STORAGE_KEY_PREFIX = 'premium_auth_status_v1_';
  var PREMIUM_MAX_ATTEMPTS = 3;
  var PREMIUM_ATTEMPT_WINDOW_MS = 5 * 60 * 1000;

  var inMemoryAttempts = {};

  function t(key) {
    var subs = [];
    for (var i = 1; i < arguments.length; i++) subs.push(arguments[i]);
    var ns = window.__fabGrabber && window.__fabGrabber.i18n;
    var msg = ns ? ns.getMessage(key, subs) : chrome.i18n.getMessage(key, subs);
    return msg || key;
  }

  function isValidEmail(email) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
  }

  var AC_KEY_RE = /AC-[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{6}/i;
  var AC_KEY_EXACT = /^AC-[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{6}$/i;
  var UUID_RE = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/;
  var UUID_EXACT = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

  function extractLicenseKey(raw) {
    var cleaned = String(raw || '').replace(/[\u200b-\u200d\ufeff]/g, '');
    var trimmed = cleaned.trim();
    if (AC_KEY_EXACT.test(trimmed) || UUID_EXACT.test(trimmed)) return trimmed.toUpperCase();
    var ac = cleaned.match(AC_KEY_RE);
    if (ac) return ac[0].toUpperCase();
    var uuid = cleaned.match(UUID_RE);
    return uuid ? uuid[0].toUpperCase() : '';
  }

  function isValidCode(code) {
    return extractLicenseKey(code).length > 0;
  }

  function checkRateLimit(email) {
    var now = Date.now();
    var rec = inMemoryAttempts[email];
    if (rec && now - rec.timestamp < PREMIUM_ATTEMPT_WINDOW_MS) {
      return rec.count < PREMIUM_MAX_ATTEMPTS;
    }
    delete inMemoryAttempts[email];
    return true;
  }

  function incrementAttempts(email) {
    var now = Date.now();
    var rec = inMemoryAttempts[email];
    if (!rec || now - rec.timestamp > PREMIUM_ATTEMPT_WINDOW_MS) {
      inMemoryAttempts[email] = { count: 1, timestamp: now };
    } else {
      rec.count++;
    }
  }

  function createPremiumModal() {
    var overlay = document.createElement('div');
    overlay.id = 'premium-modal-overlay';
    overlay.className = 'premium-modal-overlay';
    overlay.innerHTML =
      '<div class="premium-modal-backdrop" id="premium-modal-backdrop"></div>' +
      '<div class="premium-modal" role="dialog" aria-modal="true">' +
        '<button class="premium-close" id="premium-close-btn" aria-label="' + t('premium_title') + '">' +
          '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M18.3 5.71a1 1 0 0 0-1.41 0L12 10.59 7.11 5.7A1 1 0 0 0 5.7 7.11L10.59 12l-4.9 4.89a1 1 0 1 0 1.41 1.42L12 13.41l4.89 4.9a1 1 0 0 0 1.42-1.42L13.41 12l4.9-4.89a1 1 0 0 0-.01-1.4Z"/></svg>' +
        '</button>' +
        '<div class="premium-modal-header">' +
          '<h2 class="premium-modal-title">' + t('premium_title') + '</h2>' +
          '<div class="premium-modal-subtitle">' + t('premium_subtitle') + '</div>' +
        '</div>' +
        '<div class="premium-modal-body">' +
          '<div class="premium-features">' +
            '<div class="premium-feature"><span class="premium-check">✔</span><span>' + t('premium_feature_history') + '</span></div>' +
            '<div class="premium-feature"><span class="premium-check">✔</span><span>' + t('premium_feature_monthly') + '</span></div>' +
            '<div class="premium-feature"><span class="premium-check">✔</span><span>' + t('premium_feature_weekly') + '</span></div>' +
            '<div class="premium-feature"><span class="premium-check">✔</span><span>' + t('premium_feature_support') + '</span></div>' +
          '</div>' +
          '<div class="premium-form" id="premium-form">' +
            '<input type="email" class="premium-input" id="premium-email" placeholder="' + t('premium_email_placeholder') + '" />' +
            '<input type="text" class="premium-input" id="premium-code" placeholder="' + t('premium_code_placeholder') + '" />' +
          '</div>' +
          '<div class="premium-status" id="premium-status"></div>' +
          '<div class="premium-actions">' +
            '<button class="premium-btn primary" id="premium-buy-btn">' + t('premium_buy') + '</button>' +
            '<button class="premium-btn secondary" id="premium-verify-btn">' + t('premium_verify') + '</button>' +
          '</div>' +
        '</div>' +
      '</div>';

    document.body.appendChild(overlay);

    document.getElementById('premium-modal-backdrop').addEventListener('click', closePremiumModal);
    document.getElementById('premium-close-btn').addEventListener('click', closePremiumModal);
    document.getElementById('premium-buy-btn').addEventListener('click', function() {
      window.open('https://api.artistscompany.net/v1/buy/ac_game_asset_auto_redeemer_onetime?src=game_asset_redeemer', '_blank');
    });
    document.getElementById('premium-verify-btn').addEventListener('click', handlePremiumVerify);

    updatePremiumStatusUI();
  }

  function openPremiumModal() {
    if (!document.getElementById('premium-modal-overlay')) {
      createPremiumModal();
    }
    document.getElementById('premium-modal-overlay').classList.add('is-open');
  }

  function closePremiumModal() {
    var el = document.getElementById('premium-modal-overlay');
    if (el) el.classList.remove('is-open');
  }

  function showPremiumStatus(type, msg) {
    var el = document.getElementById('premium-status');
    if (!el) return;
    el.className = 'premium-status ' + type + ' show';
    el.textContent = msg;
  }

  function showVerifyForm(show) {
    var form = document.getElementById('premium-form');
    var verifyBtn = document.getElementById('premium-verify-btn');
    if (form) form.style.display = show ? '' : 'none';
    if (verifyBtn) verifyBtn.style.display = show ? '' : 'none';
  }

  async function updatePremiumStatusUI() {
    try {
      var bg = await chrome.runtime.sendMessage({ type: 'GET_PREMIUM_STATUS' });
      var buyBtn = document.getElementById('premium-buy-btn');
      var statusEl = document.getElementById('premium-status');

      if (!bg || bg.isPremium === undefined) {
        if (statusEl) {
          statusEl.className = 'premium-status info show';
          statusEl.textContent = t('premium_status_info');
        }
        showVerifyForm(true);
        return;
      }

      if (bg.isPremium) {
        if (statusEl) {
          statusEl.className = 'premium-status success show';
          statusEl.textContent = t('premium_status_active');
        }
        showVerifyForm(false);
        if (buyBtn) {
          buyBtn.style.display = 'none';
          buyBtn.setAttribute('aria-hidden', 'true');
        }
        var actionsEl = document.querySelector('.premium-actions');
        if (actionsEl && !document.getElementById('premium-coffee-btn')) {
          var coffeeBtn = document.createElement('a');
          coffeeBtn.id = 'premium-coffee-btn';
          coffeeBtn.className = 'premium-btn coffee';
          coffeeBtn.href = 'https://buymeacoffee.com/creos';
          coffeeBtn.target = '_blank';
          coffeeBtn.rel = 'noopener noreferrer';
          coffeeBtn.textContent = t('premium_buy_coffee');
          actionsEl.appendChild(coffeeBtn);
        }
      } else {
        if (statusEl) {
          statusEl.className = 'premium-status info show';
          statusEl.textContent = t('premium_status_not_verified');
        }
        showVerifyForm(true);
        if (buyBtn) {
          buyBtn.style.display = '';
          buyBtn.removeAttribute('aria-hidden');
        }
      }
    } catch (e) {}
  }

  async function handlePremiumVerify() {
    var email = (document.getElementById('premium-email').value || '').trim().toLowerCase();
    var code = extractLicenseKey(document.getElementById('premium-code').value || '');

    if (!code) return showPremiumStatus('error', t('premium_error_code'));
    if (email && !isValidEmail(email)) return showPremiumStatus('error', t('premium_error_email'));
    var identity = email || ('lic:' + code.toLowerCase().slice(0, 8));
    if (!checkRateLimit(identity)) return showPremiumStatus('error', t('premium_error_rate_limit'));

    try {
      var result = await chrome.runtime.sendMessage({
        type: 'CHECK_PREMIUM_STATUS',
        payload: { email: email, code: code }
      });

      if (result && result.success && result.isPremium) {
        delete inMemoryAttempts[identity];
        showPremiumStatus('success', t('premium_status_granted'));
        applyPremiumGating(true);
        setTimeout(closePremiumModal, 1500);
      } else if (result && result.success && !result.isPremium) {
        incrementAttempts(identity);
        showPremiumStatus('info', t('premium_status_not_verified_check'));
      } else {
        showPremiumStatus('error', (result && result.error) || t('premium_error_verify'));
      }
    } catch (e) {
      showPremiumStatus('error', t('premium_error_unexpected'));
    }
  }

  async function checkPremiumAndGate() {
    try {
      var result = await chrome.runtime.sendMessage({ type: 'GET_PREMIUM_STATUS' });
      var isPremium = result && result.isPremium === true;
      applyPremiumGating(isPremium);
      return isPremium;
    } catch (e) {
      applyPremiumGating(false);
      return false;
    }
  }

  function applyPremiumGating(isPremium) {
    var sections = [
      { id: 'claim-history-section', label: 'Claim History' },
      { id: 'monthly-free-section', label: 'FAB Monthly Free Assets' },
      { id: 'weekly-asset-section', label: 'Unity Weekly Free Asset' },
      { id: 'library-index-section', label: 'Library Index (FAB)' },
      { id: 'unity-library-index-section', label: 'Library Index (Unity)' }
    ];

    for (var i = 0; i < sections.length; i++) {
      var section = document.getElementById(sections[i].id);
      if (!section) continue;

      var existing = section.querySelector('.premium-gate-overlay');
      if (isPremium) {
        section.classList.remove('premium-gated');
        if (existing) existing.remove();
      } else {
        section.classList.add('premium-gated');
        if (!existing) {
          var gate = document.createElement('div');
          gate.className = 'premium-gate-overlay';
          gate.innerHTML =
            '<div class="premium-gate-content">' +
              '<svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor" class="premium-gate-icon"><path d="M18 8h-1V6c0-2.76-2.24-5-5-5S7 3.24 7 6v2H6c-1.1 0-2 .9-2 2v10c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V10c0-1.1-.9-2-2-2zm-6 9c-1.1 0-2-.9-2-2s.9-2 2-2 2 .9 2 2-.9 2-2 2zm3.1-9H8.9V6c0-1.71 1.39-3.1 3.1-3.1 1.71 0 3.1 1.39 3.1 3.1v2z"/></svg>' +
              '<span class="premium-gate-label">' + sections[i].label + '</span>' +
              '<span class="premium-gate-desc">' + t('premium_gate_label') + '</span>' +
              '<button class="premium-gate-btn">' + t('premium_gate_unlock') + '</button>' +
            '</div>';
          var gateBtn = gate.querySelector('.premium-gate-btn');
          if (gateBtn) {
            gateBtn.addEventListener('click', function() { openPremiumModal(); });
          }
          section.appendChild(gate);
        }
      }
    }

    var premiumBtn = document.getElementById('header-premium-btn');
    if (premiumBtn) {
      premiumBtn.style.display = '';
      if (isPremium) {
        premiumBtn.classList.add('is-premium');
        premiumBtn.title = t('premium_active_title');
      } else {
        premiumBtn.classList.remove('is-premium');
        premiumBtn.title = t('options_go_premium');
      }
    }
  }

  document.addEventListener('openPremiumModal', function() {
    openPremiumModal();
  });

  window.PremiumGate = {
    open: openPremiumModal,
    close: closePremiumModal,
    check: checkPremiumAndGate,
    apply: applyPremiumGating
  };
})();
