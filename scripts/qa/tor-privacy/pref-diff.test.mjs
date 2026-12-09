import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyPref, classifyPrefDiff, restorePlan, summarisePrefDiff } from './lib/pref-diff.mjs';

const e = (name, value, def, hasDefault = def !== undefined) => ({ name, value, default: def ?? null, hasDefault });

test('values equal to the default branch are not differences', () => {
  assert.equal(classifyPref(e('extensions.autoDisableScopes', 0, 0)), 'equal-to-default');
});
test('the automation prefs geckodriver/Marionette write are security-class where they matter', () => {
  for (const [n, v, d] of [['dom.disable_open_during_load', false, true], ['security.fileuri.strict_origin_policy', false, true], ['dom.input_events.security.minNumTicks', 0, 3],
    ['dom.permissions.testing.enabled', true, false], ['extensions.autoDisableScopes', 0, 15], ['security.notification_enable_delay', 0, 500], ['geo.provider.testing', true, undefined], ['dom.webnotifications.testing.enabled', true, false]]) {
    assert.equal(classifyPref(e(n, v, d), { kind: 'firefox-esr' }), 'security', n);
  }
});
test('plumbing, bookkeeping and level-managed prefs are not security residue', () => {
  assert.equal(classifyPref(e('marionette.port', 1234, 2828)), 'automation');
  assert.equal(classifyPref(e('remote.prefs.recommended', false, true)), 'automation');
  assert.equal(classifyPref(e('toolkit.telemetry.unified', false, true)), 'automation');
  assert.equal(classifyPref(e('app.update.auto', false, true)), 'automation');
  assert.equal(classifyPref(e('network.proxy.socks_port', 4000, 9150), { kind: 'tor-browser' }), 'automation');
  assert.equal(classifyPref(e('network.proxy.type', 1, 5), { kind: 'firefox-esr' }), 'automation');
  assert.equal(classifyPref(e('network.proxy.type', 0, 1), { kind: 'tor-browser' }), 'security'); // a Tor Browser proxy change is never excused
  assert.equal(classifyPref(e('browser.migration.version', 175, undefined)), 'bookkeeping');
  assert.equal(classifyPref(e('dom.security.https_only_mode_ever_enabled', true, false)), 'bookkeeping');
  assert.equal(classifyPref(e('javascript.options.wasm', false, true), { kind: 'tor-browser' }), 'tb-security-level');
  assert.equal(classifyPref(e('javascript.options.wasm', false, true), { kind: 'firefox-esr' }), 'security'); // Firefox has no level machinery
  assert.equal(classifyPref(e('browser.security_level.security_slider', 2, undefined), { kind: 'tor-browser' }), 'tb-security-level');
});
test('harness-set names are automation unless they match a security rule list first', () => {
  assert.equal(classifyPref(e('browser.download.dir', '/x', undefined), { automationNames: new Set(['browser.download.dir']) }), 'automation');
  assert.equal(classifyPref(e('security.fileuri.strict_origin_policy', false, true), { automationNames: new Set() }), 'security');
});
test('restorePlan reads the default-branch value and clears prefs that have none', () => {
  const d = classifyPrefDiff([e('dom.disable_open_during_load', false, true), e('geo.provider.testing', true, undefined), e('marionette.port', 1, 2828), e('dom.ipc.reportProcessHangs', false, true)]);
  const plan = restorePlan(d.table);
  assert.deepEqual(plan.setToDefault, { 'dom.disable_open_during_load': true });
  assert.deepEqual(plan.clearAfterStart, ['geo.provider.testing']);
  assert.equal(d.securityResidual.length, 2);
});
test('summarisePrefDiff fails while any security pref remains and drops equal-to-default rows', () => {
  const d = classifyPrefDiff([e('security.fileuri.strict_origin_policy', false, true), e('extensions.autoDisableScopes', 0, 0)]);
  const s = summarisePrefDiff(d);
  assert.equal(s.verdict, 'FAIL'); assert.equal(s.table.length, 1);
  assert.equal(summarisePrefDiff(classifyPrefDiff([e('marionette.port', 1, 2828)])).verdict, 'PASS');
});
test('long string values are shortened in the report', () => {
  const s = summarisePrefDiff(classifyPrefDiff([e('browser.download.dir', 'x'.repeat(200), undefined)]));
  assert.ok(s.table[0].value.length < 100);
});
test('dom.file.createInChild is the documented automation pref needed for WebDriver file uploads', () => {
  assert.equal(classifyPref(e('dom.file.createInChild', true, false)), 'automation');
});
test('a security pref the harness restored but the browser set again is browser-reset-at-runtime, not a harness failure', () => {
  const d = classifyPrefDiff([e('dom.forms.autocomplete.formautofill', true, false), e('security.fileuri.strict_origin_policy', false, true)], { restoredNames: new Set(['dom.forms.autocomplete.formautofill']) });
  assert.equal(d.table[0].class, 'browser-reset-at-runtime');
  assert.deepEqual(d.securityResidual.map((r) => r.name), ['security.fileuri.strict_origin_policy']);
  assert.equal(classifyPref(e('privacy.bounceTrackingProtection.hasMigratedUserActivationData', true, false)), 'bookkeeping');
});
test('Safer/Safest level-managed and restart-written prefs are not security residue', () => {
  assert.equal(classifyPref(e('gfx.font_rendering.opentype_svg.enabled', false, true), { kind: 'tor-browser' }), 'tb-security-level');
  assert.equal(classifyPref(e('privacy.clearOnShutdown_v2.formdata', true, false), { kind: 'tor-browser' }), 'bookkeeping');
  assert.equal(classifyPref(e('privacy.resistFingerprinting', false, true), { kind: 'tor-browser' }), 'security'); // never excused
});
test('only prefs Tor Browser itself manages for the level are tb-security-level (SecurityLevel.sys.mjs kSecuritySettings)', () => {
  const tb = { kind: 'tor-browser' };
  for (const n of ['javascript.options.ion', 'javascript.options.baselinejit', 'javascript.options.native_regexp', 'javascript.options.asmjs', 'mathml.disabled', 'svg.disabled', 'gfx.font_rendering.graphite.enabled']) {
    assert.equal(classifyPref(e(n, false, true), tb), 'tb-security-level', n);
  }
  // not watched by Tor Browser's level machinery: a change would never set security_custom, so it must stay judged
  for (const n of ['javascript.enabled', 'javascript.options.spectre.index_masking', 'media.webaudio.enabled', 'media.mp3.enabled', 'noscript.anything']) {
    assert.equal(classifyPref(e(n, false, true), tb), 'security', n);
  }
});
test('bookkeeping-looking name segments never excuse TLS, proxy, DNS or HTTP settings', () => {
  for (const k of ['tor-browser', 'firefox-esr']) {
    assert.equal(classifyPref(e('security.tls.version.min', 1, 3), { kind: k }), 'security');
    assert.equal(classifyPref(e('security.tls.version.max', 3, 4), { kind: k }), 'security');
    assert.equal(classifyPref(e('network.dns.lastResolver', 'x', undefined), { kind: k }), 'security');
  }
  assert.equal(classifyPref(e('network.cookie.CHIPS.enabled', false, true)), 'security');
  assert.equal(classifyPref(e('network.cookie.CHIPS.lastMigrateDatabase', 2, 0)), 'bookkeeping');
  assert.equal(classifyPref(e('network.cookie.validation.lastEpoch', 1, 0)), 'bookkeeping');
  assert.equal(classifyPref(e('privacy.resistFingerprinting.letterboxing.didForceSize', true, undefined)), 'bookkeeping');
});
test('privacy.clearOnShutdown_v2 is bookkeeping only in the clear-more direction', () => {
  assert.equal(classifyPref(e('privacy.clearOnShutdown_v2.formdata', true, false)), 'bookkeeping');
  assert.equal(classifyPref(e('privacy.clearOnShutdown_v2.cookiesAndStorage', false, true)), 'security');
});
