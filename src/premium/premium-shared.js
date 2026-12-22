export var STORAGE_KEY_PREFIX = 'premium_auth_status_v1_';
export var MAX_ATTEMPTS = 3;
export var ATTEMPT_WINDOW_MS = 5 * 60 * 1000;

var AC_KEY_RE = /AC-[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{6}/i;
var AC_KEY_EXACT = /^AC-[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{6}$/i;
var UUID_RE = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/;
var UUID_EXACT = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export function extractLicenseKey(raw) {
  var cleaned = String(raw || '').replace(/[\u200b-\u200d\ufeff]/g, '');
  var trimmed = cleaned.trim();
  if (AC_KEY_EXACT.test(trimmed) || UUID_EXACT.test(trimmed)) return trimmed.toUpperCase();
  var ac = cleaned.match(AC_KEY_RE);
  if (ac) return ac[0].toUpperCase();
  var uuid = cleaned.match(UUID_RE);
  return uuid ? uuid[0].toUpperCase() : '';
}

export function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

export function isValidCode(code) {
  return extractLicenseKey(code).length > 0;
}

export function toSortedObject(obj) {
  return Object.keys(obj).sort().reduce(function(acc, key) {
    acc[key] = obj[key];
    return acc;
  }, {});
}
