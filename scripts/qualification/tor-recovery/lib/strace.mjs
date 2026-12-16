// Parser for `strace -f` output (strace 6.8 text format). It answers two qualification questions without trusting the
// traced program: did it try to reach a non-local network endpoint, and which paths and bytes did it write.
// Unknown address families fail closed (reported as external).

const INET = new Set(['AF_INET', 'AF_INET6']);
const WRITE_FLAGS = /\bO_(?:WRONLY|RDWR|CREAT|TRUNC|APPEND)\b/;
// Path syscalls whose last quoted argument is the path that gets created, replaced or removed.
const PATH_WRITE_CALLS = new Set([
  'creat', 'rename', 'renameat', 'renameat2', 'unlink', 'unlinkat', 'rmdir', 'mkdir', 'mkdirat', 'symlink', 'symlinkat', 'link',
  'linkat', 'truncate',
]);
const OPEN_CALLS = new Set(['open', 'openat', 'openat2']);

/** 'local' for unix sockets, netlink and loopback; everything else (including unknown families) is 'external'. */
export function classifyAddress({ family, address }) {
  if (family === 'AF_UNIX' || family === 'AF_NETLINK') return 'local';
  if (family === 'AF_INET') return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(address ?? '') ? 'local' : 'external';
  if (family === 'AF_INET6') {
    const a = (address ?? '').toLowerCase();
    return a === '::1' || /^::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(a) ? 'local' : 'external';
  }
  return 'external';
}

function sockaddrs(text) {
  const out = [];
  for (const m of text.matchAll(/\{sa_family=(AF_\w+)([^}]*)\}/g)) {
    const [, family, rest] = m;
    const entry = { family };
    if (family === 'AF_INET') {
      entry.address = /sin_addr=inet_addr\("([^"]*)"\)/.exec(rest)?.[1];
      entry.port = Number(/sin_port=htons\((\d+)\)/.exec(rest)?.[1]);
    } else if (family === 'AF_INET6') {
      entry.address = /inet_pton\(AF_INET6, "([^"]*)"/.exec(rest)?.[1];
      entry.port = Number(/sin6_port=htons\((\d+)\)/.exec(rest)?.[1]);
    } else if (family === 'AF_UNIX') {
      entry.path = /sun_path=@?"([^"]*)"/.exec(rest)?.[1];
    }
    out.push(entry);
  }
  return out;
}

/** Decodes the C escapes strace prints inside a quoted string. */
function unescapeC(s) {
  const bytes = [];
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c !== '\\') {
      bytes.push(...Buffer.from(c, 'utf8'));
      continue;
    }
    const n = s[++i];
    if (n === 'n') bytes.push(10);
    else if (n === 't') bytes.push(9);
    else if (n === 'r') bytes.push(13);
    else if (n === 'v') bytes.push(11);
    else if (n === 'f') bytes.push(12);
    else if (n === 'a') bytes.push(7);
    else if (n === 'b') bytes.push(8);
    else if (n === 'x') {
      bytes.push(parseInt(s.slice(i + 1, i + 3), 16));
      i += 2;
    } else if (n >= '0' && n <= '7') {
      let digits = n;
      while (digits.length < 3 && s[i + 1] >= '0' && s[i + 1] <= '7') digits += s[++i];
      bytes.push(parseInt(digits, 8));
    } else bytes.push(...Buffer.from(n ?? '', 'utf8'));
  }
  return Buffer.from(bytes);
}

const QUOTED = /"((?:[^"\\]|\\.)*)"(\.\.\.)?/g;

function quotedStrings(text) {
  return [...text.matchAll(QUOTED)].map((m) => ({ raw: m[1], truncated: m[2] === '...' }));
}

function parseResult(text) {
  // strace pads the result column with spaces after a resumed call, so match the last ")<spaces>= value" pair.
  let at = -1;
  for (const m of text.matchAll(/\)\s+=\s+/g)) at = m.index;
  if (at < 0) return { args: text.replace(/\)$/, ''), result: undefined };
  const args = text.slice(0, at);
  const m = /^\)\s+=\s+(-?\d+|\?|0x[0-9a-f]+)(?:\s+([A-Z][A-Z0-9_]+))?/.exec(text.slice(at));
  const failed = m !== null && m[2] !== undefined && m[1] === '-1';
  return { args, result: m === null ? undefined : failed ? m[2] : m[1] };
}

/**
 * @param {string} text raw strace output (`-f` pid prefixes optional)
 * @returns {{
 *   inetSockets: number,
 *   external: {syscall: string, family: string, address?: string, port?: number, result?: string}[],
 *   local: {syscall: string, family: string, address?: string, port?: number, path?: string, result?: string}[],
 *   writes: {pid: string, syscall: string, path: string, result?: string}[],
 *   reads: {pid: string, syscall: string, path: string, result?: string}[],
 *   execs: {pid: string, path: string}[],
 *   accessedBy: (exe: RegExp) => {pid: string, exe: string, syscall: string, path: string}[],
 *   exeOf: (pid: string) => string | undefined,
 *   writeEvents: {pid: string, fd: number, data: Buffer, target?: string, kind: 'file'|'pipe'|'socket'|'other'|'unknown'}[],
 *   fileWriteEvents: () => {pid: string, fd: number, data: Buffer, target: string}[],
 *   fdWrites: Map<number, Buffer>,
 *   truncatedWrites: number,
 * }}
 */
