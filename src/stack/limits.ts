/** Resource ceilings for untrusted stack and lock manifests. */
export const MAX_MANIFEST_BYTES = 1024 * 1024;
export const MAX_MANIFEST_SERVERS = 256;
export const MAX_MANIFEST_PROFILES = 256;
export const MAX_MANIFEST_ENV_VARS = 256;

// Generous per-value limits prevent one field from dominating validation or
// downstream diagnostics while retaining ordinary registry and local values.
export const MAX_MANIFEST_NAME_CHARS = 1024;
export const MAX_MANIFEST_URL_CHARS = 8192;
export const MAX_MANIFEST_TEXT_CHARS = 65536;

/** Maximum manifest-controlled server operations in flight at once. */
export const MAX_MANIFEST_CONCURRENCY = 4;
