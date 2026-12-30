import type { ReactNode } from 'react';
import { ChainFeeList, limitKey, ObserverTable, useLimits } from '../components/Disclosure';
import type { MessageKey } from '../i18n/catalog';
import { SOURCE_TRANSLATOR, useI18nOptional } from '../i18n/context';
import { languageMismatchAttrs, type LanguageAttrs } from '../i18n/translator';

export function About(): ReactNode {
  const tr = useI18nOptional() ?? SOURCE_TRANSLATOR;
  const { t } = tr;
  const limits = useLimits();
  const langAttrs = (key: MessageKey): LanguageAttrs | undefined => languageMismatchAttrs(tr.locale, tr.localeOf(key));
  return (
    <section aria-labelledby="about-h">
      <h2 id="about-h" {...langAttrs('about.title')}>{t('about.title')}</h2>
      <p {...langAttrs('about.intro')}>
        {t('about.intro')}
      </p>

      <h3 {...langAttrs('about.hides')}>{t('about.hides')}</h3>
      <ul className="plain-list">
        {limits.map((l, i) => (
          <li key={l} {...langAttrs(limitKey(i))}>{l}</li>
        ))}
      </ul>

      <h3 {...langAttrs('about.learns')}>{t('about.learns')}</h3>
      <ObserverTable />

      <h3 {...langAttrs('about.fees')}>{t('about.fees')}</h3>
      <ChainFeeList />
      <p className="hint" {...langAttrs('about.feeNote')}>
        {t('about.feeNote')}
      </p>

      <h3 {...langAttrs('about.verify.title')}>{t('about.verify.title')}</h3>
      <p {...langAttrs('about.verify.intro')}>
        {t('about.verify.intro')}
      </p>
      <ol>
        <li {...langAttrs('about.verify.step1')}>{t('about.verify.step1')}</li>
        <li {...langAttrs('about.verify.step2')}>{t('about.verify.step2')}</li>
        <li {...langAttrs('about.verify.step3')}>{t('about.verify.step3')}</li>
        <li {...langAttrs('about.verify.step4')}>{t('about.verify.step4')}</li>
        <li {...langAttrs('about.verify.step5')}>{t('about.verify.step5')}</li>
      </ol>
      <p className="hint" {...langAttrs('about.noAudit')}>{t('about.noAudit')}</p>
    </section>
  );
}
