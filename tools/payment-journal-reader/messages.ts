// The standalone reader has one public failure message. Keep the app catalog
// out of the offline HTML and never interpolate journal data or parser errors.
export const JOURNAL_ERROR = 'Unable to open this journal. Check the file and passphrase.';
export const SOURCE_TRANSLATOR = { t: () => JOURNAL_ERROR };
