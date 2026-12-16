// node --test scripts/qualification/tor-recovery/lib/strace.test.mjs
// The parser decides whether a run attempted any non-local network traffic and which paths it opened for writing.
// Every line below is shaped like real `strace -f` output from strace 6.8 (captured while qualifying Chromium and Node).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyAddress, parseStrace } from './strace.mjs';

const lines = (...l) => l.join('\n') + '\n';

test('an external IPv4 connect is reported even when the kernel refused it', () => {
  const t = parseStrace(lines(
    '2195  socket(AF_INET, SOCK_STREAM|SOCK_CLOEXEC|SOCK_NONBLOCK, IPPROTO_IP) = 21',
    '2195  connect(21, {sa_family=AF_INET, sin_port=htons(443), sin_addr=inet_addr("1.1.1.1")}, 16) = -1 ENETUNREACH (Network is unreachable)',
  ));
  assert.equal(t.inetSockets, 1);
  assert.deepEqual(t.external.map((e) => [e.syscall, e.address, e.port, e.result]), [['connect', '1.1.1.1', 443, 'ENETUNREACH']]);
});

test('loopback, unix and netlink endpoints are local, never external', () => {
  const t = parseStrace(lines(
    '10  connect(33, {sa_family=AF_UNIX, sun_path="/run/dbus/system_bus_socket"}, 29) = -1 ENOENT (No such file or directory)',
    '10  connect(5, {sa_family=AF_INET, sin_port=htons(9222), sin_addr=inet_addr("127.0.0.1")}, 16) = 0',
    '10  connect(6, {sa_family=AF_INET6, sin6_port=htons(9222), sin6_flowinfo=htonl(0), inet_pton(AF_INET6, "::1", &sin6_addr), sin6_scope_id=0}, 28) = 0',
    '10  sendto(37, [{nlmsg_len=17, nlmsg_type=RTM_GETLINK}], 17, 0, {sa_family=AF_NETLINK, nl_pid=0, nl_groups=00000000}, 12) = 17',
  ));
  assert.deepEqual(t.external, []);
  assert.equal(t.local.length, 4);
});

test('an external IPv6 sendto and an external sendmsg are both found', () => {
  const t = parseStrace(lines(
    '7  sendto(9, "\\0\\1", 2, MSG_NOSIGNAL, {sa_family=AF_INET6, sin6_port=htons(53), sin6_flowinfo=htonl(0), inet_pton(AF_INET6, "2001:4860:4860::8888", &sin6_addr), sin6_scope_id=0}, 28) = 2',
    '7  sendmsg(9, {msg_name={sa_family=AF_INET, sin_port=htons(53), sin_addr=inet_addr("8.8.8.8")}, msg_namelen=16, msg_iov=[{iov_base="x", iov_len=1}], msg_iovlen=1, msg_controllen=0, msg_flags=0}, 0) = 1',
  ));
  assert.deepEqual(t.external.map((e) => [e.syscall, e.address]), [['sendto', '2001:4860:4860::8888'], ['sendmsg', '8.8.8.8']]);
});

test('sendmsg with msg_name=NULL (a connected socket) has no endpoint of its own', () => {
  const t = parseStrace(lines('3  sendmsg(4, {msg_name=NULL, msg_namelen=0, msg_iov=[{iov_base="\\20", iov_len=1}], msg_iovlen=1, msg_controllen=0, msg_flags=0}, 0) = 1'));
  assert.deepEqual(t.external, []);
  assert.equal(t.local.length, 0);
});

test('unfinished and resumed calls from -f are joined before classification', () => {
  const t = parseStrace(lines(
    '2426  connect(21, {sa_family=AF_INET, sin_port=htons(80), sin_addr=inet_addr("93.184.216.34")}, 16 <unfinished ...>',
    '2427  getpid()                       = 2427',
    '2426  <... connect resumed>)           = -1 ENETUNREACH (Network is unreachable)',
  ));
  assert.deepEqual(t.external.map((e) => [e.address, e.port, e.result]), [['93.184.216.34', 80, 'ENETUNREACH']]);
});

test('IPv4-mapped loopback is local, other mapped addresses are external', () => {
  assert.equal(classifyAddress({ family: 'AF_INET6', address: '::ffff:127.0.0.1' }), 'local');
  assert.equal(classifyAddress({ family: 'AF_INET6', address: '::ffff:10.0.0.1' }), 'external');
  assert.equal(classifyAddress({ family: 'AF_INET', address: '127.255.0.9' }), 'local');
  assert.equal(classifyAddress({ family: 'AF_INET', address: '10.0.0.1' }), 'external');
  assert.equal(classifyAddress({ family: 'AF_INET', address: '0.0.0.0' }), 'external');
  assert.equal(classifyAddress({ family: 'AF_PACKET' }), 'external', 'an unknown family must fail closed');
});

test('paths opened for writing are listed; read-only opens are not', () => {
  const t = parseStrace(lines(
    '1  openat(AT_FDCWD, "/tmp/out.json", O_WRONLY|O_CREAT|O_TRUNC|O_CLOEXEC, 0666) = 3',
    '1  openat(AT_FDCWD, "/etc/hosts", O_RDONLY|O_CLOEXEC) = 4',
    '1  openat(AT_FDCWD, "/tmp/x", O_RDWR|O_CREAT|O_EXCL, 0600) = 5',
    '1  creat("/tmp/c", 0644) = 6',
    '1  rename("/tmp/a", "/tmp/b") = 0',
    '1  unlink("/tmp/gone") = 0',
    '1  mkdir("/tmp/dir", 0777) = 0',
  ));
  assert.deepEqual(t.writes.map((w) => [w.syscall, w.path]).sort(), [
    ['creat', '/tmp/c'], ['mkdir', '/tmp/dir'], ['openat', '/tmp/out.json'], ['openat', '/tmp/x'], ['rename', '/tmp/b'], ['unlink', '/tmp/gone'],
  ]);
  assert.deepEqual(t.reads.map((r) => r.path), ['/etc/hosts']);
});

test('failed opens still count as an attempt but carry the error', () => {
  const t = parseStrace(lines('1  openat(AT_FDCWD, "/ro/file", O_WRONLY|O_CREAT, 0666) = -1 EACCES (Permission denied)'));
  assert.deepEqual(t.writes.map((w) => [w.path, w.result]), [['/ro/file', 'EACCES']]);
});

test('write payloads are captured per fd with escapes decoded, so a secret split by strace escaping is still found', () => {
  const t = parseStrace(lines(
    '1  write(1, "{\\"ok\\":true}\\n", 12) = 12',
    '1  write(7, "line1\\nSECRET\\x41\\0", 14) = 14',
    '1  pwrite64(8, "abc"..., 4096, 0) = 4096',
  ));
  assert.equal(t.fdWrites.get(1).toString('latin1'), '{"ok":true}\n');
  assert.equal(t.fdWrites.get(7).toString('latin1'), 'line1\nSECRETA\0');
  assert.equal(t.truncatedWrites, 1, 'a payload cut by strace -s is reported so a clean scan is never over-claimed');
});

test('exec and exit lines do not confuse the parser', () => {
  const t = parseStrace(lines('2199  +++ exited with 0 +++', '2200  --- SIGCHLD {si_signo=SIGCHLD, si_code=CLD_EXITED} ---', ''));
  assert.deepEqual(t.external, []);
  assert.deepEqual(t.writes, []);
});
