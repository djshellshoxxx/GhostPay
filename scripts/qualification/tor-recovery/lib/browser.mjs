// Chromium lookup shared by the fixture generator and the reader driver. Chromium is a stand-in engine used only
// because it is installed here: nothing it shows is Tor Browser evidence.
import { existsSync } from 'node:fs';

/** `GHOSTPAY_CHROMIUM` wins, then the system image's Playwright symlink; undefined lets Playwright use its own cache. */
export function chromiumPath() {
  if (process.env.GHOSTPAY_CHROMIUM) return process.env.GHOSTPAY_CHROMIUM;
  return existsSync('/opt/pw-browsers/chromium') ? '/opt/pw-browsers/chromium' : undefined;
}
