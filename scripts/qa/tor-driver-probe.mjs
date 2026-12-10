import { readFileSync } from 'node:fs';

// Only the traced driver process may own this exact successful IPv4 UDP connect. Keep the raw trace intact.
const driverProbe = /^\s*([1-9]\d*)<geckodriver>\s+connect\(\d+<UDP:\[[^\]\n>]+\]>,\s*\{sa_family=AF_INET,\s*sin_port=htons\(0\),\s*sin_addr=inet_addr\("127\.0\.0\.1"\)\},\s*16\)\s*=\s*0\s*$/;
export function browserTrace(text, tracePath) {
  let pid;
  try { pid = readFileSync(tracePath + '.driver-pid', 'utf8').trim(); } catch { return text; }
  if (!/^[1-9]\d*$/.test(pid)) return text;
  return text.split('\n').filter(line => driverProbe.exec(line)?.[1] !== pid).join('\n');
}
