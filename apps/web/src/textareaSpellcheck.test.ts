import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * BSB-03: a text area can hold an invoice link, a signed receipt, a pasted QR text or a note. Browser spellcheck may hand text
 * to a spelling service (some browsers do) and shows a suggestion list; none of that is wanted for payment data. Every
 * production text area must switch it off explicitly. A spread of props cannot be proven, so it fails the check as well.
 */
const SRC = fileURLToPath(new URL('.', import.meta.url));

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

interface Area { readonly where: string; readonly spellCheckOff: boolean }

function textareas(): Area[] {
  const found: Area[] = [];
  for (const path of walk(SRC).filter((file) => file.endsWith('.tsx') && !/\.test\.|\.testutil\./.test(file))) {
    const sf = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const visit = (node: ts.Node): void => {
      if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && node.tagName.getText(sf) === 'textarea') {
        const attributes = node.attributes.properties;
        const off = attributes.some((attribute) => ts.isJsxAttribute(attribute) && attribute.name.getText(sf) === 'spellCheck'
          && attribute.initializer !== undefined && ts.isJsxExpression(attribute.initializer) && attribute.initializer.expression?.kind === ts.SyntaxKind.FalseKeyword);
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        found.push({ where: `${relative(SRC, path).split(sep).join('/')}:${String(line + 1)}`, spellCheckOff: off });
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return found;
}

describe('text areas turn browser spellcheck off (BSB-03)', () => {
  const areas = textareas();

  it('finds the text areas to check (guards against a path mistake making this vacuous)', () => {
    expect(areas.length).toBeGreaterThanOrEqual(12);
  });

  it('sets spellCheck={false} on every production text area', () => {
    expect(areas.filter((area) => !area.spellCheckOff).map((area) => area.where)).toEqual([]);
  });
});
