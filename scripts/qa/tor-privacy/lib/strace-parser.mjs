// Parses `strace -f -qq -v -s 0 -e trace=connect,sendto,sendmsg,sendmmsg` output and classifies network destinations.
// Anything AF_INET/AF_INET6 that is not loopback to an allowed port is a DIRECT-CONNECTION finding; port 53 is a DNS finding.
// sendmsg (msg_name) and sendmmsg (one msg_name per entry; needs -v so strace does not abbreviate the array) carry the
// destination of unconnected UDP sends, so every address on such a line is taken. AF_UNIX / AF_NETLINK and failed-syscall
// details are ignored (only the destination address matters).

const SYSCALL = /\b(connect|sendto|sendmsg|sendmmsg)\(/;
const RE4 = /\{sa_family=AF_INET, sin_port=htons\((\d+)\), sin_addr=inet_addr\("([^"]+)"\)/g;
const RE6 = /\{sa_family=AF_INET6, sin6_port=htons\((\d+)\),(?: sin6_flowinfo=htonl\(\d+\),)? sin6_addr=inet_pton\(AF_INET6, "([^"]+)"\)/g;

/** Returns [{syscall, family, ip, port, line}] for every IP destination in the trace. */
export function parseStrace(text) {
  const out = [];
  for (const line of String(text).split('\n')) {
    const s = SYSCALL.exec(line);
    if (!s) continue;
    const ev = line.replace(/^(\[pid\s+)?\d+\]?\s*/, '').slice(0, 200);
    for (const [re, family] of [[RE4, 'AF_INET'], [RE6, 'AF_INET6']]) {
      for (const m of line.slice(s.index).matchAll(re)) out.push({ syscall: s[1], family, ip: m[2], port: Number(m[1]), line: ev });
    }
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
