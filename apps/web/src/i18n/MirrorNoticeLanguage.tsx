import { useEffect } from 'react';
import { useI18n } from './context';
import { directionOf, isReviewed } from './languages';
import type { Part } from './message';
import { NEUTRAL_KEYS } from './securityKeys';
import type { MessageKey } from './sourceCatalog';
import { SOURCE_CATALOG } from './sourceCatalog';

/** DOM nodes for a message: text nodes only, with {#strong} as the one element it may create. */
function toNodes(parts: readonly Part[]): (Node | string)[] {
  return parts.flatMap((part) => {
    if (typeof part === 'string') return [part];
    const children = toNodes(part.children);
    if (part.tag !== 'strong') return children;
    const strong = document.createElement('strong');
    strong.append(...children);
    return [strong];
  });
}

/** Localize the static GitHub Pages mirror notice in place. Build output controls profile, chains and link target. */
export function MirrorNoticeLanguage(): null {
  const { t, parts, locale } = useI18n();
  useEffect(() => {
    const notice = document.getElementById('gp-pages-mirror');
    if (notice === null) return;
    const reviewed = isReviewed(locale) || locale === 'en';
    // The paragraph follows the language of its warning sentences, which stay English until the locale is reviewed.
    // Otherwise a right-to-left locale would lay the English sentences out right to left and interleave them.
    notice.lang = reviewed ? locale : 'en';
    notice.dir = directionOf(notice.lang);
    for (const el of notice.querySelectorAll<HTMLElement>('[data-mirror]')) {
      const key = `pagesMirror.${el.dataset.mirror ?? ''}` as MessageKey;
      if (!Object.hasOwn(SOURCE_CATALOG.messages, key)) continue;
      el.replaceChildren(...toNodes(parts(key, key === 'pagesMirror.beta' ? { chains: el.dataset.chains ?? '' } : {})));
      el.lang = reviewed || NEUTRAL_KEYS.has(key) ? locale : 'en';
      el.dir = directionOf(el.lang);
    }
    const label = notice.querySelector<HTMLElement>('[data-mirror-language]');
    if (label !== null) {
      // The verification link points to an English-only guide even once a locale is reviewed, matching AppShell.tsx.
      const english = locale === 'en';
      label.hidden = english;
      label.lang = locale;
      label.dir = directionOf(locale);
      label.textContent = english ? '' : `(${t('pagesMirror.english')})`;
    }
  }, [locale, t, parts]);
  return null;
}

// i18n-use: pagesMirror.title pagesMirror.english pagesMirror.development pagesMirror.demo pagesMirror.beta pagesMirror.shared pagesMirror.integrity pagesMirror.verify
