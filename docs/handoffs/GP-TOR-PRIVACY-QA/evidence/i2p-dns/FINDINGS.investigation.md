> **Skeptic corrections. Read these first.** An independent check re-ran 9 batches of 10 sessions × 24 navigations.
>
> - **"Same entry as address bar or bookmark": refuted for the address bar.** Typing `http://…` gave 0 lookups in 480
>   navigations. Bookmark-like loads (`openTrustedLinkIn`) did trigger it: 9 lookups in 240 navigations. WebDriver navigation
>   uses its own load path, so the original QA hit is largely tied to how the harness opens pages.
> - **"Part of HTTPS-First": holds only as an on/off switch.** HTTPS-First never upgraded a load here.
>   `dom.security.https_first_for_unknown_suffixes=true` reduced the lookups to 1 in 240 navigations, in one batch. The most
>   likely source is therefore HTTPS-First's handling of unknown suffixes such as `.i2p`. The call site is still unproven.
> - **"Weakens nothing" (`network.dns.disabled=true`): unverified.** It suits only a profile where all traffic goes through
>   the proxy, and the proxy must be given as an IP address.
> - **Confirmed:**
>   - the component and its timing;
>   - the page is not the cause;
>   - `network.dns.native_https_query=false` stops it (reproduced);
>   - the non-mitigating prefs;
>   - Tor Browser 16.0.4: 0 lookups in 60 sessions;
>   - the app cannot prevent it;
>   - every count.
>
> Paths below point to the investigator's scratch run directories, which are not part of the repository. The tallies are
> included here.

# b32.i2p system-DNS queries in Firefox behind an HTTP proxy: attribution (lane GP-TOR-PRIVACY-QA)

Runs: 2026-12-09, 10:08-11:20 UTC. Everything is in `/tmp/claude-0/s/514763226977/scratchpad/i2p-dns/`.
The repo was not edited. No I2P router, no I2P network, no new network route. A test-only local HTTP proxy observer
(copy of `scripts/qa/tor-privacy/lib/http-proxy-observer.mjs`) stands in for the user's router proxy and serves one
synthetic host, `7qgioqgc6b3xg6pp2xmtx7xoh5nlnempran7dcmtnkjxfoiqatba.b32.i2p`.

## Short answer

1. **Who sends it.** Firefox's own networking code in the parent process, as part of **HTTPS-First**
   (`dom.security.https_first`, on by default). When a top-level navigation to `http://<b32>.b32.i2p/` is started
   from the browser side (WebDriver navigation here; same entry as address bar or bookmark), Firefox sometimes asks
   the resolver for the host's **HTTPS record (DNS type 65)**. It does so on the main thread, after
   `http-on-opening-request` and **before the channel has resolved its proxy**, so the proxy setting is not consulted.
   The query goes to the system resolver through the native HTTPS-record path.
2. **Not the GhostPay page.** A script-free page with no links and no subresources reproduces it at the same rate.
   On first navigations the DNS packet leaves before the first request for the host reaches the proxy.
3. **What stops it.** `network.dns.disabled=true` (zero DNS packets of any name, page still loads through the
   proxy), or `network.dns.native_https_query=false` (zero packets for the b32 name; other Firefox lookups remain).
   Prefetch, predictor, speculative-connection, ECH, Alt-Svc, HTTPS-RR-upgrade and `network.trr.mode=5` settings do
   **not** stop it.
4. **Tor Browser 16.0.4.** Does not apply: no DNS packet and no HTTPS-record request for the b32 name in 60
   sessions, including a control with DNS enabled. As shipped it does not load the page through an HTTP proxy at all.
5. **App side.** Nothing in the static app can prevent it. Precise reasons below.

Confidence: high that it is browser-level and tied to HTTPS-First and the native HTTPS-record lookup (causal
on/off runs). The exact C++ call site was not identified (release build, no symbols). What decides whether a
given navigation performs the lookup (about 5% do here) was not identified.

## Evidence

### Q1 component and trigger

Correlated example, `runs/q2-long/ff-min-stock-02` (minimal page, first navigation), `moz.excerpts.txt` and
`strace.dns.txt`:

