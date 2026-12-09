// Classifies every pref that has a user value at browser start (the "user vs default branch" diff) so the report can show
// which differences are test automation and which would change a security, permission, privacy, fingerprinting, JavaScript or
// NoScript behaviour. Pure functions (unit tested); the browser-facing read lives in tor-browser.mjs.
//
// Classes:
//   equal-to-default    user value equals the default-branch value: no behavioural difference
//   automation          required by WebDriver/Marionette, the observer proxy plumbing, download automation, or quiet startup
//   tb-security-level   managed by Tor Browser's own security-level machinery (checked via security_slider/security_custom)
//   bookkeeping         written by the browser itself (migration versions, timestamps, ids, first-run flags)
//   security            security/permission/privacy/fingerprinting/JS/NoScript pref differing from default: must be restored;
//                       any that remains after restore is a harness FAIL
//   browser-reset-at-runtime  a security-class pref the harness restored to default but the browser set again itself (listed, not judged)
//   other               everything else (listed, not judged)

const AUTOMATION = [
  /^(marionette|remote|devtools)\./, /^browser\.dom\.window\.dump\.enabled$/, /^focusmanager\.testmode$/, /^hangmonitor\./,
  /^dom\.ipc\.reportProcessHangs$/, /^network\.manage-offline-status$/, /^media\.sanity-test\.disabled$/, /^toolkit\.startup\.max_resumed_crashes$/,
  /^browser\.(startup|shell|warnOnQuit|sessionstore\.resume_from_crash|aboutwelcome|uitour|newtabpage|bookmarks|urlbar\.placeholderName|download|helperApps)\b/,
  /^startup\.homepage_/, /^app\.(update|normandy)\./, /^services\.(settings|sync)\./, /^toolkit\.telemetry\./, /^datareporting\./, /^nimbus\./,
  /^extensions\.update\.(enabled|notifyUser)$/, /^media\.(gmp-manager\.updateEnabled|gmp\.storage)/, /^general\.useragent\.updates\.enabled$/,
  /^network\.sntp\./, /^geo\.wifi\.scan$/, /^browser\.safebrowsing\.provider\.mozilla\.(last|next)updatetime$/,
  /^dom\.file\.createInChild$/, // Marionette needs it to hand a file path to <input type=file> (without it uploads fail with "File not found")
  /^extensions\.pictureinpicture\./, /^termsofuse\.|^browser\.termsofuse\./, /^idle\.lastDailyNotification$/, /^captchadetection\./,
];
// Tor Browser security-level managed prefs: exactly the kSecuritySettings table of SecurityLevel.sys.mjs (Tor Browser 16.0.x) plus
// browser.security_level.*. Only these are watched by Tor Browser (a mismatch sets security_custom=true). javascript.enabled,
// other javascript.options.* (e.g. Spectre mitigations), media prefs and anything else are NOT level-managed and stay judged.
const TB_LEVEL = [/^browser\.security_level\./, /^javascript\.options\.(ion|baselinejit|native_regexp|asmjs|wasm)$/, /^(svg|mathml)\.disabled$/, /^gfx\.font_rendering\.(graphite|opentype_svg)\.enabled$/];
// Generic "looks like a counter/timestamp/migration flag" name segments. Not applied inside the namespaces below, where such a
// segment can be a real setting (security.tls.version.min is a TLS floor, not a migration version).
const BOOKKEEPING_GENERIC = /(^|\.)(last[A-Za-z]*|migrat[A-Za-z]*|first[Rr]un[A-Za-z]*|didForceSize|was_ever_enabled|ever_enabled(_pbm)?|pending|[Vv]ersion|storeID|profileId|databaseSchema|signatureCheckpoint|cachedClientID|cachedProfileGroupID|cachedUsageProfile\w*|lastEpoch|state|uuids|activeThemeID|persistedActions|couldRestoreSession\.count|handlerService\.defaultHandlersVersion)(\.|$)/;
const NO_GENERIC_BOOKKEEPING = [/^security\./, /^network\.(proxy|dns|trr|http)\./];
const BOOKKEEPING = [
  /^extensions\.(webextensions\.(ExtensionStorageIDB|uuids)|pendingOperations|installDistroAddons|colorway|blocklist\.pingCountVersion|getAddons)/,
  /^(distribution|doh-rollout|pdfjs|basebrowser|torbrowser|gecko\.handlerService)\./, /^browser\.(uiCustomization|proton|pagethumbnails|webapps|download\.viewableInternally)/,
  /\bhas(Migrated|UserInteracted)\w*/,
  /^privacy\.sanitize\.pending$/, /^app\.update\.lastUpdateTime\./, /^browser\.urlbar\.(quicksuggest|placeholderName)/,
  /^intl\.language_notification\.shown$/, /^sidebar\./, /^toolkit\.profiles\./, /^idle\./, /^media\.gmp\.storage/, /^network\.cookie\.(CHIPS\.lastMigrateDatabase|validation\.lastEpoch)$/, /^dom\.security\.https_only_mode_ever_enabled/,
];
// privacy.clearOnShutdown_v2.*: written by Tor Browser's own graceful restart (appears only after the security-level restart).
// Bookkeeping only in the clear-MORE direction (value true); a false value (clear less than the default) stays security-class.
const isBookkeeping = (e) => matches(BOOKKEEPING, e.name) || (/^privacy\.clearOnShutdown_v2\./.test(e.name) && e.value === true)
  || (BOOKKEEPING_GENERIC.test(e.name) && !matches(NO_GENERIC_BOOKKEEPING, e.name));
