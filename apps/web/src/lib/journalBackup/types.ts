/** Why an export, verification or restore did not complete. Codes carry no record data. */
export type FailureCode =
  | 'journal-unavailable'
  | 'journal-unreadable'
  | 'passphrase-rejected'
  | 'wrong-passphrase-or-modified'
  | 'incomplete-or-damaged'
  | 'unsupported-version'
  | 'not-a-journal'
  | 'too-large'
  | 'invalid-contents'
  | 'merge-conflict'
  | 'capacity'
  | 'journal-rejected'
  | 'busy'
  | 'unknown';

export interface ArtifactInfo {
  readonly byteLength: number;
  readonly builtAt: number;
}

export interface VerifiedInfo {
  readonly at: number;
  /** SHA-256 of the canonical evidence the verified backup contained. Local only. */
  readonly fingerprint: string;
  readonly count: number;
  readonly submitted: number;
  /** `export`: the bytes this page produced were decrypted and compared in memory. `file`: a saved file the user chose. */
  readonly via: 'export' | 'file';
}