```
10:22:00.058639 Main Thread  nsHttpChannel::AsyncOpen [this=7f8b7f8f5600]   (called from marionette navigate.sys.mjs)
10:22:00.059609 Main Thread  NotifyObservers event="http-on-opening-request"
10:22:00.073223 Main Thread  nsHostResolver Resolving host [<b32>.b32.i2p]<^partitionKey=(https,b32.i2p)> type 65
10:22:00.076146 Main Thread  nsHttpChannel::ResolveProxy
10:22:00.076575 Main Thread  nsHttpChannel::OnProxyAvailable
10:22:00.076742 DNS Resolver #1  Calling getaddrinfo for host [<b32>.b32.i2p]   (byType on DNS thread)
10:22:00.079730 tid 28610  sendto(67, "...47qgioqgc6...\3b32\3i2p\0\0A\0\1", 78)   <- qtype bytes 00 41 = 65 (HTTPS)
10:22:00.172    first request for the host arrives at the proxy observer
```

- All **116** resolver requests for the b32 host seen in Firefox sessions (all configurations) were type 65, on the
  parent main thread, with the HTTPS-record origin suffix `partitionKey=(https,b32.i2p)`, and all 116 came after
  `http-on-opening-request` and before `ResolveProxy` of the same document channel. Flags are not "speculative".
- **Type A queries for the b32 host: 0** in every Firefox session here. In strace output the HTTPS qtype byte 0x41
  prints as the letter `A` (`\0\0A\0\1`); that may explain an earlier "A" reading, but that was not checked against
  the earlier raw data.
- Causal check (attribution only, not a recommendation): `dom.security.https_first=false` gives **0 requests in 240
  navigations** (10 sessions), against 9/240 (minimal page) and 14/240 (app page) with stock prefs.
- Trigger: browser-initiated top-level navigation. With the first navigation by WebDriver and the next 23 by page
  script (`location.href=`, same site), lookups occurred only on the WebDriver navigation (2 at index 0, 0 in 230
  content-initiated). Mouse hover, idle, favicon, session restore and page script were not triggers: the lookup
  is bound to the document channel open. Hover and idle were not run as separate cases.
- Not involved (prefs changed, lookups continued): DNS prefetch, speculative connections, ECH, HTTPS-RR as Alt-Svc,
  HTTPS-RR upgrade, TRR. No JavaScript in Firefox's omni.ja requests HTTPS records, so the caller is C++.
- The connectivity service's own probes (`example.org`, `ipv4only.arpa`, `cloudflare-dns.com` type 65) and
  `firefox.settings.services.mozilla.com` are separate and expected Firefox background lookups.
- Why it looked intermittent: only some navigations do the lookup (39 in 760 stock navigations, 5.1%), and after
  one query the resolver caches the failure, so most sessions show a single packet.

### Q2 GhostPay page versus minimal page (stock prefs, Firefox ESR 153.9.0)

"Packet" means a DNS query for the b32 name seen in `sendto` payloads. "Requests" are resolver calls in MOZ_LOG.

| Run set | Page | Sessions | Length | Navigations | Sessions with packet | Packets | Requests |
|---|---|---|---|---|---|---|---|
| `runs/q2-long` | GhostPay lean artifact | 10 | 115-116 s | 140 | 5 | 5 HTTPS | 7 |
| `runs/q2-long` | minimal, script-free | 10 | 115 s | 140 | 7 | 7 HTTPS | 9 |
| `runs/matrix` | GhostPay lean artifact | 10 | 52-90 s | 240 | 6 | 6 HTTPS | 14 |
| `runs/matrix` | minimal, script-free | 10 | 52-53 s | 240 | 7 | 7 HTTPS | 9 |

Total stock: 25 of 40 sessions with a packet. In the 20 lookups at a session's first navigation that produced a
packet, the packet preceded the first proxy request for the host every time (6 to 572 ms, proxy time approximate).
Full original flow with logging (`runs/assess1`, patched copy of `i2p-assess.mjs`): control-main had 3 requests and
1 HTTPS packet, the other four sessions none.

### Q3 settings, same shape for every row (10 sessions x 24 navigations, 52 s, minimal page unless noted)

