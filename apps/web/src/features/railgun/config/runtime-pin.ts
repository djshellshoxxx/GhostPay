/** SHA-256 of the `manifest.json` of the runtime, 64 lowercase hex, from `VITE_GHOSTPAY_RAILGUN_RUNTIME_SHA256`. Null: no runtime is installed. */
export function runtimePin(value: string | undefined): string | null {
  return value !== undefined && /^[0-9a-f]{64}$/.test(value) ? value : null;
}
