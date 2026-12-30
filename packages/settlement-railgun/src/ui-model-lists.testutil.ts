// Test helper: every closed list of text values that the exports of some source files can return, take or name
// (UI-V2-05). It asks the TypeScript type checker, so a list counts wherever it is declared and however it is written:
// imported by name, re-exported with `export { type X }`, or made with `keyof typeof`.
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const PACKAGE = fileURLToPath(new URL('../', import.meta.url));
const SRC = resolve(PACKAGE, 'src');
const PROVIDER_FILE = /\/settlement-provider\/(?:dist|src)\/(.+?)(?:\.d)?\.ts$/;
const PROVIDER_INDEX = /\/settlement-provider\/(?:dist|src)\/index(?:\.d)?\.ts$/;

export interface ClosedLists {
  /**
   * `file:Name` or `file:Name.property` -> its values. A list that has a name is listed under the name only, however many
   * properties use it. Names of settlement-provider constants are written `settlement-provider:NAME`.
   */
  readonly lists: ReadonlyMap<string, ReadonlySet<string>>;
  /** Places the checker cannot resolve (a missing import, `any`). Must be empty, or a list could hide there. */
  readonly unresolved: readonly string[];
  /** Object types of other packages that are not looked into, for example from `viem`. */
  readonly outside: readonly string[];
}

/**
 * @param files Paths below `src/`.
 * @param overlay Text for files below `src/` that replaces, or adds to, what is on disk.
 */