| Config (`runs/matrix/<name>-NN`) | Extra prefs | Sessions with b32 packet | b32 packets | Resolver requests |
|---|---|---|---|---|
| ff-min-stock | none | 7/10 | 7 | 9 |
| ff-app-stock (app page) | none | 6/10 | 6 | 14 |
| **ff-min-dnsdisabled** | `network.dns.disabled=true` | **0/10** | 0 | 3 (blocked before the wire) |
| **ff-min-nativehttps_off** | `network.dns.native_https_query=false` | **0/10** | 0 | 8 (blocked before the wire) |
| **ff-app-nativehttps_off** (app page) | same | **0/10** | 0 | 6 |
| ff-min-specset | `network.dns.disablePrefetch=true`, `disablePrefetchFromHTTPS=true`, `network.prefetch-next=false`, `network.http.speculative-parallel-limit=0`, `network.predictor.enabled=false` | 4/10 | 4 | 9 |
| ff-min-upgrade_rr_off | `network.dns.upgrade_with_https_rr=false` | 8/10 | 8 | 10 |
| ff-min-altsvc_rr_off | `network.dns.use_https_rr_as_altsvc=false` | 6/10 | 6 | 8 |
| ff-min-ech_off | `network.dns.echconfig.enabled=false`, `network.dns.http3_echconfig.enabled=false` | 5/10 | 5 | 8 |
| ff-min-allrr_off | the four prefs of the previous three rows | 6/10 | 6 | 6 |
| ff-min-trr5 | `network.trr.mode=5` | 5/10 | 5 | 10 |
| ff-min-ATTRIB_httpsfirst_off | `dom.security.https_first=false` (weakens security, attribution only) | 0/10 | 0 | 0 |
| ff-min-stock_contentnav | none, navigations 2-24 by page script | 2/10 | 2 | 2 (both at the WebDriver navigation) |
| ff-min-ATTRIB_etp_prefs_changed_classifier_still_ran | tracking-protection prefs off (did not disable the classifier; uninformative) | 5/10 | 5 | 7 |

With `network.dns.disabled=true`: no DNS packet of any name and no non-loopback `connect()` in 10 sessions, and
the page loaded in 240 of 240 navigations. Stock sessions also show Firefox itself resolving and connecting
directly to `firefox.settings.services.mozilla.com` (151.101.x.91:443), bypassing the proxy; that disappears too.
`network.dns.native_https_query=false` leaves those other lookups in place.
No `.i2p` counterpart of `network.dns.blockDotOnion` exists in this build (pref list read from libxul).

### Q4 Tor Browser 16.0.4 (engine 153.9.0), same proxy prefs, same session shape

| Config | Result |
|---|---|
| `runs/matrix/tb-min-asis` (proxy prefs only) | Page never loads (0/240). The Tor domain isolator turns the configured proxy into `socks://127.0.0.1:<port>` without remote DNS, HTTPS-Only upgrades to https, the browser tries to resolve the name itself and `network.dns.disabled=true` blocks it (240 type A resolver requests, **0 packets**), error `dnsNotFound`. |
| `tb-min-nontor_httpallowed`, `tb-app-nontor_httpallowed` (`extensions.torbutton.use_nontor_proxy=true`, HTTPS-Only and HTTPS-First off) | Page loads through the HTTP proxy (240/240 each). 0 requests, 0 packets. |
| `tb-min-nontor_httpallowed_dnsenabled_CONTROL` (also `network.dns.disabled=false`) | 0 requests, 0 packets. |
| `runs/matrix2/tb-min-nontor_httpsfirst_on` (non-Tor proxy pref, HTTPS-Only off, **HTTPS-First left on**, `network.dns.disabled=true` as shipped) | Page loads (240/240). 0 requests, 0 packets, no DNS packet of any name. |
| `runs/matrix2/tb-min-nontor_httpsfirst_on_dnsenabled_CONTROL` (same plus `network.dns.disabled=false`, control only) | Page loads (240/240). 0 requests, 0 packets, no DNS packet of any name. |

Reading: no query for the b32 name left Tor Browser in any configuration (60 sessions). The last two rows keep
HTTPS-First on and still show no resolver request at all, even with DNS enabled, so Tor Browser's configuration
does not perform this lookup; which of its settings is responsible was not identified. Independently, its shipped
`network.dns.disabled=true` is the setting that gave zero packets in Firefox.
Making Tor Browser load an `http://*.i2p` page needed two changes that weaken it (non-Tor proxy pref and HTTPS-Only
off); a per-site HTTPS-Only exception set through the permission manager did not take effect in automation.

