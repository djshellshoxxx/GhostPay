// Parses `strace -f -qq -e trace=connect,sendto` output and classifies network destinations.
// Anything AF_INET/AF_INET6 that is not loopback to an allowed port is a DIRECT-CONNECTION finding; port 53 is a DNS finding.
// AF_UNIX / AF_NETLINK and failed-syscall details are ignored (only the destination address matters).

const RE4 = /(connect|sendto)\(.*?\{sa_family=AF_INET, sin_port=htons\((\d+)\), sin_addr=inet_addr\("([^"]+)"\)/;
const RE6 = /(connect|sendto)\(.*?\{sa_family=AF_INET6, sin6_port=htons\((\d+)\),(?: sin6_flowinfo=htonl\(\d+\),)? sin6_addr=inet_pton\(AF_INET6, "([^"]+)"\)/;

/** Returns [{syscall, family, ip, port, line}] for every IP destination in the trace. */
export function parseStrace(text) {
  const out = [];
  for (const line of String(text).split('\n')) {
    let m = RE4.exec(line); let family = 'AF_INET';
    if (!m) { m = RE6.exec(line); family = 'AF_INET6'; }
    if (!m) continue;
    out.push({ syscall: m[1], family, ip: m[3], port: Number(m[2]), line: line.replace(/^(\[pid\s+)?\d+\]?\s*/, '').slice(0, 200) });
  }
  return out;
}

const isLoop = (ip) => ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';

/**
 * Classifies destinations. allowedPorts: Set of loopback ports (observer, static server, geckodriver, marionette, ...).
 * Returns {findings:[{kind:'direct-connection'|'dns'|'loopback-unlisted', ...}], allowed: n}.
 */
export function classifyDestinations(dests, allowedPorts) {
  const findings = []; let allowed = 0; const seen = new Set();
  for (const d of dests) {
    let kind = null;
    if (d.port === 53) kind = 'dns';
    else if (isLoop(d.ip)) { if (allowedPorts.has(d.port)) { allowed++; continue; } kind = 'loopback-unlisted'; }
    else if (d.ip === '0.0.0.0' || d.ip === '::') { if (d.port === 0) continue; kind = 'direct-connection'; } // unspecified-address connect(): kernel treats as loopback; still report
    else kind = 'direct-connection';
    const key = `${kind}|${d.ip}|${d.port}|${d.syscall}`;
    if (seen.has(key)) continue; seen.add(key);
    findings.push({ kind, syscall: d.syscall, family: d.family, ip: d.ip, port: d.port, evidence: d.line });
  }
  return { findings, allowed };
}