export function closedLists(files: readonly string[], overlay: Readonly<Record<string, string>> = {}): ClosedLists {
  const config = ts.readConfigFile(resolve(PACKAGE, 'tsconfig.json'), (f) => ts.sys.readFile(f));
  const { options } = ts.parseJsonConfigFileContent(config.config, ts.sys, PACKAGE);
  const host = ts.createCompilerHost(options, true);
  const text = new Map(Object.entries(overlay).map(([f, t]) => [resolve(SRC, f), t]));
  const disk = { ...host };
  host.readFile = (f) => text.get(resolve(f)) ?? disk.readFile(f);
  host.fileExists = (f) => text.has(resolve(f)) || disk.fileExists(f);
  host.getSourceFile = (f, version, ...rest) => {
    const t = text.get(resolve(f));
    return t === undefined ? disk.getSourceFile(f, version, ...rest) : ts.createSourceFile(f, t, version, true);
  };
  const program = ts.createProgram(files.map((f) => resolve(SRC, f)), options, host);
  const checker = program.getTypeChecker();

  /** Name of a file of this package or of settlement-provider; null for any other file. */
  const fileName = (sf: ts.SourceFile): string | null => {
    const provider = PROVIDER_FILE.exec(sf.fileName)?.[1];
    if (provider !== undefined) return `settlement-provider/${provider}`;
    const own = relative(SRC, sf.fileName);
    return own.startsWith('..') ? null : own;
  };
  const declaredIn = (s: ts.Symbol | undefined): string | null => {
    const sf = s?.declarations?.[0]?.getSourceFile();
    return sf === undefined ? null : fileName(sf);
  };
  /** A private member, or one that a class of ours inherits from the runtime (`Error`). */
  const isHidden = (p: ts.Symbol): boolean =>
    p.name.startsWith('#') || (p.declarations !== undefined && declaredIn(p) === null) || (p.declarations ?? []).some((d) => (ts.getCombinedModifierFlags(d) & ts.ModifierFlags.Private) !== 0);

  const found = new Map<string, Set<string>>();
  /** Keys of lists that are a type alias or a constant, so that they have a name of their own. */
  const named = new Set<string>();
  const unresolved = new Set<string>();
  const outside = new Set<string>();
  const seen = new Set<ts.Type>();
  const add = (path: readonly string[], values: readonly string[]): void => {
    const key = path.join('.');
    found.set(key, new Set([...(found.get(key) ?? []), ...values]));
  };

  /** `constant`: inside a constant object, where a single text is a value and not a list. */
  const visit = (raw: ts.Type, path: readonly string[], constant = false): void => {
    const type = checker.getNonNullableType(raw);
    const alias = declaredIn(type.aliasSymbol);
    const here = alias === null || type.aliasSymbol === undefined ? path : [`${alias}:${type.aliasSymbol.name}`];
    if (here !== path) named.add(here.join('.'));
    if ((type.flags & ts.TypeFlags.Any) !== 0) {
      unresolved.add(path.join('.'));
      return;
    }
    if (type.isStringLiteral()) {
      if (!constant) add(here, [type.value]);
      return;
    }
    if (type.isUnion()) {
      const values = type.types.filter((t) => t.isStringLiteral()).map((t) => t.value);
      if (values.length > 0) add(here, values);
      for (const t of type.types) if (!t.isStringLiteral()) visit(t, here, constant);
      return;
    }
    if (type.isIntersection()) {
      for (const t of type.types) visit(t, here, constant);
      return;
    }
    if ((type.flags & ts.TypeFlags.Instantiable) !== 0) {
      const bound = checker.getBaseConstraintOfType(type);
      if (bound !== undefined && bound !== type) visit(bound, here, constant);
      return;
    }
    if ((type.flags & ts.TypeFlags.Object) === 0 || seen.has(type)) return;
    seen.add(type);
    if ((((type as ts.ObjectType).objectFlags) & ts.ObjectFlags.Reference) !== 0) {
      const values = checker.isTupleType(type) ? checker.getTypeArguments(type as ts.TypeReference) : [];
      // `['a', 'b'] as const` is one list.
      if (values.length > 0 && values.every((t) => t.isStringLiteral())) return add(here, values.map((t) => (t).value));
      for (const t of checker.getTypeArguments(type as ts.TypeReference)) if (t !== type) visit(t, here);
      if (checker.isTupleType(type) || checker.isArrayType(type)) return;
    }
    const symbol = type.getSymbol();
    // Functions and type literals keep the path of the place where they stand.
    const isNamed = symbol !== undefined && (symbol.flags & (ts.SymbolFlags.Interface | ts.SymbolFlags.Class | ts.SymbolFlags.Enum)) !== 0;
    const file = declaredIn(symbol);
    if (isNamed && file === null) {
      const sf = symbol.declarations?.[0]?.getSourceFile();
      if (sf !== undefined && !program.isSourceFileDefaultLibrary(sf) && !/\/@types\/node\//.test(sf.fileName)) outside.add(symbol.name);
      return;
    }
    const base = isNamed ? [`${String(file)}:${symbol.name}`] : here;
    for (const p of checker.getPropertiesOfType(type)) if (!(isNamed && isHidden(p))) visit(checker.getTypeOfSymbol(p), [...base, p.name], constant && !isNamed);
    for (const x of checker.getIndexInfosOfType(type)) visit(x.type, [...base, '[key]']);
    for (const s of [...type.getCallSignatures(), ...type.getConstructSignatures()]) {
      for (const p of s.getParameters()) visit(checker.getTypeOfSymbol(p), [...base, p.name]);
      visit(s.getReturnType(), base);
    }
  };

  for (const f of files) {
    const sf = program.getSourceFile(resolve(SRC, f));
    const module = sf === undefined ? undefined : checker.getSymbolAtLocation(sf);
    if (module === undefined) {
      unresolved.add(f);
      continue;
    }
    for (const e of checker.getExportsOfModule(module)) {
      const s = (e.flags & ts.SymbolFlags.Alias) === 0 ? e : checker.getAliasedSymbol(e);
      const path = [`${declaredIn(s) ?? f}:${s.name}`];
      if ((s.flags & (ts.SymbolFlags.Variable | ts.SymbolFlags.TypeAlias)) !== 0) named.add(path.join('.'));
      if ((s.flags & ts.SymbolFlags.Type) !== 0) visit(checker.getDeclaredTypeOfSymbol(s), path);
      if ((s.flags & ts.SymbolFlags.Value) !== 0) visit(checker.getTypeOfSymbol(s), path, (s.flags & ts.SymbolFlags.Variable) !== 0);
      if ((s.flags & (ts.SymbolFlags.Type | ts.SymbolFlags.Value)) === 0) unresolved.add(path.join('.'));
    }
  }

  // One entry per list: under its name in this package, else under the settlement-provider constant with these values.
  const id = (values: ReadonlySet<string>): string => JSON.stringify([...values].sort());
  const names = new Map<string, string>();
  const index = program.getSourceFiles().find((sf) => PROVIDER_INDEX.test(sf.fileName));
  const providerModule = index === undefined ? undefined : checker.getSymbolAtLocation(index);
  for (const e of providerModule === undefined ? [] : checker.getExportsOfModule(providerModule)) {
    const s = (e.flags & ts.SymbolFlags.Alias) === 0 ? e : checker.getAliasedSymbol(e);
    const t = (s.flags & ts.SymbolFlags.Variable) === 0 ? undefined : checker.getTypeOfSymbol(s);
    const values = t === undefined || !checker.isTupleType(t) ? [] : checker.getTypeArguments(t as ts.TypeReference);
    if (values.length > 1 && values.every((x) => x.isStringLiteral())) names.set(id(new Set(values.map((x) => (x).value))), `settlement-provider:${s.name}`);
  }
  for (const [key, values] of [...found].sort(([a], [b]) => (a < b ? 1 : -1))) if (named.has(key) && values.size > 1) names.set(id(values), key);
  const lists = new Map<string, ReadonlySet<string>>();
  for (const [key, values] of [...found].sort(([a], [b]) => (a < b ? -1 : 1))) lists.set(names.get(id(values)) ?? key, values);
  return { lists, unresolved: [...unresolved].sort(), outside: [...outside].sort() };
}
