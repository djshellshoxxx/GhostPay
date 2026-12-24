import { isRecord, readOwn, readStringArray } from './common.js';
import { hasUnsafeTextChars } from './redact.js';
import { hasSensitiveQuery } from './urlsafety.js';

export interface ManifestIcon {
  src: string;
  sizes: string;
  type: string;
  purpose?: string;
}

export interface ManifestShortcut {
  name: string;
  url: string;
}

/** Web app manifest subset we emit. No related_applications / share_target / handlers. */
export interface WebManifest {
  id: string;
  name: string;
  short_name: string;
  description?: string;
  start_url: string;
  scope: string;
  display: 'standalone' | 'minimal-ui' | 'fullscreen' | 'browser';
  orientation?: 'any' | 'portrait' | 'landscape';
  background_color: string;
  theme_color: string;
  lang: string;
  dir: 'ltr' | 'rtl' | 'auto';
  icons: ManifestIcon[];
  categories?: string[];
  shortcuts?: ManifestShortcut[];
}

export interface ManifestIssue {
  severity: 'error' | 'warning';
  path: string;
  code: string;
}

export interface ManifestOptions {
  name: string;
  shortName: string;
  startUrl?: string;
  scope?: string;
  id?: string;
  description?: string;
  display?: WebManifest['display'];
  themeColor: string;
  backgroundColor: string;
  lang?: string;
  dir?: WebManifest['dir'];
  icons: ManifestIcon[];
  shortcuts?: ManifestShortcut[];
  /**
   * Neutral home-screen identity. When set, replaces name/short_name/description
   * so the installed icon does not reveal a payments app to a bystander.
   */
  discreetIdentity?: { name: string; shortName: string };
}

const FORBIDDEN = [
  'related_applications',
  'prefer_related_applications',
  'share_target',
  'protocol_handlers',
  'file_handlers',
  'url_handlers',
  'launch_handler',
  'edge_side_panel',
];
const KNOWN = [
  'id',
  'name',
  'short_name',
  'description',
  'start_url',
  'scope',
  'display',
  'orientation',
  'background_color',
  'theme_color',
  'lang',
  'dir',
  'icons',
  'categories',
  'shortcuts',
];
const DISPLAYS = ['standalone', 'minimal-ui', 'fullscreen', 'browser'];
const HEX = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const ICON_TYPES: Record<string, string> = { png: 'image/png', webp: 'image/webp', svg: 'image/svg+xml' };

/** Path-absolute, same-origin, no traversal/scheme/fragment/secret-bearing query. */
function pathIssue(v: unknown): string | null {
  if (typeof v !== 'string' || v === '' || v.length > 512) return 'invalid_url';
  if (!v.startsWith('/') || v.startsWith('//') || v.includes('\\') || v.includes('#'))
    return 'not_same_origin_path';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000- \u007f]/.test(v) || hasUnsafeTextChars(v)) return 'invalid_url';
  const qi = v.indexOf('?');
  const path = qi === -1 ? v : v.slice(0, qi);
  if (/%00/i.test(path)) return 'invalid_url';
  if (path.split('/').some((s) => s === '..' || s === '.') || /%2e|%2f|%5c|%25(?:2e|2f|5c)/i.test(path))
    return 'path_traversal';
  if (qi !== -1 && hasSensitiveQuery(v.slice(qi))) return 'sensitive_query';
  return null;
}

function inScope(url: string, scope: string): boolean {
  const qi = url.indexOf('?');
  const p = qi === -1 ? url : url.slice(0, qi);
  const s = scope.endsWith('/') ? scope : scope + '/';
  return p === scope || p.startsWith(s);
}

