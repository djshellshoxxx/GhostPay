// Syntax-level import and global audit for Node sources (the recovery script and the packages it carries). A module
// that imports no network, DNS, process-spawning or worker module and names no network global cannot open a socket
// on its own; the strace trace in the scenario suites is the behavioural proof, this is the build-time one.
import ts from 'typescript';
import { declaredName } from './static-scan.mjs';

export const BANNED_MODULES = Object.freeze(['net', 'http', 'https', 'http2', 'dns', 'dns/promises', 'dgram', 'tls', 'child_process', 'worker_threads', 'cluster', 'inspector', 'inspector/promises', 'vm', 'repl', 'quic']);
const NETWORK_GLOBALS = new Set(['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'WebTransport', 'Worker', 'SharedWorker']);
const bare = (specifier) => (specifier.startsWith('node:') ? specifier.slice(5) : specifier);

/**
 * @param {string} code ES module source text
 * @returns {{imports: {specifier: string, kind: 'static'|'dynamic'|'require'}[], bannedImports: string[], unresolvedImports: string[], networkIdentifiers: string[], environmentAccess: number, bindingAccess: number}}
 */
export function scanNodeSource(code) {
  const source = ts.createSourceFile('module.mjs', code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const imports = [];
  const unresolvedImports = [];
  const networkIdentifiers = [];
  let environmentAccess = 0;
  let bindingAccess = 0;
  const visit = (node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier !== undefined && ts.isStringLiteralLike(node.moduleSpecifier)) {
      imports.push({ specifier: node.moduleSpecifier.text, kind: 'static' });
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const isDynamic = callee.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(callee) && callee.text === 'require';
      if (isDynamic || isRequire) {
        const arg = node.arguments[0];
        if (arg !== undefined && ts.isStringLiteralLike(arg)) imports.push({ specifier: arg.text, kind: isDynamic ? 'dynamic' : 'require' });
        else unresolvedImports.push(node.getText(source));
      }
      if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === 'process' && (callee.name.text === 'binding' || callee.name.text === 'dlopen')) bindingAccess++;
    }
    // Member names count too (`globalThis.fetch`): the scan errs towards flagging.
    if (ts.isIdentifier(node) && !declaredName(node) && NETWORK_GLOBALS.has(node.text)) networkIdentifiers.push(node.text);
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'process' && node.name.text === 'env') environmentAccess++;
    ts.forEachChild(node, visit);
  };
  visit(source);
  const bannedImports = imports.filter((i) => BANNED_MODULES.includes(bare(i.specifier))).map((i) => i.specifier);
  return { imports, bannedImports, unresolvedImports, networkIdentifiers, environmentAccess, bindingAccess };
}
