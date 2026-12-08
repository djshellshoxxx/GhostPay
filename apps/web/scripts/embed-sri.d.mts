export interface EmbedSriArtifact {
  readonly file: string;
  readonly alias: string;
  readonly integrity: string;
  readonly sha256: string;
}

export function emitEmbedSri(distDir: string): EmbedSriArtifact & { readonly v2?: EmbedSriArtifact };
