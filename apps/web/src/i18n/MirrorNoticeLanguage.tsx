import { useEffect } from 'react';
import { useI18n } from './context';
import { directionOf, isReviewed } from './languages';
import { NEUTRAL_KEYS } from './securityKeys';
import type { MessageKey } from './sourceCatalog';
import { SOURCE_CATALOG } from './sourceCatalog';

/** Localize the static GitHub Pages mirror notice in place. Build output controls profile, chains and link target. */
export function MirrorNoticeLanguage(): null {
  const { t, locale } = useI18n();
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
      el.textContent = key === 'pagesMirror.beta' ? t(key, { chains: el.dataset.chains ?? '' }) : t(key);
      el.lang = reviewed || NEUTRAL_KEYS.has(key) ? locale : 'en';
      el.dir = directionOf(el.lang);
    }
    const label = notice.querySelector<HTMLElement>('[data-mirror-language]');
    if (label !== null) {
      label.hidden = reviewed;
      label.lang = locale;
      label.dir = directionOf(locale);
      label.textContent = reviewed ? '' : `(${t('pagesMirror.english')})`;
    }
  }, [locale, t]);
  return null;
}

// i18n-use: pagesMirror.title pagesMirror.english pagesMirror.development pagesMirror.demo pagesMirror.beta pagesMirror.shared pagesMirror.integrity pagesMirror.verify
