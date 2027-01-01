/**
 * The RAILGUN view is off unless a full-profile build sets `VITE_GHOSTPAY_EXPERIMENTAL_RAILGUN=1`. The lean (Pages)
 * profile refuses to build with it (scripts/stoppedProducts.mjs). The flag only mounts the view: moving funds also needs
 * a runtime owner approval bound to the exact deployment (settlement-provider `evaluateBoundActivation`).
 * This helper does not decide whether the view is there: `railgunView` in `App.tsx` compares the variable itself (W6-SHARED-4).
 */
export const RAILGUN_FLAG = 'VITE_GHOSTPAY_EXPERIMENTAL_RAILGUN';

/** Reads only the one named variable: passing the whole `import.meta.env` object makes Vite inline every `VITE_*` value. */
export function isRailgunFeatureEnabled(
  env: Readonly<Record<string, unknown>> = { [RAILGUN_FLAG]: (import.meta.env.VITE_GHOSTPAY_EXPERIMENTAL_RAILGUN as unknown) },
): boolean {
  return env[RAILGUN_FLAG] === '1';
}
