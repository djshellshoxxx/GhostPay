/** Shared cap for the browser worker and the default HTTP artifact loader, applied after content decoding. */
const MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;

export async function readArtifactResponse(response: Response): Promise<Uint8Array> {
  const length = response.headers.get('content-length');
  if (length !== null && (!/^[0-9]+$/.test(length.trim()) || Number(length) > MAX_ARTIFACT_BYTES)) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error('artifact size');
  }
  if (response.body === null) {
    // Native fetch has no bytes in this case. Retain the default loader's non-streaming adapter support.
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length > MAX_ARTIFACT_BYTES) throw new Error('artifact size');
    return bytes;
  }

  const reader = response.body.getReader();
  let bytes = new Uint8Array(0);
  let used = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return used === bytes.length ? bytes : bytes.slice(0, used);
      const next = used + value.byteLength;
      if (next > MAX_ARTIFACT_BYTES) {
        void reader.cancel().catch(() => undefined);
        throw new Error('artifact size');
      }
      if (next > bytes.length) {
        const capacity = Math.min(MAX_ARTIFACT_BYTES, Math.max(next, bytes.length * 2));
        const grown = new Uint8Array(capacity);
        grown.set(bytes.subarray(0, used));
        bytes = grown;
      }
      bytes.set(value, used);
      used = next;
    }
  } finally {
    reader.releaseLock();
  }
}
