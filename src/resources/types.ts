import type { NetworkSettings } from './network.js';

export type { FileResource, Provenance, Resource, TreeResource, ValueResource } from './resource.js';

/** Network policy for remote resources. Defaults are secure. */
export interface FetchPolicy {
  /** Permit plain `http:` (default false). */
  readonly allowHttp: boolean;
  /** Permit loopback, private, link-local and other non-public addresses (default false). */
  readonly allowPrivateNetwork: boolean;
  /** Maximum response body size in bytes (default 50 MiB). */
  readonly maxBytes: number;
  /** Total time budget per resource including redirects, ms (default 30 000). */
  readonly timeoutMs: number;
  /** Maximum redirects followed (default 5). */
  readonly maxRedirects: number;
  /**
   * Extra PEM-encoded CA certificate(s) to trust for https, in addition to
   * Node's built-in roots (never instead of them). For tests and enterprise
   * private CAs; certificate and hostname verification stay on.
   */
  readonly ca?: string | Buffer | undefined;
  /**
   * Proxy, host rules and connect/read timeouts (see {@link NetworkSettings}). Unset: direct
   * connections, every public host, only the total `timeoutMs`.
   */
  readonly network?: NetworkSettings | undefined;
}

export const DEFAULT_FETCH_POLICY: FetchPolicy = {
  allowHttp: false,
  allowPrivateNetwork: false,
  maxBytes: 50 * 1024 * 1024,
  timeoutMs: 30_000,
  maxRedirects: 5,
};

/** Limits applied when an archive is extracted with `IMPORT … AS tree`. Defaults are secure. */
export interface ArchiveLimits {
  /** Maximum number of entries (default 10 000). */
  readonly maxEntries: number;
  /** Maximum total uncompressed bytes (default 500 MiB). */
  readonly maxTotalBytes: number;
  /** Maximum uncompressed:compressed ratio of the gzip/zip data (default 100). */
  readonly maxRatio: number;
}

export const DEFAULT_ARCHIVE_LIMITS: ArchiveLimits = {
  maxEntries: 10_000,
  maxTotalBytes: 500 * 1024 * 1024,
  maxRatio: 100,
};
