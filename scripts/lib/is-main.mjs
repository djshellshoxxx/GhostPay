// True when the module is the program node was started with. Node resolves symlinks for import.meta.url but keeps them
// in process.argv[1], so both sides are resolved here: compared as text, a script in a symlinked checkout runs nothing
// and exits 0. apps/web/scripts/isMain.mjs is the same function, because the web images do not copy scripts/.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function isMain(moduleUrl) {
  if (process.argv[1] === undefined) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false; // argv[1] names no file (node -e), so no program was started from one.
  }
}