export function parseStrace(text) {
  const exeByPid = new Map();
  const parentOf = new Map();
  /** Executable running in `pid` now: its own latest execve, else its parent's (a forked child has not exec'd yet). */
  const exeNow = (pid) => {
    for (let at = pid, hops = 0; at !== undefined && hops < 64; at = parentOf.get(at), hops++) if (exeByPid.has(at)) return exeByPid.get(at);
    return undefined;
  };
  const out = {
    inetSockets: 0, external: [], local: [], writes: [], reads: [], execs: [], writeEvents: [], fdWrites: new Map(), truncatedWrites: 0,
    exeNow, exeByPid, parentOf,
    exeOf: (pid) => exeNow(pid),
    /** Payloads written to a path on a file system. Needs `strace -y`; without it no write can be attributed to a file. */
    fileWriteEvents: () => out.writeEvents.filter((e) => e.kind === 'file'),
    /** Reads and writes (successful or not) made by processes whose executable at that moment matches `exe`. */
    accessedBy(exe) {
      return [...out.reads, ...out.writes].filter((a) => a.exe !== undefined && exe.test(a.exe));
    },
  };
  const pending = new Map();
  for (const rawLine of text.split('\n')) {
    if (rawLine === '') continue;
    const pidMatch = /^(\d+)\s+(.*)$/.exec(rawLine);
    const pid = pidMatch?.[1] ?? '0';
    let line = pidMatch === null ? rawLine : pidMatch[2];
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    const resumed = /^<\.\.\. \w+ resumed>(.*)$/.exec(line);
    if (resumed !== null) {
      const head = pending.get(pid);
      if (head === undefined) continue;
      pending.delete(pid);
      line = head + resumed[1];
    } else if (line.endsWith('<unfinished ...>')) {
      pending.set(pid, line.slice(0, -'<unfinished ...>'.length).replace(/,\s*$/, ''));
      continue;
    }
    const call = /^(\w+)\((.*)$/.exec(line);
    if (call === null) continue;
    const syscall = call[1];
    const { args, result } = parseResult(call[2] + '');
    handle(out, pid, syscall, args, result);
  }
  return out;
}

function handle(out, pid, syscall, args, result) {
  if (syscall === 'socket' || syscall === 'socketpair') {
    const domain = /^(AF_\w+)/.exec(args)?.[1];
    if (domain !== undefined && INET.has(domain)) out.inetSockets++;
    return;
  }
  if (syscall === 'connect' || syscall === 'bind' || syscall === 'sendto' || syscall === 'sendmsg' || syscall === 'sendmmsg') {
    let found = [];
    if (syscall === 'connect' || syscall === 'bind') found = sockaddrs(args).slice(0, 1);
    else if (syscall === 'sendto') found = sockaddrs(args).slice(-1);
    else {
      // msg_name={...}: only the explicit destination, never the iov payload.
      const named = /msg_name=(\{sa_family=[^}]*\})/.exec(args);
      found = named === null ? [] : sockaddrs(named[1]);
    }
    for (const entry of found) {
      const record = { syscall, ...entry, result };
      (classifyAddress(entry) === 'local' ? out.local : out.external).push(record);
    }
    return;
  }
  if (syscall === 'execve') {
    const path = quotedStrings(args)[0];
    if (path !== undefined && result === '0') {
      const exe = unescapeC(path.raw).toString('utf8');
      out.execs.push({ pid, path: exe });
      out.exeByPid.set(pid, exe);
    }
    return;
  }
  if (syscall === 'clone' || syscall === 'clone3' || syscall === 'fork' || syscall === 'vfork') {
    if (/^\d+$/.test(result ?? '') && Number(result) > 0) out.parentOf.set(result, pid);
    return;
  }
  if (OPEN_CALLS.has(syscall)) {
    const path = quotedStrings(args)[0];
    if (path === undefined) return;
    const entry = { pid, exe: out.exeNow(pid), syscall, path: unescapeC(path.raw).toString('utf8'), result };
    (WRITE_FLAGS.test(args) ? out.writes : out.reads).push(entry);
    return;
  }
  if (PATH_WRITE_CALLS.has(syscall)) {
    const strings = quotedStrings(args);
    const path = strings[strings.length - 1];
    if (path !== undefined) out.writes.push({ pid, exe: out.exeNow(pid), syscall, path: unescapeC(path.raw).toString('utf8'), result });
    return;
  }
  if (syscall === 'write' || syscall === 'pwrite64') {
    const fd = Number(/^(\d+)/.exec(args)?.[1]);
    const payload = quotedStrings(args)[0];
    if (payload === undefined || Number.isNaN(fd)) return;
    record(out, pid, fd, unescapeC(payload.raw), payload.truncated, targetOf(args));
    return;
  }
  if (syscall === 'writev' || syscall === 'pwritev') {
    const fd = Number(/^(\d+)/.exec(args)?.[1]);
    const target = targetOf(args);
    for (const m of args.matchAll(/iov_base="((?:[^"\\]|\\.)*)"(\.\.\.)?/g)) record(out, pid, fd, unescapeC(m[1]), m[2] === '...', target);
  }
}

/** `5</tmp/x>` (strace -y) -> `/tmp/x`; `8<UNIX:[1->2,"/s"]>` -> `UNIX:[1->2,"/s"]`. */
function targetOf(args) {
  return /^\d+<(.*?)>(?=,\s)/.exec(args)?.[1];
}

function kindOf(target) {
  if (target === undefined) return 'unknown';
  if (target.startsWith('/')) return 'file';
  if (target.startsWith('pipe:')) return 'pipe';
  if (/^(?:socket|UNIX|TCP|UDP|TCPv6|UDPv6|NETLINK|PACKET):/.test(target)) return 'socket';
  return 'other';
}

function record(out, pid, fd, data, truncated, target) {
  if (truncated) out.truncatedWrites++;
  out.writeEvents.push({ pid, fd, data, target, kind: kindOf(target) });
  out.fdWrites.set(fd, Buffer.concat([out.fdWrites.get(fd) ?? Buffer.alloc(0), data]));
}
