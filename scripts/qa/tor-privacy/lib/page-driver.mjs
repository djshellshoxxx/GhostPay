// Page-interaction helpers on top of the WebDriver client: find controls by accessible label / button text, type with
// real WebDriver key events (so React sees genuine input), wait for conditions. Values typed are never logged.
const LIB = `
const norm=s=>(s||'').replace(/\\s+/g,' ').trim();
const vis=e=>!!(e.offsetWidth||e.offsetHeight||e.getClientRects().length);
const cname=e=>{ if(e.getAttribute('aria-label')) return norm(e.getAttribute('aria-label'));
  const out=[]; for(const l of (e.labels||[])){const c=l.cloneNode(true); c.querySelectorAll('input,select,textarea').forEach(x=>x.remove()); out.push(norm(c.textContent));}
  if(!out.length && e.getAttribute('aria-labelledby')){ out.push(norm(e.getAttribute('aria-labelledby').split(' ').map(i=>document.getElementById(i)?.textContent||'').join(' '))); }
  return out.join(' '); };
const ctl=(t,exact)=>[...document.querySelectorAll('input,select,textarea')].find(e=>{const n=cname(e);return exact? n===t : n.startsWith(t);});
const btn=(t,exact)=>[...document.querySelectorAll('button,[role=button],summary,a[href]')].filter(vis).find(e=>{const n=norm(e.getAttribute('aria-label')||e.textContent);return exact? n===t : n.startsWith(t);});
`;
const js = (body) => LIB + body;

export function createPageDriver(wd, { pollMs = 250 } = {}) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const api = {
    sleep,
    /** Runs a snippet with the helper lib in scope (norm, vis, cname, ctl, btn). */
    run: (body, args = []) => wd.execute(js(body), args),
    async waitFor(body, { timeoutMs = 20000, args = [], what = body.slice(0, 80) } = {}) {
      const end = Date.now() + timeoutMs; let last;
      while (Date.now() < end) {
        try { last = await wd.execute(js(`return !!(${body})`), args); if (last) return true; } catch (e) { last = e.message; }
        await sleep(pollMs);
      }
      throw new Error(`timeout waiting for: ${what}`);
    },
    text: () => wd.execute(js(`return norm(document.body.innerText)`)),
    mainText: () => wd.execute(js(`return norm((document.querySelector('main')||document.body).innerText)`)),
    hasText: (t) => wd.execute(js(`return norm(document.body.innerText).includes(arguments[0])`), [t]),
    async click(name, { exact = true, timeoutMs = 10000 } = {}) {
      await api.waitFor(`btn(arguments[0],arguments[1])`, { args: [name, exact], timeoutMs, what: `button "${name}"` });
      await wd.execute(js(`const b=btn(arguments[0],arguments[1]); b.scrollIntoView({block:'center'}); b.click(); return true`), [name, exact]);
    },
    async nav(label) { await api.click(label); await api.waitFor(`[...document.querySelectorAll('nav button[aria-current="page"]')].some(b=>norm(b.textContent)===arguments[0])`, { args: [label], what: `nav ${label} current` }); },
    async isDisabled(name) { return wd.execute(js(`const b=btn(arguments[0],true); return b? b.disabled : null`), [name]); },
    async mark(label, exact = true) {
      await api.waitFor(`ctl(arguments[0],arguments[1])`, { args: [label, exact], what: `control "${label}"` });
      await wd.execute(js(`document.querySelectorAll('[data-torqa-t]').forEach(e=>e.removeAttribute('data-torqa-t')); const c=ctl(arguments[0],arguments[1]); c.setAttribute('data-torqa-t','1'); c.scrollIntoView({block:'center'}); return true`), [label, exact]);
      return wd.find('css selector', '[data-torqa-t="1"]');
    },
    async fill(label, value, { exact = true } = {}) { const id = await api.mark(label, exact); await wd.clear(id); await wd.sendKeys(id, value); },
    /** Sets a file input (path on the harness machine). */
    async attach(label, filePath, { exact = true } = {}) { const id = await api.mark(label, exact); await wd.sendKeys(id, filePath); },
    async select(label, optionText, { exact = true } = {}) {
      await api.mark(label, exact);
      const ok = await wd.execute(`const s=document.querySelector('[data-torqa-t="1"]'); const o=[...s.options].find(o=>o.textContent.trim()===arguments[0]); if(!o) return false; s.value=o.value; s.dispatchEvent(new Event('change',{bubbles:true})); return true`, [optionText]);
      if (!ok) throw new Error(`option "${optionText}" not in "${label}"`);
    },
    async setChecked(label, on, { exact = true } = {}) { await api.mark(label, exact); await wd.execute(`const c=document.querySelector('[data-torqa-t="1"]'); if(c.checked!==arguments[0]) c.click(); return true`, [on]); },
    async value(label, exact = true) { return wd.execute(js(`return ctl(arguments[0],arguments[1])?.value ?? null`), [label, exact]); },
  };
  return api;
}
