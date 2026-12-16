// @vitest-environment node
/**
 * Static-page guidance for Tor Browser (B1.3). These pages are the only part of GhostPay that works with
 * JavaScript off, which is what Tor Browser's Safest level does. The tests read the shipped HTML text. They prove
 * the wording and the links are there. They do not prove how Tor Browser renders the pages.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

function page(name: 'help' | 'privacy' | 'index'): string {
  return readFileSync(new URL(`../${name}.html`, import.meta.url), 'utf8');
}

/** Visible text of an HTML fragment: tags dropped, entities for the few characters the pages use decoded. */
function text(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&rsquo;|&#8217;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

function section(html: string, id: string): string {
  const start = html.search(new RegExp(`<h[23] id="${id}"`));
  if (start < 0) return '';
  const rest = html.slice(start + 1);
  const next = rest.search(/<h[23] id="|<\/section>/);
  return html.slice(start, next < 0 ? undefined : start + 1 + next);
}

function tableRow(html: string, heading: string): string {
  const row = html.split('<tr>').find((candidate) => candidate.includes(`<th scope="row">${heading}`));
  return row ?? '';
}

describe('privacy page storage rows (BSB-01)', () => {
  const row = text(tableRow(page('privacy'), 'Sweep, direct'));

  it('names localStorage for the direct-sweep attempt record', () => {
    expect(row).toContain('localStorage');
  });

  it('no longer says the record ends with the tab session', () => {
    expect(row).not.toMatch(/ends with the tab session/i);
    expect(row).not.toMatch(/tab-scoped/i);
  });

  it('says what clears it and that it is not a key backup', () => {
    expect(row).toMatch(/until (?:you clear|the site data is cleared)/i);
    expect(row).toMatch(/not a (?:key )?backup/i);
  });

  it('mentions the older sessionStorage record only as a one-time migration', () => {
    const local = text(section(page('privacy'), 'local'));
    expect(local).toMatch(/older builds[^.]*sessionStorage[^.]*(?:merged|moved)[^.]*once/i);
  });
});

describe('privacy page shared origin note (PRIV-UI-03)', () => {
  const html = page('privacy');
  const note = text(section(html, 'shared-origin'));

  it('has its own heading reachable by id', () => {
    expect(html).toMatch(/<h2 id="shared-origin">/);
  });

  it('says other Pages sites of the same account share this origin and its browser storage', () => {
    expect(note).toMatch(/github\.io/);
    expect(note).toMatch(/same (?:web )?origin/i);
    expect(note).toMatch(/localStorage/);
    expect(note).toMatch(/IndexedDB/);
    expect(note).toMatch(/other (?:GitHub )?Pages sites/i);
  });

  it('names the mitigation (a custom domain or a dedicated account) without claiming it is in place', () => {
    expect(note).toMatch(/custom domain/i);
    expect(note).toMatch(/dedicated (?:GitHub )?(?:account|organi[sz]ation)/i);
    expect(note).not.toMatch(/\b(?:is|are) (?:isolated|protected|safe)\b/i);
  });

  it('says Tor Browser does not change this', () => {
    expect(note).toMatch(/Tor Browser[^.]*(?:does not|doesn't)[^.]*(?:change|separate)/i);
  });
});

describe('camera permission note (BSB-05)', () => {
  it('privacy page says a camera grant covers the whole origin, not one page', () => {
    const note = text(section(page('privacy'), 'shared-origin'));
    expect(note).toMatch(/camera/i);
    expect(note).toMatch(/permission[^.]*(?:every|all|any)[^.]*(?:Pages )?sites? (?:of|on|under) (?:this|the same)/i);
  });

  it('help page repeats it where the camera is described', () => {
    const devices = text(section(page('help'), 'devices'));
    expect(devices).toMatch(/camera permission[^.]*(?:every|all|any)[^.]*(?:Pages )?sites?/i);
  });
});

describe('help page Tor Browser section', () => {
  const help = page('help');
  const tor = text(section(help, 'tor-browser'));

  it('exists with an id and is linked from the contents list', () => {
    expect(help).toMatch(/<h3 id="tor-browser"/);
    expect(help).toMatch(/<li><a href="#tor-browser">[^<]*Tor Browser[^<]*<\/a><\/li>/);
  });

  it('is nested under troubleshooting so a reader looking for help finds it', () => {
    const troubleshooting = section(help, 'troubleshooting');
    expect(troubleshooting.length).toBeGreaterThan(0);
    const start = help.indexOf('<h2 id="troubleshooting"');
    const end = help.indexOf('<h2 id="technology"');
    expect(help.indexOf('<h3 id="tor-browser"')).toBeGreaterThan(start);
    expect(help.indexOf('<h3 id="tor-browser"')).toBeLessThan(end);
  });

  it('covers the three security levels truthfully', () => {
    expect(tor).toMatch(/Standard/);
    expect(tor).toMatch(/Safer/);
    expect(tor).toMatch(/Safest/);
    expect(tor).toMatch(/Safest[^.]*JavaScript[^.]*(?:off|disabled)/i);
    expect(tor).toMatch(/Safest[^.]*(?:cannot|can not|does not) run/i);
  });

  it('never tells the reader to weaken a browser protection', () => {
    expect(tor).toMatch(/(?:do not|does not|never)[^.]*(?:ask|need|tell)[^.]*(?:lower|weaken|turn off|disable)/i);
    // Every sentence that mentions a weakening verb together with a protection must be a negated one.
    const weakening = /\b(?:turn off|disable|allow|lower|relax|weaken)\b[^.]*\b(?:canvas|fingerprint|protections?|security level|Safest|NoScript|JavaScript)/i;
    const offending = tor
      .split(/(?<=[.!?])\s+/)
      .filter((sentence) => weakening.test(sentence) && !/\b(?:not|never|no)\b/i.test(sentence));
    expect(offending).toEqual([]);
  });

  it('keeps recovery independent of browser storage', () => {
    expect(tor).toMatch(/keystore file/i);
    expect(tor).toMatch(/outside the browser/i);
    expect(tor).toMatch(/New Identity/);
    expect(tor).toMatch(/(?:attempt|tags)/i);
    expect(tor).toMatch(/recover-stealth-payment-keys\.md/);
  });

  it('points camera users at paste, request files and PNG screenshots', () => {
    expect(tor).toMatch(/camera[^.]*(?:not available|unavailable)/i);
    expect(tor).toMatch(/paste/i);
    expect(tor).toMatch(/PNG/);
  });

  it('does not claim that Tor hides on-chain activity or makes the app secure', () => {
    expect(tor).toMatch(/does not (?:hide|make)[^.]*(?:public chain|on-chain|blockchain)/i);
    expect(tor).not.toMatch(/\b(?:anonymous|anonymity|untraceable|secure)\b(?![^.]*\b(?:not|no|does not|cannot)\b)/i);
  });

  it('states what was and was not checked', () => {
    expect(tor).toMatch(/(?:has not been|was not|not yet)[^.]*(?:checked|tested|verified)[^.]*Tor Browser|Tor Browser[^.]*(?:has not been|was not|not yet)[^.]*(?:checked|tested|verified)/i);
  });
});

describe('no-JavaScript entry page', () => {
  const index = page('index');
  // The head carries a small <noscript> stylesheet link; the body one holds the page.
  const noscript = index.slice(index.lastIndexOf('<noscript>'), index.lastIndexOf('</noscript>'));

  it('links straight to the Tor Browser guidance from the noscript navigation', () => {
    expect(noscript).toMatch(/<a href="help\.html#tor-browser">/);
  });

  it('says why the app does not run and that no protection needs lowering', () => {
    const body = text(noscript);
    expect(body).toMatch(/Tor Browser/);
    expect(body).toMatch(/Safest/);
    expect(body).toMatch(/(?:do not|does not|never)[^.]*(?:lower|weaken|turn off|disable)/i);
  });
});