/** Validate an untrusted manifest object. Never throws. */
export function validateManifest(input: unknown): ManifestIssue[] {
  const issues: ManifestIssue[] = [];
  const err = (path: string, code: string): void => void issues.push({ severity: 'error', path, code });
  const warn = (path: string, code: string): void => void issues.push({ severity: 'warning', path, code });
  try {
    if (!isRecord(input)) return [{ severity: 'error', path: '', code: 'not_object' }];

    for (const k of Object.getOwnPropertyNames(input)) {
      if (FORBIDDEN.includes(k)) err(k, 'privacy_forbidden_member');
      else if (!KNOWN.includes(k)) warn(k, 'unknown_member');
    }
    const name = readOwn(input, 'name');
    if (typeof name !== 'string' || hasUnsafeTextChars(name) || name.trim() === '' || name.length > 45)
      err('name', 'invalid_name');
    const sn = readOwn(input, 'short_name');
    if (typeof sn !== 'string' || hasUnsafeTextChars(sn) || sn.trim() === '' || sn.length > 12)
      err('short_name', 'invalid_short_name');
    const desc = readOwn(input, 'description');
    if (desc !== undefined && (typeof desc !== 'string' || hasUnsafeTextChars(desc) || desc.length > 300))
      err('description', 'invalid_description');

    const su = readOwn(input, 'start_url');
    const sc = readOwn(input, 'scope');
    const id = readOwn(input, 'id');
    for (const [f, val] of [
      ['start_url', su],
      ['scope', sc],
      ['id', id],
    ] as const) {
      const code = pathIssue(val);
      if (code) err(f, code);
    }
    if (
      typeof su === 'string' &&
      typeof sc === 'string' &&
      pathIssue(su) === null &&
      pathIssue(sc) === null &&
      !inScope(su, sc)
    ) {
      err('start_url', 'start_url_outside_scope');
    }

    const display = readOwn(input, 'display');
    if (typeof display !== 'string' || !DISPLAYS.includes(display)) err('display', 'invalid_display');
    else if (display === 'browser') warn('display', 'not_installable_display');

    const or = readOwn(input, 'orientation');
    if (or !== undefined && or !== 'any' && or !== 'portrait' && or !== 'landscape')
      err('orientation', 'invalid_orientation');

    for (const f of ['background_color', 'theme_color'] as const) {
      const c = readOwn(input, f);
      if (typeof c !== 'string' || !HEX.test(c)) err(f, 'invalid_color');
    }

    const lang = readOwn(input, 'lang');
    if (
      typeof lang !== 'string' ||
      lang.length > 35 ||
      !/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(lang)
    )
      err('lang', 'invalid_lang');

    const dir = readOwn(input, 'dir');
    if (dir !== 'ltr' && dir !== 'rtl' && dir !== 'auto') err('dir', 'invalid_dir');

    const catsRaw = readOwn(input, 'categories');
    if (catsRaw !== undefined) {
      const cats = readStringArray(catsRaw);
      if (cats === null || cats.length > 10 || !cats.every((c) => /^[a-z]{2,24}$/.test(c)))
        err('categories', 'invalid_categories');
    }

    checkIcons(readOwn(input, 'icons'), err, warn);

    const sh = readOwn(input, 'shortcuts');
    if (sh !== undefined) {
      if (!Array.isArray(sh) || sh.length > 4) err('shortcuts', 'invalid_shortcuts');
      else {
        for (let i = 0; i < sh.length; i++) {
          const p = `shortcuts[${i}]`;
          if (!Object.hasOwn(sh, i)) {
            err(p, 'invalid_shortcut');
            continue;
          }
          const s: unknown = sh[i];
          if (!isRecord(s)) {
            err(p, 'invalid_shortcut');
            continue;
          }
          const sName = readOwn(s, 'name');
          if (
            typeof sName !== 'string' ||
            hasUnsafeTextChars(sName) ||
            sName.trim() === '' ||
            sName.length > 45
          ) {
            err(p, 'invalid_shortcut');
            continue;
          }
          const sUrl = readOwn(s, 'url');
          const code = pathIssue(sUrl);
          if (code) {
            err(`${p}.url`, code);
            continue;
          }
          if (typeof sc === 'string' && pathIssue(sc) === null && !inScope(sUrl as string, sc))
            err(`${p}.url`, 'shortcut_outside_scope');
        }
      }
    }
    return issues;
  } catch {
    return [{ severity: 'error', path: '', code: 'not_object' }];
  }
}

function checkIcons(
  icons: unknown,
  err: (p: string, c: string) => void,
  warn: (p: string, c: string) => void,
): void {
  if (!Array.isArray(icons) || icons.length < 1 || icons.length > 12) return err('icons', 'invalid_icons');
  let has192 = false,
    has512 = false,
    maskable = false;
  for (let i = 0; i < icons.length; i++) {
    const p = `icons[${i}]`;
    if (!Object.hasOwn(icons, i)) {
      err(p, 'invalid_icon');
      continue;
    }
    const ic: unknown = icons[i];
    if (!isRecord(ic)) {
      err(p, 'invalid_icon');
      continue;
    }
    const rawSrc = readOwn(ic, 'src');
    const code = pathIssue(rawSrc);
    if (code) {
      err(`${p}.src`, code);
      continue;
    }
    const srcStr = rawSrc as string;
    const qi = srcStr.indexOf('?');
    const src = qi === -1 ? srcStr : srcStr.slice(0, qi);
    const ext = src.slice(src.lastIndexOf('.') + 1).toLowerCase();
    const mime = Object.hasOwn(ICON_TYPES, ext) ? ICON_TYPES[ext] : undefined;
    if (mime === undefined) {
      err(`${p}.src`, 'icon_extension');
      continue;
    }
    if (readOwn(ic, 'type') !== mime) {
      err(`${p}.type`, 'icon_type_mismatch');
      continue;
    }
    const sizes = readOwn(ic, 'sizes');
    const m = typeof sizes === 'string' ? /^([1-9]\d{1,3})x([1-9]\d{1,3})$/.exec(sizes) : null;
    if (!(sizes === 'any' && ext === 'svg') && (!m || m[1] !== m[2])) {
      err(`${p}.sizes`, 'icon_sizes');
      continue;
    }
    const rawPurpose = readOwn(ic, 'purpose');
    const purposes =
      rawPurpose === undefined
        ? ['any']
        : typeof rawPurpose === 'string'
          ? rawPurpose.split(/[\t\n\f\r ]+/).filter(Boolean)
          : [];
    if (
      purposes.length === 0 ||
      !purposes.every((x) => x === 'any' || x === 'maskable' || x === 'monochrome')
    ) {
      err(`${p}.purpose`, 'icon_purpose');
      continue;
    }
    const px = m ? Number(m[1]) : 0;
    if (purposes.includes('maskable')) maskable = true;
    if (purposes.includes('any') && ext === 'png') {
      if (px >= 192) has192 = true;
      if (px >= 512) has512 = true;
    }
  }
  if (!has192 || !has512) err('icons', 'missing_required_icon_sizes');
  if (!maskable) warn('icons', 'no_maskable_icon');
}

