import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { browserTrace } from './tor-driver-probe.mjs';

test('attributes only the recorded driver PID and exact successful UDP probe', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tor-qa-attribution-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'strace.txt');
  const probe = '123<geckodriver> connect(4<UDP:[456]>, {sa_family=AF_INET, sin_port=htons(0), sin_addr=inet_addr("127.0.0.1")}, 16) = 0';
  const others = [
    probe.replace('123<', '321<'), probe.replace('geckodriver', 'firefox'),
    probe.replace('UDP:', 'TCP:'), probe.replace('UDP:', 'UDPv6:'), probe.replace('connect(', 'sendto('),
    probe.replace('htons(0)', 'htons(53)'), probe.replace('htons(0)', 'htons(9150)'),
    probe.replace('127.0.0.1', '192.0.2.1'), probe.replace('= 0', '= -1 ECONNREFUSED'),
    probe.replace('= 0', '<unfinished ...>'), probe.replace('<geckodriver>', ''),
  ];
  const trace = [probe, ...others].join('\n');
  assert.equal(browserTrace(trace, path), trace);
  writeFileSync(path + '.driver-pid', 'unknown');
  assert.equal(browserTrace(trace, path), trace);
  writeFileSync(path + '.driver-pid', '123\n');
  assert.equal(browserTrace(trace, path), others.join('\n'));
});
