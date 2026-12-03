export const ALLOWED_URLS: readonly { readonly prefix: string; readonly reason: string }[];
export function scanBundle(distDir: string, srcDir?: string, viteConfigPath?: string, approvedOrigin?: string): string[];
export function scanSourceSinks(text: string, fileName: string): string[];
/** True when the text contains the Vite `import.meta.env` object fingerprint (BASE_URL, MODE, DEV and PROD keys together). */
export function hasViteEnvObject(text: string): boolean;
