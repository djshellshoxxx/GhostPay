// Types for stoppedProducts.mjs (owner stop-work containment table; AGENTS.md 2026-11-25).
export interface StoppedProduct {
  readonly id: string;
  readonly name: string;
  readonly status: 'archived' | 'deferred' | 'future-only';
  readonly modules: readonly RegExp[];
}
export interface StoppedActivationFlag {
  readonly flag: string;
  readonly product: string;
  readonly reason: string;
}
export interface StrippedMessagePrefix {
  readonly prefix: string;
  readonly product: string;
  readonly reason: string;
}
export declare const STOPPED_PRODUCTS: readonly StoppedProduct[];
export declare function stoppedProductForModule(id: string): StoppedProduct | undefined;
export declare const STOPPED_ACTIVATION_FLAGS: readonly StoppedActivationFlag[];
export declare function isTruthyFlag(value: unknown): boolean;
export declare function activeStoppedFlags(...envs: readonly unknown[]): readonly StoppedActivationFlag[];
export declare const LEAN_STRIPPED_MESSAGE_PREFIXES: readonly StrippedMessagePrefix[];
export declare function stripStoppedCatalogMessages(jsonText: string): { readonly text: string; readonly removed: readonly string[] };
