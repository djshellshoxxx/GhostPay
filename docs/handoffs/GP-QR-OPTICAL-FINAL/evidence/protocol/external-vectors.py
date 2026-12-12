#!/usr/bin/env python3
"""Independent GPQ1 vector generator (Python stdlib only: zlib, hashlib, base64).

Written from the packages/qr-exchange README "Chunk format" section, not from the TypeScript sources. Output is
embedded in src/protocol-model.testutil.ts (EXTERNAL_VECTORS) so the TypeScript reference model and the real
implementation are both checked against constants produced by a third implementation.

Run: python3 -I external-vectors.py > external-vectors.json
     python3 -I external-vectors.py --ts   (compact TypeScript const pasted at the end of protocol-model.testutil.ts)
"""
import base64
import sys
import hashlib
import json
import math
import zlib


def pattern(n: int) -> bytes:
    # Same deterministic fill as protocol-model.testutil.ts patternBytes().
    return bytes((i * 31 + (i >> 8) * 7 + 5) & 255 for i in range(n))


def crc_hex(text: str) -> str:
    return format(zlib.crc32(text.encode('ascii')) & 0xFFFFFFFF, '08x')


def encode(payload: bytes, chunk_chars=None):
    body = base64.urlsafe_b64encode(payload).rstrip(b'=').decode('ascii')
    explicit = chunk_chars is not None
    size = chunk_chars if explicit else 400
    if math.ceil(len(body) / size) > 64:
        if explicit:
            return None  # explicit size needing more than 64 chunks -> TOO_MANY_CHUNKS
        size = math.ceil(len(body) / 64)
    n = math.ceil(len(body) / size)
    session = hashlib.sha256(payload).hexdigest()[:16]
    frames = []
    for i in range(n):
        data = body[i * size:(i + 1) * size]
        frames.append(f'GPQ1/{session}/{i}/{n}/{crc_hex(f"{session}/{i}/{n}/{data}")}/{data}')
    return session, n, frames


crc_inputs = [
    '', 'a', 'abc', '123456789', 'The quick brown fox jumps over the lazy dog',
    'GPQ1', '0123456789abcdef/0/1/AAAA', '0123456789abcdef/63/64/' + 'A' * 700, '-_' * 50,
]
crc = [{'text': s, 'crc32': crc_hex(s)} for s in crc_inputs]

sizes = [1, 2, 3, 4, 5, 23, 24, 25, 299, 300, 301, 399, 400, 401, 1024, 4800, 16384, 32767, 32768]
chunk_chars_list = [None, 32, 33, 400, 700]
cases = []
for size in sizes:
    payload = pattern(size)
    for cc in chunk_chars_list:
        enc = encode(payload, cc)
        if enc is None:
            cases.append({'size': size, 'chunkChars': cc, 'tooManyChunks': True})
            continue
        session, n, frames = enc
        entry = {
            'size': size, 'chunkChars': cc, 'session': session, 'n': n,
            'framesSha256': hashlib.sha256('\n'.join(frames).encode('ascii')).hexdigest(),
            'maxFrameLen': max(len(f) for f in frames),
        }
        if size <= 25 or (size <= 301 and cc in (None, 32)):
            entry['frames'] = frames
        else:
            entry['first'] = frames[0]
            entry['last'] = frames[-1] if len(frames[-1]) < 120 else frames[-1][:100]  # last frame prefix only
        cases.append(entry)

sessions = [{'size': s, 'session': hashlib.sha256(pattern(s)).hexdigest()[:16]} for s in sizes]
doc = {'crc32': crc, 'sessions': sessions, 'cases': cases}
if '--ts' in sys.argv:
    print('export const EXTERNAL_VECTORS: ExternalVectors = ' + json.dumps(doc, separators=(',', ':')) + ';')
else:
    print(json.dumps(doc, indent=1))
