import test from 'node:test';
import assert from 'node:assert/strict';
import { parseStrace, classifyDestinations } from './lib/strace-parser.mjs';

const T = [
  '1234 connect(12, {sa_family=AF_INET, sin_port=htons(9150), sin_addr=inet_addr("127.0.0.1")}, 16) = -1 EINPROGRESS (Operation now in progress)',
  '[pid  55] connect(13, {sa_family=AF_INET, sin_port=htons(443), sin_addr=inet_addr("203.0.113.7")}, 16 <unfinished ...>',
  '1234 connect(9, {sa_family=AF_UNIX, sun_path="/run/x"}, 110) = 0',
  '1234 sendto(5, "", 0, MSG_NOSIGNAL, {sa_family=AF_INET6, sin6_port=htons(53), sin6_flowinfo=htonl(0), sin6_addr=inet_pton(AF_INET6, "fd00::1"), sin6_scope_id=0}, 28) = 33',
  '1234 connect(6, {sa_family=AF_INET6, sin6_port=htons(9150), sin6_flowinfo=htonl(0), sin6_addr=inet_pton(AF_INET6, "::1"), sin6_scope_id=0}, 28) = 0',
  '1234 connect(7, {sa_family=AF_INET, sin_port=htons(53), sin_addr=inet_addr("127.0.0.53")}, 16) = 0',
  '1234 connect(8, {sa_family=AF_INET, sin_port=htons(40000), sin_addr=inet_addr("127.0.0.1")}, 16) = 0',
  '1234 connect(3, {sa_family=AF_NETLINK, nl_pid=0, nl_groups=00000000}, 12) = 0',
  'garbage line', '',
].join('\n');

test('parseStrace extracts only IP destinations (v4, v6, unfinished lines), skipping AF_UNIX/NETLINK', () => {
  const d = parseStrace(T);
  assert.deepEqual(d.map((x) => `${x.syscall} ${x.ip}:${x.port}`), ['connect 127.0.0.1:9150', 'connect 203.0.113.7:443', 'sendto fd00::1:53', 'connect ::1:9150', 'connect 127.0.0.53:53', 'connect 127.0.0.1:40000']);
});
test('classifyDestinations: allowed loopback ports pass; direct, DNS and unlisted loopback ports are findings', () => {
  const { findings, allowed } = classifyDestinations(parseStrace(T), new Set([9150]));
  assert.equal(allowed, 2);
  assert.deepEqual(findings.map((f) => `${f.kind} ${f.ip}:${f.port}`), ['direct-connection 203.0.113.7:443', 'dns fd00::1:53', 'dns 127.0.0.53:53', 'loopback-unlisted 127.0.0.1:40000']);
});
test('classifyDestinations de-duplicates and reports nothing for a clean trace', () => {
  const line = '1 connect(1, {sa_family=AF_INET, sin_port=htons(8), sin_addr=inet_addr("8.8.8.8")}, 16) = 0\n';
  assert.equal(classifyDestinations(parseStrace(line.repeat(5)), new Set()).findings.length, 1);
  assert.deepEqual(classifyDestinations(parseStrace(T.split('\n')[0]), new Set([9150])).findings, []);
});
