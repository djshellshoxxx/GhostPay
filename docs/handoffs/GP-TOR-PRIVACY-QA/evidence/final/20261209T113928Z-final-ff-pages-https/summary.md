# Firefox ESR (NOT Tor Browser) qualification 20261209T113928Z-final-ff-pages-https

Browser: Firefox ESR 153.9.0 (NOT Tor Browser) 153.9.0 (build 20261202012535); origin variant: pages-https; artifact files: 18; synthetic onion: n/a

Scope: ordinary Firefox ESR compatibility only. These are NOT Tor Browser results; Firefox has no security levels, no first-party isolation key and no Tor fingerprinting protections.

TLS: environment trust augmentation (NOT a security-level change; production uses GitHub's real certificate); hosts djshellshoxxx.github.io, rpc.torqa-synthetic.example; artifact served under /GhostPay/ with none extra headers.

| case | Firefox ESR (no levels) |
|---|---|
| FF-PREFS | PASS |
| FF-LOAD | PASS |
| FF-ASSETS | PASS |
| FF-CSP | PASS |
| FF-CSP-RESTORE | PASS |
| FF-NAV | FAIL |
| FF-INVOICE | PASS |
| FF-IMPORT | PASS |
| FF-QR | PASS |
| FF-QR-DECODE | PASS |
| FF-QR-IMAGE | PASS |
| FF-BACKUP | PASS |
| FF-RESTORE | PASS |
| FF-OFFLINE | PASS |
| FF-WALLET | PASS |
| FF-UNSUPPORTED | PASS |
| FF-LOCK | PASS |
| FF-RPC-CONSENT | PASS |
| FF-IDLE | FAIL |
| FF-DIRECT | PASS |
| FF-DNS | PASS |

## Levels
- Firefox ESR (no levels): slider=n/a custom(at start)=n/a restartedToApplyLevel=false js=true wasm=true; SOCKS app=25 browser-internal=587 other=0; off-origin app connections: 0; other-key/unattributed connections (fail closed): 3; strace findings: 4 (not present in the idle-browser baseline: 0)
  - pref diff (user vs default branch, after restore): {"automation":94,"browser-reset-at-runtime":2,"equal-to-default":10,"bookkeeping":32}; verdict PASS
  - FF-NAV FAIL: app connected beyond the onion origin during navigation [includes 1 unattributed SOCKS connection(s): plain Firefox has no isolation key and the destination was not seen in the idle-browser baseline, so this may be Firefox background traffic; failed closed, not proof that the app connected]
  - FF-IDLE FAIL: off-origin connection while idle

## Pref neutralization
Before restore: {"automation":94,"security":6,"equal-to-default":8,"bookkeeping":31}; restored to default-branch value: 3; cleared (no default exists): 3

### Remaining differences at start (Firefox ESR (no levels)), non-equal only
- [automation] app.normandy.api_url = "" (default "https://normandy.cdn.mozilla.net/api/v1")
- [automation] app.normandy.first_run = false (default true)
- [automation] app.normandy.migrationsApplied = 12 (default null)
- [automation] app.update.auto = false (default true)
- [automation] app.update.checkInstallTime = false (default true)
- [automation] app.update.disabledForTesting = true (default null)
- [automation] app.update.enabled = false (default null)
- [automation] app.update.lastUpdateTime.browser-cleanup-thumbnails = 0 (default null)
- [automation] app.update.lastUpdateTime.region-update-timer = 0 (default null)
- [automation] app.update.lastUpdateTime.rs-experiment-loader-timer = 1796816388 (default null)
- [automation] app.update.lastUpdateTime.xpi-signature-verification = 0 (default null)
- [automation] app.update.service.enabled = false (default null)
- [automation] browser.aboutwelcome.enabled = false (default true)
- [automation] browser.bookmarks.restore_default_bookmarks = false (default null)
- [browser-reset-at-runtime] browser.contentblocking.category = "standard" (default null)
- [automation] browser.dom.window.dump.enabled = true (default false)
- [automation] browser.download.dir = "/tmp/claude-0/s/514763226977/scratchpad/final-runs/20261209T113928Z-final-ff-pag..." (default null)
- [automation] browser.download.folderList = 2 (default 1)
- [automation] browser.download.viewableInternally.typeWasRegistered.avif = true (default null)
- [automation] browser.download.viewableInternally.typeWasRegistered.webp = true (default null)
- [automation] browser.helperApps.neverAsk.saveToDisk = "application/json,application/octet-stream,text/plain" (default "")
- [bookkeeping] browser.migration.version = 175 (default null)
- [automation] browser.newtabpage.activity-stream.asrouter.providers.cfr = "null" (default "{\"id\":\"cfr\",\"enabled\":true,\"type\":\"remote-settings\",\"collection\":\"cfr\",\"updateCy...")
- [automation] browser.newtabpage.activity-stream.asrouter.providers.cfr-fxa = "null" (default null)
- [automation] browser.newtabpage.activity-stream.asrouter.providers.message-groups = "null" (default "{\"id\":\"message-groups\",\"enabled\":true,\"type\":\"remote-settings\",\"collection\":\"mes...")
- [automation] browser.newtabpage.activity-stream.asrouter.providers.messaging-experiments = "null" (default "{\"id\":\"messaging-experiments\",\"enabled\":true,\"type\":\"remote-experiments\",\"update...")
- [automation] browser.newtabpage.activity-stream.asrouter.providers.snippets = "null" (default null)
- [automation] browser.newtabpage.activity-stream.asrouter.providers.whats-new-panel = "null" (default null)
- [automation] browser.newtabpage.activity-stream.discoverystream.config = "[]" (default "{\"collapsible\":true,\"enabled\":true}")
- [automation] browser.newtabpage.activity-stream.feeds.snippets = false (default null)
- [automation] browser.newtabpage.activity-stream.feeds.telemetry = false (default true)
- [automation] browser.newtabpage.activity-stream.fxaccounts.endpoint = "" (default "https://accounts.firefox.com/")
- [automation] browser.newtabpage.activity-stream.impressionId = "{ca72a4d9-5998-45d4-aa55-c39054bbd06b}" (default null)
- [automation] browser.newtabpage.activity-stream.newtabWallpapers.user.enabled.migrated = true (default null)
- [automation] browser.newtabpage.activity-stream.telemetry = false (default true)
- [automation] browser.newtabpage.activity-stream.tippyTop.service.endpoint = "" (default null)
- [automation] browser.newtabpage.storageVersion = 1 (default null)
- [bookkeeping] browser.pageActions.persistedActions = "{\"ids\":[\"bookmark\"],\"idsInUrlbar\":[\"bookmark\"],\"idsInUrlbarPreProton\":[],\"versio..." (default null)
- [bookkeeping] browser.pagethumbnails.storage_version = 3 (default null)
- [bookkeeping] browser.proton.toolbar.version = 3 (default 0)
- [automation] browser.safebrowsing.provider.mozilla.lastupdatetime = "1796816388107" (default null)
- [automation] browser.safebrowsing.provider.mozilla.nextupdatetime = "1796837988107" (default "1")
- [automation] browser.sessionstore.resume_from_crash = false (default true)
- [automation] browser.shell.checkDefaultBrowser = false (default true)
- [automation] browser.startup.couldRestoreSession.count = 1 (default 0)
- [automation] browser.startup.homepage_override.mstone = "ignore" (default null)
- [automation] browser.startup.lastColdStartupCheck = 1796816389 (default null)
- [automation] browser.startup.page = 0 (default 1)
- [automation] browser.termsofuse.prefMigrationCheck = true (default null)
- [bookkeeping] browser.uiCustomization.state = "{\"placements\":{\"widget-overflow-fixed-list\":[],\"unified-extensions-area\":[],\"nav..." (default "")
- [automation] browser.uitour.enabled = false (default true)
- [automation] browser.urlbar.placeholderName = "Google" (default null)
- [bookkeeping] browser.urlbar.quicksuggest.migrationVersion = 7 (default null)
- [automation] browser.warnOnQuit = false (default true)
- [bookkeeping] browser.webapps.checkForUpdates = 0 (default null)
- [automation] captchadetection.lastSubmission = 1796816 (default null)
- [automation] datareporting.dau.cachedUsageProfileGroupID = "858ab2e8-c2bf-4004-a0de-62134902bd9f" (default null)
- [automation] datareporting.dau.cachedUsageProfileID = "8a36aff5-4520-4762-bf8b-4f62b1496970" (default null)
- [automation] datareporting.healthreport.documentServerURI = "http://%(server)s/dummy/healthreport/" (default null)
- [automation] datareporting.healthreport.logging.consoleEnabled = false (default null)
- [automation] datareporting.healthreport.service.enabled = false (default null)
- [automation] datareporting.healthreport.service.firstRun = false (default null)
- [automation] datareporting.healthreport.uploadEnabled = false (default true)
- [automation] datareporting.policy.dataSubmissionEnabled = false (default true)
- [automation] datareporting.policy.dataSubmissionPolicyBypassNotification = true (default false)
- [automation] devtools.console.stdout.chrome = true (default false)
- [bookkeeping] distribution.iniFile.exists.appversion = "153.9.0" (default null)
- [bookkeeping] distribution.iniFile.exists.value = true (default null)
- [bookkeeping] distribution.mozilla-official.bookmarksProcessed = true (default null)
- [automation] dom.file.createInChild = true (default false)
- [browser-reset-at-runtime] dom.forms.autocomplete.formautofill = true (default false)
- [automation] dom.ipc.reportProcessHangs = false (default true)
- [bookkeeping] extensions.activeThemeID = "default-theme@mozilla.org" (default null)
- [bookkeeping] extensions.blocklist.pingCountVersion = 0 (default null)
- [bookkeeping] extensions.colorway-builtin-themes-cleanup = 1 (default null)
- [bookkeeping] extensions.databaseSchema = 37 (default null)
- [bookkeeping] extensions.getAddons.databaseSchema = 6 (default null)
- [bookkeeping] extensions.installDistroAddons = false (default null)
- [bookkeeping] extensions.lastAppBuildId = "20261202012535" (default null)
- [bookkeeping] extensions.lastAppVersion = "153.9.0" (default null)
- [bookkeeping] extensions.lastPlatformVersion = "153.9.0" (default null)
- [bookkeeping] extensions.pendingOperations = false (default null)
- [automation] extensions.pictureinpicture.enable_picture_in_picture_overrides = true (default null)
- [bookkeeping] extensions.signatureCheckpoint = 1 (default null)
- [automation] extensions.update.enabled = false (default true)
- [automation] extensions.update.notifyUser = false (default null)
- [bookkeeping] extensions.webextensions.uuids = "{\"formautofill@mozilla.org\":\"4972620a-acf0-4149-823b-b101bd429abf\",\"ipp-activato..." (default null)
- [automation] focusmanager.testmode = true (default false)
- [bookkeeping] gecko.handlerService.defaultHandlersVersion = 1 (default null)
- [automation] general.useragent.updates.enabled = false (default null)
- [automation] geo.wifi.scan = false (default null)
- [automation] hangmonitor.timeout = 0 (default null)
- [automation] idle.lastDailyNotification = -1 (default null)
- [automation] marionette.port = 42951 (default 2828)
- [automation] media.gmp-manager.updateEnabled = false (default null)
- [automation] media.gmp.storage.version.observed = 1 (default null)
- [automation] media.sanity-test.disabled = true (default false)
- [bookkeeping] network.cookie.CHIPS.lastMigrateDatabase = 2 (default 0)
- [bookkeeping] network.cookie.validation.lastEpoch = 1 (default 0)
- [automation] network.manage-offline-status = false (default true)
- [automation] network.proxy.allow_hijacking_localhost = true (default false)
- [automation] network.proxy.socks = "127.0.0.1" (default "")
- [automation] network.proxy.socks_port = 44963 (default 0)
- [automation] network.proxy.socks_remote_dns = true (default false)
- [automation] network.proxy.type = 1 (default 5)
- [automation] network.sntp.pools = "%(server)s" (default null)
- [automation] nimbus.firstUpdateComplete = true (default false)
- [automation] nimbus.migrations.after-remote-settings-update = 0 (default null)
- [automation] nimbus.migrations.after-store-initialized = 4 (default null)
- [automation] nimbus.migrations.init-started = 1 (default null)
- [automation] nimbus.profileId = "f8033f90-00a2-432e-ba96-0e4f6a90cc13" (default null)
- [bookkeeping] pdfjs.enabledCache.state = true (default null)
- [bookkeeping] pdfjs.migrationVersion = 2 (default null)
- [bookkeeping] privacy.bounceTrackingProtection.hasMigratedUserActivationData = true (default false)
- [bookkeeping] privacy.sanitize.pending = "[{\"id\":\"newtab-container\",\"itemsToClear\":[],\"options\":{}}]" (default null)
- [bookkeeping] privacy.trackingprotection.allow_list.hasMigratedCategoryPrefs = true (default false)
- [automation] remote.prefs.recommended = false (default true)
- [automation] services.settings.server = "data:,#remote-settings-dummy/v1" (default null)
- [automation] services.sync.engine.addresses.available = true (default false)
- [bookkeeping] sidebar.visibility = "hide-sidebar" (default "always-show")
- [automation] startup.homepage_welcome_url = "" (default "about:welcome")
- [automation] termsofuse.bypassNotification = true (default false)
- [bookkeeping] toolkit.profiles.storeID = "f56b2adb" (default null)
- [automation] toolkit.startup.max_resumed_crashes = -1 (default 3)
- [automation] toolkit.telemetry.cachedClientID = "21b235d3-957b-4db3-a447-5054b5729543" (default null)
- [automation] toolkit.telemetry.cachedProfileGroupID = "7bbea757-64ba-4d87-bfd4-a16a23b08530" (default null)
- [automation] toolkit.telemetry.reportingpolicy.firstRun = false (default null)
- [automation] toolkit.telemetry.unified = false (default true)

Exit code for this run: 1 (1 = a qualification case FAILed, 3 = none failed but one is BLOCKED / NOT RUN / missing, 0 = no FAIL/BLOCKED/NOT RUN; controls excluded)

## Controls (never counted as a qualification pass)
- CTRL-CSP-DETECTOR [positive-control] n/a (Firefox has no security levels): DETECTOR WORKS
- CTRL-PROXIED-NOT-FLAGGED [negative-control] n/a (Firefox has no security levels): NOT FLAGGED (correct)
- CTRL-MUTATION-PROXY-TYPE-0 [mutation] n/a (Firefox has no security levels): DETECTED (detector works; plain Firefox honours proxy.type=0)
- CTRL-MUTATION-DIRECT-CONNECT [mutation] n/a (Firefox has no security levels): DETECTED (detector works)
- CTRL-MUTATION-DNS [mutation] n/a (Firefox has no security levels): NOT DISCRIMINATING: the same DNS destination is in the idle-browser baseline (the browser resolves names itself); strace cannot attribute a lookup to the page