export type GenerateResult =
  { ok: true; manifest: WebManifest; warnings: ManifestIssue[] } | { ok: false; issues: ManifestIssue[] };

function clonePlainOwn(v: unknown): unknown {
  if (!isRecord(v)) return v;
  const out: Record<string, unknown> = {};
  for (const k of Object.getOwnPropertyNames(v)) {
    const val = readOwn(v, k);
    if (val !== undefined) {
      Object.defineProperty(out, k, {
        value: val,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return out;
}

/** Build a manifest and validate it; refuses to return an invalid one. */
export function generateManifest(o: ManifestOptions): GenerateResult {
  try {
    if (!isRecord(o)) return { ok: false, issues: [{ severity: 'error', path: '', code: 'not_object' }] };
    const rawStartUrl = readOwn(o, 'startUrl');
    const startUrl = (rawStartUrl ?? '/') as string;
    const rawIcons = readOwn(o, 'icons');
    if (!Array.isArray(rawIcons))
      return { ok: false, issues: [{ severity: 'error', path: 'icons', code: 'invalid_icons' }] };
    const iconsCopy: ManifestIcon[] = [];
    for (let i = 0; i < rawIcons.length; i++) {
      if (!Object.hasOwn(rawIcons, i))
        return { ok: false, issues: [{ severity: 'error', path: `icons[${i}]`, code: 'invalid_icon' }] };
      iconsCopy.push(clonePlainOwn(rawIcons[i]) as ManifestIcon);
    }

    const rawDiscreet = readOwn(o, 'discreetIdentity');
    const hasDiscreet = rawDiscreet !== undefined;
    let discreetName: unknown;
    let discreetShort: unknown;
    if (hasDiscreet) {
      if (!isRecord(rawDiscreet))
        return { ok: false, issues: [{ severity: 'error', path: 'name', code: 'invalid_name' }] };
      discreetName = readOwn(rawDiscreet, 'name');
      discreetShort = readOwn(rawDiscreet, 'shortName');
    }

    const manifest: WebManifest = {
      id: (readOwn(o, 'id') ?? startUrl) as string,
      name: (hasDiscreet ? discreetName : readOwn(o, 'name')) as string,
      short_name: (hasDiscreet ? discreetShort : readOwn(o, 'shortName')) as string,
      start_url: startUrl,
      scope: (readOwn(o, 'scope') ?? '/') as string,
      display: (readOwn(o, 'display') ?? 'standalone') as WebManifest['display'],
      background_color: readOwn(o, 'backgroundColor') as string,
      theme_color: readOwn(o, 'themeColor') as string,
      lang: (readOwn(o, 'lang') ?? 'en') as string,
      dir: (readOwn(o, 'dir') ?? 'auto') as WebManifest['dir'],
      icons: iconsCopy,
    };

    const rawDesc = readOwn(o, 'description');
    if (rawDesc !== undefined && !hasDiscreet) manifest.description = rawDesc as string;

    const rawShortcuts = readOwn(o, 'shortcuts');
    if (rawShortcuts !== undefined) {
      if (!Array.isArray(rawShortcuts))
        return { ok: false, issues: [{ severity: 'error', path: 'shortcuts', code: 'invalid_shortcuts' }] };
      const shCopy: ManifestShortcut[] = [];
      for (let i = 0; i < rawShortcuts.length; i++) {
        if (!Object.hasOwn(rawShortcuts, i))
          return {
            ok: false,
            issues: [{ severity: 'error', path: `shortcuts[${i}]`, code: 'invalid_shortcut' }],
          };
        shCopy.push(clonePlainOwn(rawShortcuts[i]) as ManifestShortcut);
      }
      manifest.shortcuts = shCopy;
    }

    const issues = validateManifest(manifest);
    return issues.some((i) => i.severity === 'error')
      ? { ok: false, issues }
      : { ok: true, manifest, warnings: issues };
  } catch {
    return { ok: false, issues: [{ severity: 'error', path: '', code: 'not_object' }] };
  }
}
