# Tor Browser qualification 20261209T113635Z-final-tb-full

Browser: Tor Browser (Firefox base) 153.9.0 (build 20261207140000); origin variant: pages-https; artifact files: 21; synthetic onion: n/a

Scope: Tor Browser COMPATIBILITY with a TEST-ONLY local SOCKS observer standing in for Tor. Not anonymity, not the Tor network, no fingerprinting claim.

TLS: environment trust augmentation (NOT a security-level change; production uses GitHub's real certificate); hosts djshellshoxxx.github.io, rpc.torqa-synthetic.example; artifact served under /GhostPay/ with none extra headers.

| case | Standard |
|---|---|
| TB-PREFS | PASS |
| TB-LOAD | PASS |
| TB-ASSETS | PASS |
| TB-CSP | PASS |
| TB-CSP-RESTORE | PASS |
| TB-NAV | PASS |
| TB-INVOICE | PASS |
| TB-IMPORT | PASS |
| TB-QR | PASS |
| TB-QR-DECODE | PASS |
| TB-QR-IMAGE | FAIL |
| TB-BACKUP | PASS |
| TB-RESTORE | PASS |
| TB-OFFLINE | PASS |
| TB-WALLET | PASS |
| TB-UNSUPPORTED | PASS |
| TB-LOCK | PASS |
| TB-RPC-CONSENT | PASS |
| TB-IDLE | PASS |
| TB-DIRECT | PASS |
| TB-DNS | PASS |

## Levels
- Standard: slider=4 custom(at start)=false restartedToApplyLevel=false js=true wasm=true; SOCKS app=29 browser-internal=2 other=0; off-origin app connections: 0; other-key/unattributed connections (fail closed): 0; strace findings: 0 (not present in the idle-browser baseline: 0)
  - pref diff (user vs default branch, after restore): {"equal-to-default":16,"automation":55,"bookkeeping":38,"tb-security-level":3}; verdict PASS
  - TB-QR-IMAGE FAIL: app reported: "No QR code was found in that image."

## Pref neutralization
Before restore: {"equal-to-default":16,"automation":55,"bookkeeping":38,"tb-security-level":3,"security":1}; restored to default-branch value: 0; cleared (no default exists): 1

### Remaining differences at start (Standard), non-equal only
- [automation] app.update.checkInstallTime = false (default true)
- [automation] app.update.disabledForTesting = true (default null)
- [automation] app.update.lastUpdateTime.browser-cleanup-thumbnails = 0 (default null)
- [automation] app.update.lastUpdateTime.xpi-signature-verification = 0 (default null)
- [bookkeeping] basebrowser.migration.version = 7 (default null)
- [automation] browser.dom.window.dump.enabled = true (default false)
- [automation] browser.download.always_ask_before_handling_new_types = false (default true)
- [automation] browser.download.dir = "/tmp/claude-0/s/514763226977/scratchpad/final-runs/20261209T113635Z-final-tb-ful..." (default null)
- [automation] browser.download.folderList = 2 (default 1)
- [automation] browser.download.useDownloadDir = true (default false)
- [automation] browser.download.viewableInternally.typeWasRegistered.avif = true (default null)
- [automation] browser.download.viewableInternally.typeWasRegistered.webp = true (default null)
- [automation] browser.helperApps.neverAsk.saveToDisk = "application/json,application/octet-stream,text/plain" (default "")
- [bookkeeping] browser.migration.version = 175 (default null)
- [automation] browser.newtabpage.activity-stream.asrouter.providers.cfr-fxa = "null" (default null)
- [automation] browser.newtabpage.activity-stream.asrouter.providers.snippets = "null" (default null)
- [automation] browser.newtabpage.activity-stream.asrouter.providers.whats-new-panel = "null" (default null)
- [automation] browser.newtabpage.activity-stream.discoverystream.config = "[]" (default null)
- [automation] browser.newtabpage.activity-stream.feeds.snippets = false (default null)
- [automation] browser.newtabpage.activity-stream.feeds.system.topstories = false (default null)
- [automation] browser.newtabpage.activity-stream.fxaccounts.endpoint = "" (default "https://accounts.firefox.com/")
- [automation] browser.newtabpage.activity-stream.tippyTop.service.endpoint = "" (default null)
- [bookkeeping] browser.pageActions.persistedActions = "{\"ids\":[\"bookmark\"],\"idsInUrlbar\":[\"bookmark\"],\"idsInUrlbarPreProton\":[],\"versio..." (default null)
- [bookkeeping] browser.pagethumbnails.storage_version = 3 (default null)
- [bookkeeping] browser.proton.toolbar.version = 3 (default 0)
- [tb-security-level] browser.security_level.noscript_inited = true (default null)
- [tb-security-level] browser.security_level.security_custom = false (default null)
- [tb-security-level] browser.security_level.security_slider = 4 (default null)
- [automation] browser.startup.couldRestoreSession.count = 1 (default 0)
- [automation] browser.startup.homepage_override.mstone = "ignore" (default null)
- [automation] browser.startup.lastColdStartupCheck = 1796816218 (default null)
- [automation] browser.startup.page = 0 (default 1)
- [automation] browser.termsofuse.prefMigrationCheck = true (default null)
- [bookkeeping] browser.uiCustomization.state = "{\"placements\":{\"widget-overflow-fixed-list\":[],\"unified-extensions-area\":[],\"nav..." (default "")
- [automation] browser.urlbar.placeholderName.private = "DuckDuckGo" (default null)
- [automation] browser.warnOnQuit = false (default true)
- [bookkeeping] browser.webapps.checkForUpdates = 0 (default null)
- [automation] captchadetection.lastSubmission = 1796816 (default null)
- [automation] datareporting.healthreport.documentServerURI = "http://%(server)s/dummy/healthreport/" (default null)
- [automation] datareporting.healthreport.logging.consoleEnabled = false (default null)
- [automation] datareporting.healthreport.service.enabled = false (default null)
- [automation] datareporting.healthreport.service.firstRun = false (default null)
- [automation] datareporting.policy.dataSubmissionPolicyBypassNotification = true (default null)
- [automation] devtools.console.stdout.chrome = true (default false)
- [bookkeeping] distribution.iniFile.exists.appversion = "153.9.0" (default null)
- [bookkeeping] distribution.iniFile.exists.value = false (default null)
- [bookkeeping] doh-rollout.doneFirstRun = true (default null)
- [bookkeeping] doh-rollout.home-region = "US" (default null)
- [automation] dom.file.createInChild = true (default false)
- [automation] dom.ipc.reportProcessHangs = false (default true)
- [bookkeeping] dom.security.https_only_mode_ever_enabled = true (default false)
- [bookkeeping] dom.security.https_only_mode_ever_enabled_pbm = true (default false)
- [bookkeeping] extensions.activeThemeID = "default-theme@mozilla.org" (default null)
- [bookkeeping] extensions.blocklist.pingCountVersion = 0 (default null)
- [bookkeeping] extensions.colorway-builtin-themes-cleanup = 1 (default null)
- [bookkeeping] extensions.databaseSchema = 37 (default null)
- [bookkeeping] extensions.installDistroAddons = false (default null)
- [bookkeeping] extensions.lastAppBuildId = "20261207140000" (default null)
- [bookkeeping] extensions.lastAppVersion = "153.9.0" (default null)
- [bookkeeping] extensions.lastPlatformVersion = "153.9.0" (default null)
- [bookkeeping] extensions.lastTorBrowserVersion = "16.0.4" (default null)
- [bookkeeping] extensions.pendingOperations = false (default null)
- [bookkeeping] extensions.signatureCheckpoint = 1 (default null)
- [automation] extensions.update.enabled = false (default true)
- [automation] extensions.update.notifyUser = false (default null)
- [bookkeeping] extensions.webextensions.ExtensionStorageIDB.migrated.{73a6fe31-595d-460b-a920-fcc0f8843232} = true (default null)
- [bookkeeping] extensions.webextensions.uuids = "{\"{73a6fe31-595d-460b-a920-fcc0f8843232}\":\"bf38a5fa-9b0a-483a-812c-4b2633b2db49\"..." (default null)
- [automation] focusmanager.testmode = true (default false)
- [bookkeeping] gecko.handlerService.defaultHandlersVersion = 1 (default null)
- [automation] general.useragent.updates.enabled = false (default null)
- [automation] geo.wifi.scan = false (default null)
- [automation] hangmonitor.timeout = 0 (default null)
- [automation] idle.lastDailyNotification = -1 (default null)
- [bookkeeping] intl.language_notification.shown = true (default null)
- [automation] marionette.port = 33071 (default 2828)
- [automation] media.gmp.storage.version.observed = 1 (default null)
- [automation] media.sanity-test.disabled = true (default false)
- [bookkeeping] network.cookie.CHIPS.lastMigrateDatabase = 2 (default 0)
- [bookkeeping] network.cookie.validation.lastEpoch = 1 (default 0)
- [automation] network.proxy.socks_port = 38337 (default 9150)
- [automation] network.sntp.pools = "%(server)s" (default null)
- [automation] nimbus.profileId = "e261137d-fda9-4b4e-b5cf-5938cc58cbfc" (default null)
- [bookkeeping] pdfjs.enabledCache.state = true (default null)
- [bookkeeping] pdfjs.migrationVersion = 2 (default null)
- [bookkeeping] privacy.globalprivacycontrol.was_ever_enabled = true (default null)
- [bookkeeping] privacy.resistFingerprinting.letterboxing.didForceSize = true (default null)
- [bookkeeping] privacy.sanitize.pending = "[{\"id\":\"newtab-container\",\"itemsToClear\":[],\"options\":{}}]" (default null)
- [automation] remote.prefs.recommended = false (default true)
- [automation] services.settings.server = "data:,#remote-settings-dummy/v1" (default null)
- [bookkeeping] sidebar.visibility = "hide-sidebar" (default "always-show")
- [automation] startup.homepage_welcome_url = "about:blank" (default "")
- [automation] termsofuse.bypassNotification = true (default false)
- [bookkeeping] toolkit.profiles.storeID = "f76f1551" (default null)
- [automation] toolkit.startup.max_resumed_crashes = -1 (default 3)
- [automation] toolkit.telemetry.reportingpolicy.firstRun = false (default null)
- [bookkeeping] torbrowser.migration.version = 9 (default null)

Exit code for this run: 1 (1 = a qualification case FAILed, 3 = none failed but one is BLOCKED / NOT RUN / missing, 0 = no FAIL/BLOCKED/NOT RUN; controls excluded)

## Controls (never counted as a qualification pass)
- NOT RUN in this run (--no-controls): detector power is not shown by this report
