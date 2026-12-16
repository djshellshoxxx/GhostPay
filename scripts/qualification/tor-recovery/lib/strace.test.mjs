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

test('every file access carries the pid that made it, and execve maps pids to executables', () => {
  const t = parseStrace(lines(
    '10  execve("/opt/pw-browsers/chromium-1243/chrome-linux64/chrome", ["chrome", "--headless"], 0x7ffd /* 30 vars */) = 0',
    '10  openat(AT_FDCWD, "/tmp/usb/reader.html", O_RDONLY|O_CLOEXEC) = 5',
    '11  execve("/usr/bin/node", ["node", "x.mjs"], 0x7ffd /* 5 vars */) = 0',
    '11  openat(AT_FDCWD, "/repo/node_modules/a.js", O_RDONLY|O_CLOEXEC) = 6',
    '11  openat(AT_FDCWD, "/tmp/out", O_WRONLY|O_CREAT, 0600) = 7',
  ));
  assert.deepEqual(t.execs, [{ pid: '10', path: '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome' }, { pid: '11', path: '/usr/bin/node' }]);
  assert.deepEqual(t.reads.map((r) => [r.pid, r.path]), [['10', '/tmp/usb/reader.html'], ['11', '/repo/node_modules/a.js']]);
  assert.deepEqual(t.writes.map((w) => [w.pid, w.path]), [['11', '/tmp/out']]);
  assert.deepEqual(t.accessedBy(/chrome$/).map((a) => a.path), ['/tmp/usb/reader.html']);
  assert.deepEqual(t.accessedBy(/node$/).map((a) => a.path), ['/repo/node_modules/a.js', '/tmp/out']);
});

test('a failed execve is not recorded as a started program', () => {
  const t = parseStrace(lines('10  execve("/nope", ["x"], 0x7ffd /* 3 vars */) = -1 ENOENT (No such file or directory)'));
  assert.deepEqual(t.execs, []);
});

test('forked children (zygote-style, no execve of their own) inherit the executable of their parent', () => {
  const t = parseStrace(lines(
    '10  execve("/opt/chrome", ["chrome"], 0x7ffd /* 3 vars */) = 0',
    '10  clone(child_stack=NULL, flags=CLONE_CHILD_CLEARTID|CLONE_CHILD_SETTID|SIGCHLD, child_tidptr=0x7f) = 11',
    '11  openat(AT_FDCWD, "/usb/reader.html", O_RDONLY|O_CLOEXEC) = 5',
    '11  clone3({flags=CLONE_VM|CLONE_FS, exit_signal=SIGCHLD, stack=0x7f, stack_size=0x1000}, 88) = 12',
    '12  openat(AT_FDCWD, "/usb/journal.txt", O_RDONLY|O_CLOEXEC) = 6',
    '12  execve("/usr/bin/other", ["other"], 0x7ffd /* 3 vars */) = 0',
    '12  openat(AT_FDCWD, "/etc/other", O_RDONLY) = 7',
    '13  openat(AT_FDCWD, "/unknown/parent", O_RDONLY) = 8',
  ));
  assert.deepEqual(t.accessedBy(/chrome$/).map((a) => a.path), ['/usb/reader.html', '/usb/journal.txt']);
  assert.deepEqual(t.accessedBy(/other$/).map((a) => a.path), ['/etc/other']);
  assert.equal(t.exeOf('11'), '/opt/chrome');
  assert.equal(t.exeOf('13'), undefined);
});

test('a clone that fails creates no child', () => {
  const t = parseStrace(lines('10  clone(child_stack=NULL, flags=SIGCHLD) = -1 EAGAIN (Resource temporarily unavailable)', '10  execve("/x", [], 0x1 /* 1 var */) = 0'));
  assert.equal(t.exeOf('99'), undefined);
});

test('with strace -y each write event names its target and is classed as file, pipe, socket or other', () => {
  const t = parseStrace(lines(
    '100  write(5</tmp/box/home/x.txt>, "canary-in-a-file", 16) = 16',
    '100  write(1<pipe:[123]>, "out", 3) = 3',
    '100  write(7<socket:[55]>, "ipc", 3) = 3',
    '100  write(8<UNIX:[1->2,"/tmp/x/sock"]>, "ipc2", 4) = 4',
    '100  writev(6</tmp/box/home/y>, [{iov_base="aa", iov_len=2}, {iov_base="bb", iov_len=2}], 2) = 4',
    '100  write(9<anon_inode:[eventfd]>, "\\1\\0\\0\\0\\0\\0\\0\\0", 8) = 8',
    '100  pwrite64(10</tmp/box/tmp/z>, "zz", 2, 0) = 2',
  ));
  assert.deepEqual(t.writeEvents.map((e) => [e.target, e.kind]), [
    ['/tmp/box/home/x.txt', 'file'], ['pipe:[123]', 'pipe'], ['socket:[55]', 'socket'], ['UNIX:[1->2,"/tmp/x/sock"]', 'socket'],
    ['/tmp/box/home/y', 'file'], ['/tmp/box/home/y', 'file'], ['anon_inode:[eventfd]', 'other'], ['/tmp/box/tmp/z', 'file'],
  ]);
  assert.deepEqual(t.fileWriteEvents().map((e) => [e.target, e.data.toString('latin1')]), [
    ['/tmp/box/home/x.txt', 'canary-in-a-file'], ['/tmp/box/home/y', 'aa'], ['/tmp/box/home/y', 'bb'], ['/tmp/box/tmp/z', 'zz'],
  ]);
});

test('without strace -y the target is unknown and nothing is mistaken for a file write', () => {
  const t = parseStrace(lines('100  write(5, "abc", 3) = 3'));
  assert.deepEqual(t.writeEvents.map((e) => [e.target, e.kind]), [[undefined, 'unknown']]);
  assert.deepEqual(t.fileWriteEvents(), []);
});
