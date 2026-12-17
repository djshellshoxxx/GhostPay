# Native stress campaign

| step | status | wall ms | note |
|---|---|---|---|
| ST-LAUNCH-CYCLES | PASS | 76795 | 50 launch/load/close cycles: 0 leftover processes, 0 pending requests, 0 unauthorized network effects |
| ST-CONCURRENT-OFFLINE | PASS | 28927 | 100/100 invoices created across 5 tabs while toggling offline/online; no unauthorized traffic |
| ST-FREEZE-RESUME | PASS | 5764 | 50 frozen/active cycles during an in-flight synthetic RPC: one request only (no retry), page recovered, second Test connected, 0 unauthorized |
| ST-STORAGE-QUOTA | PASS | 7379 | storage full: errors visible, existing settings and vault records intact, invoice and backup export still work, no unauthorized traffic; sub-check Ind... |
| ST-INTERRUPTED-DOWNLOAD | PASS | 6960 | 3 denied/cancelled downloads, then a retry produced a valid encrypted keystore that verified in-app; app state unchanged |
| ST-REVOKE-IN-FLIGHT | PASS | 30539 | 5 revocations during an in-flight RPC: answer discarded (no Connected shown), 0 further requests or connections |
| ST-TOR-LAUNCH-CYCLES | PASS | 92675 | 10 Tor Browser launch/quit cycles: app rendered every time, pref-diff PASS (no security-class pref left non-default) every cycle, 0 leftover browser p... |

- ST-STORAGE-QUOTA sub-check indexedDbQuota: NOT RUN (Storage.overrideQuotaForOrigin(quotaSize 1) did not make IndexedDB reject the write (recor...)

- ST-INTERRUPTED-DOWNLOAD sub-check observation: OBSERVATION (app wording, not a harness defect): after the browser cancelled/denied the download the app status still read "Encrypted keystore downloaded" in al...
