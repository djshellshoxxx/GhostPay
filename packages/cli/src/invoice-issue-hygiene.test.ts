import { describe, expect, it } from 'vitest';
import { run } from './index.js';
import { allOutput, KEY_HEX, makeIo, SIGNER, SPEC, stdoutJson } from './fixtures.testutil.js';

// Signed by the sources of 1ed6a24a0, before the issue-time character rule: U+F8FF, U+2800 and U+06DD in the text.
const OLD_LINK = [
  '#gpi=v1.eyJhbGciOiJub25lIiwiaW52Ijp7ImFtb3VudFBvbGljeSI6eyJtb2RlIjoiZmlhdF9xdW90ZSJ9LCJjaGFpbklkIjo4NDUzLCJleH',
  'BpcmVzQXQiOjE4MDAwMDM2MDAsImZlZVBvbGljeSI6InBheWVyX3BheXMiLCJmaWF0Ijp7ImN1cnJlbmN5IjoiVVNEIiwibWlub3JVbml0cyI6',
  'IjEwMCJ9LCJsaW5lSXRlbXMiOlt7ImRlc2NyaXB0aW9uIjoiYe-jv2LioIBj251kIiwicXVhbnRpdHkiOiIxIiwidW5pdE1pbm9yVW5pdHMiOi',
  'IxMDAifV0sIm1lbW8iOiJh76O_YuKggGPbnWRcbmHvo79i4qCAY9udZCIsIm1ldGFBZGRyZXNzIjoic3Q6ZXRoOjB4MDJmOTMwOGEwMTkyNThj',
  'MzEwNDkzNDRmODVmODlkNTIyOWI1MzFjODQ1ODM2Zjk5YjA4NjAxZjExM2JjZTAzNmY5MDJlNDkzZGJmMWMxMGQ4MGYzNTgxZTQ5MDQ5MzBiMT',
  'QwNGNjNmMxMzkwMGVlMDc1ODQ3NGZhOTRhYmU4YzRjZDEzIiwibm9uY2UiOiI5Y2MxODlmNjczYTBjNjZlZTg0M2VlMjFmY2VlZjEzMSIsInF1',
  'b3RlIjp7ImV4cGlyZXNBdCI6MTgwMDAwMDYwMCwibWF4U2xpcHBhZ2VCcHMiOjUwLCJzb3VyY2UiOiJjaGFpbmxpbms6ZXRoLXVzZCIsInRpbW',
  'VzdGFtcCI6MTgwMDAwMDAwMH0sInNjaGVtZUlkIjoxLCJzaWduZXIiOiIwMjVjYmRmMDY0NmU1ZGI0ZWFhMzk4ZjM2NWYyZWE3YTBlM2Q0MTli',
  'N2UwMzMwZTM5Y2U5MmJkZGVkY2FjNGY5YmMiLCJ0YXgiOnsibWlub3JVbml0cyI6IjAiLCJyYXRlQnBzIjowfSwidG9rZW4iOiJuYXRpdmUiLC',
  'J2IjoxfSwic2lnIjoiODk3OGUwMzNiZGFhYTJlZGVlZDNiYTZlMjg0ZWJkNzdhM2FmMjBmZTVhNjljODQxNDNkNTg3MzFlOTU0MDEwZDFkNWU2',
  'MDlhMjQ0YjFhYTA4MmM0YWRkYzMxYzlkMDY4OGRkOWIxODIwNWNiZGE0NDhkZTE1NDZkYzgwMDNmN2EifQ',
].join('');

const hidden = { ...SPEC, signer: SIGNER, memo: 'a\uF8FFb' };

describe('invoice issue-time character rule', () => {
  it('create refuses a hidden character, signed or not', async () => {
    for (const key of [[], ['--key-file', 'key.txt']]) {
      const io = makeIo({ 'spec.json': JSON.stringify(hidden), 'key.txt': KEY_HEX });
      expect(await run(['invoice', 'create', '--in', 'spec.json', ...key, '--out', 'out.json', '--json'], io)).toBe(1);
      expect(allOutput(io)).toContain('FORBIDDEN_CHARACTER');
      expect(io.files.has('out.json')).toBe(false);
    }
  });

  it('sign refuses a hand-written invoice with a hidden character', async () => {
    const unsigned = { v: 1, schemeId: 1, nonce: '00'.repeat(16), ...hidden };
    const io = makeIo({ 'in.json': JSON.stringify(unsigned), 'key.txt': KEY_HEX });
    expect(await run(['invoice', 'sign', '--in', 'in.json', '--key-file', 'key.txt', '--out', 'out.json', '--json'], io)).toBe(1);
    expect(allOutput(io)).toContain('FORBIDDEN_CHARACTER');
    expect(io.files.has('out.json')).toBe(false);
  });

  it('create and sign accept Arabic number text', async () => {
    const memo = '\u0600\u0661\u0662 \u06DD\u0663';
    const io = makeIo({ 'spec.json': JSON.stringify({ ...SPEC, memo }), 'key.txt': KEY_HEX });
    expect(await run(['invoice', 'create', '--in', 'spec.json', '--key-file', 'key.txt', '--out', 'out.json'], io)).toBe(0);
    expect(JSON.parse(io.files.get('out.json') as string)).toMatchObject({ invoice: { memo } });
  });

  it('verify still reads a link signed before the rule', async () => {
    const io = makeIo({ 'link.txt': OLD_LINK });
    expect(await run(['invoice', 'verify', '--in', 'link.txt', '--json'], io)).toBe(0);
    expect(stdoutJson(io)).toMatchObject({ ok: true, signatureValid: true });
  });
});