### Q5 can the static app avoid it

No.
- The lookup is issued by the browser for the navigated URL's host before the request is sent and before proxy
  resolution. On a first visit no byte of the app has been received yet.
- It happens identically for a page with no script, no links and no subresources.
- It is not DNS prefetch, preconnect or a speculative connection, so `<meta http-equiv="x-dns-prefetch-control">`,
  `rel` attributes, removing links, a service worker or response headers have nothing to act on. (The meta tag was
  not tested; the statement follows from the lookup preceding the response and from the prefetch prefs not mattering.)
- A static site cannot set browser prefs. The only app-side action is documentation: tell I2P users which browser
  settings are needed. That is the owner's call and was not drafted here.

## Recommendation for I2P compatibility (user's own browser and router)

For a Firefox-family profile pointed at the router's HTTP proxy (`network.proxy.type=1`, http and ssl proxy
`127.0.0.1:4444`, `network.proxy.failover_direct=false`):

1. `network.dns.disabled=true`. Verified here: no system DNS at all, page works through the proxy. It weakens
   nothing; the proxy must be given as an IP literal.
2. If that is not acceptable, `network.dns.native_https_query=false` and keep DNS-over-HTTPS off
   (`network.trr.mode=5`). Verified for the system resolver only. With DoH on, HTTPS-record lookups would go to the
   DoH provider instead; that path was not tested.
3. Do not rely on prefetch, predictor or speculative-connection settings for this. Do not turn HTTPS-First off as
   the fix.
4. `network.proxy.allow_bypass=false` is worth reviewing for the direct Mozilla connections; not tested here.

App side: none.

## Limitations

- The component is identified by behaviour (log position, record type, origin suffix, pref on/off), not by a
  symbolised stack. "HTTPS-First" means "disappears when `dom.security.https_first=false`".
- The per-navigation condition is unknown, so the 5% rate is specific to this machine. This sandbox's resolver
  fails type 65 queries. On a normal network the rate could be higher or lower; not measured.
- All navigations were WebDriver or page-script navigations. Address bar, bookmarks, link clicks to other sites,
  hover and idle were not driven separately.
- Zero-count rows are 10 sessions x 24 navigations each (20 sessions for `native_https_query`). At the stock rate,
  zero in 240 navigations by chance is well under 0.01% likely.
- Two lanes ran in parallel with other agents' browsers on 4 cores (load 5-12), which may shift the rate.
- geckodriver writes its own default prefs; `remote.prefs.recommended=false` as in the repo harness.
- One Firefox ESR build, one Tor Browser build, Linux, one synthetic host. No real I2P router or eepsite, no I2P
  browser bundle, no Chromium.
- DNS packets were read from `sendto`/`sendmsg`/`sendmmsg` payloads (`strace -f -tt -s 512`); raw traces were
  reduced to the DNS lines (`strace.dns.txt`) and deleted. Raw MOZ_LOG files were deleted except in probe dirs;
  `moz.excerpts.txt` keeps the lines around each lookup.

## How to rerun

```
source /tmp/claude-0/s/514763226977/scratchpad/env.sh
cd /tmp/claude-0/s/514763226977/scratchpad/i2p-dns/h
# one session
xvfb-run -a node session.mjs --out ../runs/x --label s1 --browser ff --page min \
  --prefs '{"network.dns.disabled":true}' --log 'timestamp,sync,nsHostResolver:5,nsHttp:4' \
  --sched 0,2,4,6 --end 10 [--keeplog 1] [--navmode js]
# N sessions, K in parallel, then counts
./batch.sh ../runs/x 10 4 ff-min-stock -- --browser ff --page min --prefs '{}' --sched "$(seq -s, 0 2 46)" --end 52
python3 tally.py ../runs/x
```

Scripts: `h/session.mjs`, `h/batch.sh`, `h/matrix.sh`, `h/lane2.sh`, `h/tally.py`, `h/tbdiag.mjs`.
Counts: `runs/tally-q2-long.txt`, `runs/tally-matrix.txt`, per session `result.json`.
Probe dirs with full logs: `runs/probe1`, `runs/short-full` (first capture: `ff-app-4`), `runs/short-wide`,
`runs/probe-tb*`, `runs/probe-ncs`. `runs/discarded` holds one batch broken by a runner bug (not counted).
