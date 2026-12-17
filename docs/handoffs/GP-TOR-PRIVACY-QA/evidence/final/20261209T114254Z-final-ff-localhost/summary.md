# Firefox ESR (NOT Tor Browser) qualification 20261209T114254Z-final-ff-localhost

Browser: Firefox ESR 153.9.0 (NOT Tor Browser) 153.9.0 (build 20261202012535); origin variant: localhost; artifact files: 18; synthetic onion: n/a

Scope: ordinary Firefox ESR compatibility only. These are NOT Tor Browser results; Firefox has no security levels, no first-party isolation key and no Tor fingerprinting protections.

| case | Firefox ESR (no levels) |
|---|---|
| FF-PREFS | PASS |
| FF-LOAD | PASS |
| FF-ASSETS | PASS |
| FF-CSP | PASS |
| FF-CSP-RESTORE | PASS |
| FF-NAV | PASS |
| FF-INVOICE | FAIL |
| FF-IMPORT | PASS |
| FF-QR | PASS |
| FF-QR-DECODE | PASS |
| FF-QR-IMAGE | NOT APPLICABLE |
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
- Firefox ESR (no levels): slider=n/a custom(at start)=n/a restartedToApplyLevel=false js=true wasm=true; SOCKS app=31 browser-internal=583 other=0; off-origin app connections: 0; other-key/unattributed connections (fail closed): 3; strace findings: 4 (not present in the idle-browser baseline: 0)
  - pref diff (user vs default branch, after restore): {"automation":94,"equal-to-default":10,"bookkeeping":31,"browser-reset-at-runtime":1}; verdict PASS
  - FF-INVOICE FAIL: off-origin app connection while creating the invoice [includes 1 unattributed SOCKS connection(s): plain Firefox has no isolation key and the destination was not seen in the idle-browser baseline, so this may be Firefox background traffic; failed closed, not proof that the app connected]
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
- [automation] app.update.lastUpdateTime.rs-experiment-loader-timer = 1796816594 (default null)
- [automation] app.update.lastUpdateTime.xpi-signature-verification = 0 (default null)
- [automation] app.update.service.enabled = false (default null)
- [automation] browser.aboutwelcome.enabled = false (default true)
- [automation] browser.bookmarks.restore_default_bookmarks = false (default null)
- [automation] browser.dom.window.dump.enabled = true (default false)
- [automation] browser.download.dir = "/tmp/claude-0/s/514763226977/scratchpad/final-runs/20261209T114254Z-final-ff-loc..." (default null)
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
- [automation] browser.newtabpage.activity-stream.impressionId = "{33ace824-003c-4ecd-860f-a175d09c3091}" (default null)
- [automation] browser.newtabpage.activity-stream.newtabWallpapers.user.enabled.migrated = true (default null)
- [automation] browser.newtabpage.activity-stream.telemetry = false (default true)
- [automation] browser.newtabpage.activity-stream.tippyTop.service.endpoint = "" (default null)
- [automation] browser.newtabpage.storageVersion = 1 (default null)
- [bookkeeping] browser.pageActions.persistedActions = "{\"ids\":[\"bookmark\"],\"idsInUrlbar\":[\"bookmark\"],\"idsInUrlbarPreProton\":[],\"versio..." (default null)
- [bookkeeping] browser.pagethumbnails.storage_version = 3 (default null)
- [bookkeeping] browser.proton.toolbar.version = 3 (default 0)
- [automation] browser.safebrowsing.provider.mozilla.lastupdatetime = "1796816594270" (default null)
- [automation] browser.safebrowsing.provider.mozilla.nextupdatetime = "1796838194270" (default "1")
- [automation] browser.sessionstore.resume_from_crash = false (default true)
- [automation] browser.shell.checkDefaultBrowser = false (default true)
- [automation] browser.startup.couldRestoreSession.count = 1 (default 0)
- [automation] browser.startup.homepage_override.mstone = "ignore" (default null)
- [automation] browser.startup.lastColdStartupCheck = 1796816595 (default null)
- [automation] browser.startup.page = 0 (default 1)
- [automation] browser.termsofuse.prefMigrationCheck = true (default null)
- [bookkeeping] browser.uiCustomization.state = "{\"placements\":{\"widget-overflow-fixed-list\":[],\"unified-extensions-area\":[],\"nav..." (default "")
- [automation] browser.uitour.enabled = false (default true)
- [automation] browser.urlbar.placeholderName = "Google" (default null)
- [bookkeeping] browser.urlbar.quicksuggest.migrationVersion = 7 (default null)
- [automation] browser.warnOnQuit = false (default true)
- [bookkeeping] browser.webapps.checkForUpdates = 0 (default null)
- [automation] captchadetection.lastSubmission = 1796816 (default null)
- [automation] datareporting.dau.cachedUsageProfileGroupID = "04a870a0-2b6b-45a0-80f0-2763643f5b08" (default null)
- [automation] datareporting.dau.cachedUsageProfileID = "f8013a87-d683-4896-b47a-70a3aec36704" (default null)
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
- [bookkeeping] extensions.webextensions.uuids = "{\"formautofill@mozilla.org\":\"ce71ba7e-234b-4559-a67c-4072505b1aef\",\"ipp-activato..." (default null)
- [automation] focusmanager.testmode = true (default false)
- [bookkeeping] gecko.handlerService.defaultHandlersVersion = 1 (default null)
- [automation] general.useragent.updates.enabled = false (default null)
- [automation] geo.wifi.scan = false (default null)
- [automation] hangmonitor.timeout = 0 (default null)
- [automation] idle.lastDailyNotification = -1 (default null)
- [automation] marionette.port = 36495 (default 2828)
- [automation] media.gmp-manager.updateEnabled = false (default null)
- [automation] media.gmp.storage.version.observed = 1 (default null)
- [automation] media.sanity-test.disabled = true (default false)
- [bookkeeping] network.cookie.CHIPS.lastMigrateDatabase = 2 (default 0)
- [bookkeeping] network.cookie.validation.lastEpoch = 1 (default 0)
- [automation] network.manage-offline-status = false (default true)
- [automation] network.proxy.allow_hijacking_localhost = true (default false)
- [automation] network.proxy.socks = "127.0.0.1" (default "")
- [automation] network.proxy.socks_port = 39793 (default 0)
- [automation] network.proxy.socks_remote_dns = true (default false)
- [automation] network.proxy.type = 1 (default 5)
- [automation] network.sntp.pools = "%(server)s" (default null)
- [automation] nimbus.firstUpdateComplete = true (default false)
- [automation] nimbus.migrations.after-remote-settings-update = 0 (default null)
- [automation] nimbus.migrations.after-store-initialized = 4 (default null)
- [automation] nimbus.migrations.init-started = 1 (default null)
- [automation] nimbus.profileId = "7a4b95d9-4fe0-4579-8b67-5eff28bc74b3" (default null)
- [bookkeeping] pdfjs.enabledCache.state = true (default null)
- [bookkeeping] pdfjs.migrationVersion = 2 (default null)
- [bookkeeping] privacy.bounceTrackingProtection.hasMigratedUserActivationData = true (default false)
- [bookkeeping] privacy.sanitize.pending = "[{\"id\":\"newtab-container\",\"itemsToClear\":[],\"options\":{}}]" (default null)
- [automation] remote.prefs.recommended = false (default true)
- [automation] services.settings.server = "data:,#remote-settings-dummy/v1" (default null)
- [automation] services.sync.engine.addresses.available = true (default false)
- [bookkeeping] sidebar.visibility = "hide-sidebar" (default "always-show")
- [automation] startup.homepage_welcome_url = "" (default "about:welcome")
- [automation] termsofuse.bypassNotification = true (default false)
- [bookkeeping] toolkit.profiles.storeID = "c8e41aca" (default null)
- [automation] toolkit.startup.max_resumed_crashes = -1 (default 3)
- [automation] toolkit.telemetry.cachedClientID = "c9d44283-2888-4cd8-af93-a6a09ae393f6" (default null)
- [automation] toolkit.telemetry.cachedProfileGroupID = "254cbebf-bed5-48e2-bf42-5ba79f189ed1" (default null)
- [automation] toolkit.telemetry.reportingpolicy.firstRun = false (default null)
- [automation] toolkit.telemetry.unified = false (default true)

Exit code for this run: 1 (1 = a qualification case FAILed, 3 = none failed but one is BLOCKED / NOT RUN / missing, 0 = no FAIL/BLOCKED/NOT RUN; controls excluded)

## Controls (never counted as a qualification pass)
- NOT RUN in this run (--no-controls): detector power is not shown by this report