// Security / permission / privacy / fingerprinting / JavaScript / NoScript relevant (checked after the automation and level lists).
const SECURITY = [
  /^security\./, /^dom\./, /^permissions\./, /^privacy\./, /^geo\./, /^webgl\./, /^canvas\./, /^javascript\./, /^noscript\./, /^beacon\./, /^svg\./, /^mathml\./,
  /^general\.useragent\./, /^intl\./, /^font\./, /^gfx\.font/, /^layout\./,
  /^extensions\.(autoDisableScopes|enabledScopes|update\.|install|xpinstall|blocklist|webextensions\.restrictedDomains)/,
  /^network\.(proxy\.|dns\.|cookie\.|http\.|trr\.|captive|prefetch|predictor|IDN|websocket|stricttransportsecurity|ftp|file)/,
  /^media\.(peerconnection|navigator|autoplay|eme|gmp-widevine|webaudio|mp3|mediasource)/, /^browser\.(safebrowsing|send_pings|contentblocking|cache|formfill|search\.suggest|privatebrowsing)/,
  /^pdfjs\.enableScripting$/, /^permissions\./, /^webgl\./,
];
const matches = (list, name) => list.some((re) => re.test(name));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * entries: [{name, value, default, hasDefault}]. opts.kind 'tor-browser' | 'firefox-esr'.
 * opts.automationNames: Set of pref names the harness itself set for test plumbing (always 'automation' unless level-managed).
 */
export function classifyPref(e, { kind = 'tor-browser', automationNames = new Set() } = {}) {
  const { name } = e;
  if (e.hasDefault && same(e.value, e.default)) return 'equal-to-default';
  if (kind === 'tor-browser' && matches(TB_LEVEL, name)) return 'tb-security-level';
  if (automationNames.has(name) || matches(AUTOMATION, name)) return 'automation';
  if (kind === 'firefox-esr' && /^network\.proxy\.(type|socks|socks_port|socks_version|socks_remote_dns|no_proxies_on|allow_hijacking_localhost)$/.test(name)) return 'automation';
  if (kind === 'tor-browser' && name === 'network.proxy.socks_port') return 'automation';
  if (isBookkeeping(e)) return 'bookkeeping';
  if (matches(SECURITY, name)) return 'security';
  return 'other';
}

export function classifyPrefDiff(entries, opts = {}) {
  // A security-class pref the harness already restored/cleared but that the browser itself set again at runtime (feature gates,
  // region logic, first-run flags) is browser behaviour, not automation: reported in its own class, never silently dropped.
  const table = entries.map((e) => { const c = classifyPref(e, opts); return { ...e, class: c === 'security' && opts.restoredNames?.has(e.name) ? 'browser-reset-at-runtime' : c }; });
  const counts = {}; for (const r of table) counts[r.class] = (counts[r.class] ?? 0) + 1;
  return { table, counts, securityResidual: table.filter((r) => r.class === 'security') };
}

/**
 * What to do about security-class differences: prefs with a default-branch value are written back to that default through
 * moz:firefoxOptions.prefs (the value is READ from the default branch, never guessed); prefs with no default-branch value
 * cannot be set to "default", so they are cleared (user value removed) right after start.
 */
export function restorePlan(table) {
  const setToDefault = {}; const clearAfterStart = [];
  for (const r of table) {
    if (r.class !== 'security') continue;
    if (r.hasDefault && r.default !== null) setToDefault[r.name] = r.default; else clearAfterStart.push(r.name);
  }
  return { setToDefault, clearAfterStart };
}

/** Compact report block: counts, the full table without noisy long values, and the verdict. */
export function summarisePrefDiff(diff) {
  const short = (v) => (typeof v === 'string' && v.length > 80 ? `${v.slice(0, 80)}...` : v);
  return {
    verdict: diff.securityResidual.length ? 'FAIL' : 'PASS', counts: diff.counts,
    securityResidual: diff.securityResidual.map((r) => ({ name: r.name, value: short(r.value), default: r.hasDefault ? short(r.default) : '(no default)' })),
    table: diff.table.filter((r) => r.class !== 'equal-to-default').map((r) => ({ name: r.name, class: r.class, value: short(r.value), default: r.hasDefault ? short(r.default) : '(no default)' })),
  };
}
