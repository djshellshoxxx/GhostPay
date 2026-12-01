import { createHash } from 'node:crypto';
import { realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import base from './vitest.config.mjs';
import { MUTATIONS, applyMutation, normalizeSource } from './lib/mutations.mjs';

const root = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const run = process.env.GP_TOOL_VALIDATION_RUN ?? '';
const id = process.env.GP_TOOL_MUTATION ?? '';
if (!/^mutation-[A-Za-z0-9-]+$/.test(run)) throw new Error('MUTATION_RUN_INVALID');
const directory = realpathSync(join(root, '.integration-fixtures', 'feature-qualification', run));
const offset = relative(root, directory);
if (offset.startsWith('..') || isAbsolute(offset)) throw new Error('MUTATION_OUTPUT_OUTSIDE_REPOSITORY');
const mutation = MUTATIONS.find((m) => m.id === id);
if (id !== 'none' && !mutation) throw new Error('MUTATION_UNKNOWN');
const hash = (text) => createHash('sha256').update(text).digest('hex');

export default {
  ...base,
  cacheDir: join(directory, 'vite-cache', id),
  plugins: mutation ? [{
    name: `ghostpay-test-negative-control-${id}`, enforce: 'pre',
    transform(code, moduleId) {
      const path = moduleId.split('?')[0];
      if (relative(root, path).replaceAll('\\', '/') !== mutation.source) return null;
      const changed = applyMutation(id, code);
      writeFileSync(join(directory, `${id}.applied.json`), JSON.stringify({ id,
        originalSha256: hash(normalizeSource(code)), mutatedSha256: hash(changed) }), { mode: 0o600 });
      return { code: changed, map: null };
    },
  }] : [],
};
