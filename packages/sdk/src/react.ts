import { SdkConfigError } from './errors.js';
import type { FragmentVerification, VerifyFragmentOptions } from './verify.js';
import { verifyFragment } from './verify.js';
import { snapshotPins } from './builder.js';
import type { GhostPayClient } from './client.js';
import type { SdkEvent } from './events.js';

/**
 * The subset of React the hooks need. Pass the real `React` object; this package never
 * imports `react`, so it adds no dependency and works with any compatible runtime (Preact compat).
 */
export interface ReactLike {
  useState: <S>(initial: S | (() => S)) => [S, (value: S | ((prev: S) => S)) => void];
  useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => void;
}

export type VerdictState =
  | { readonly status: 'idle' }
  | { readonly status: 'loading' }
  | { readonly status: 'done'; readonly result: FragmentVerification };

const UNKNOWN_VERDICT = Object.freeze({
  status: 'done',
  result: Object.freeze({ parsed: false, invoiceCode: 'UNKNOWN', verdict: undefined }),
} as const);

export interface ReactHooks {
  /**
   * Verifies a fragment (typically `location.hash`) whenever it or the policy inputs change.
   * `null` means idle. Stale async results are discarded; the fragment is never logged or sent anywhere.
   */
  useInvoiceVerdict: (fragment: string | null, options: VerifyFragmentOptions) => VerdictState;
  /** Subscribes to a client's local events for the component's lifetime. */
  useGhostPayEvents: (client: GhostPayClient, handler: (event: SdkEvent) => void) => void;
}

/**
 * Creates React hooks bound to the supplied React.
 *
 * @param React Real React (or a compatible subset).
 * @throws {SdkConfigError} If `React` does not provide `useState` and `useEffect`.
 * @security `useInvoiceVerdict` re-runs on `nowSeconds` changes, so supply a coarse (e.g. per-second) clock
 * value from state rather than `Date.now()` on every render, or it will re-verify each render.
 */
export function createReactHooks(React: ReactLike): ReactHooks {
  if (typeof React !== 'object' || React === null || typeof React.useState !== 'function' || typeof React.useEffect !== 'function') {
    throw new SdkConfigError('React implementation with useState and useEffect is required');
  }
  return {
    useInvoiceVerdict(fragment, options) {
      const { nowSeconds, expectedChainId, mode, passphrase } = options;
      let pins: ReturnType<typeof snapshotPins> | undefined;
      try {
        pins = snapshotPins(options.pinnedSigners);
      } catch {
        // Malformed policies yield an unparsed result rather than falling back to no pins.
      }
      const pinKey = pins === undefined ? undefined : JSON.stringify(pins.pinnedSigners ?? []);
      const inputs = [fragment, nowSeconds, expectedChainId, mode, pinKey, passphrase] as const;
      const [state, setState] = React.useState<{ inputs: typeof inputs; verdict: VerdictState } | undefined>(undefined);
      React.useEffect(() => {
        if (fragment === null) {
          setState(undefined);
          return undefined;
        }
        if (pins === undefined) {
          setState({ inputs, verdict: UNKNOWN_VERDICT });
          return undefined;
        }
        let cancelled = false;
        const publish = (verdict: VerdictState): void => {
          if (!cancelled) setState({ inputs, verdict });
        };
        publish({ status: 'loading' });
        void verifyFragment(fragment, {
          nowSeconds,
          ...(expectedChainId === undefined ? {} : { expectedChainId }),
          ...(mode === undefined ? {} : { mode }),
          ...pins,
          ...(passphrase === undefined ? {} : { passphrase }),
        }).then(
          (result) => {
            publish({ status: 'done', result });
          },
          () => { publish(UNKNOWN_VERDICT); },
        );
        return () => {
          cancelled = true;
        };
      }, inputs);
      // A new input can render before the previous effect is cleaned up.
      return state && inputs.every((value, index) => Object.is(value, state.inputs[index])) ? state.verdict : { status: 'idle' };
    },
    useGhostPayEvents(client, handler) {
      React.useEffect(() => client.on(handler), [client, handler]);
    },
  };
}
