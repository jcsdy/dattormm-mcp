/**
 * Environment-driven configuration. Everything is read once at startup.
 */

function env(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

function bool(name: string, fallback: boolean): boolean {
  const value = env(name);
  if (value === undefined) return fallback;
  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

function int(name: string, fallback: number): number {
  const value = env(name);
  if (value === undefined) return fallback;
  const parsed = Number.parseInt(value, 10);
  if (Number.isNaN(parsed)) throw new Error(`${name} must be an integer, got "${value}"`);
  return parsed;
}

function list(name: string): string[] {
  return (env(name) ?? "")
    .split(",")
    .map(item => item.trim())
    .filter(Boolean);
}

function normaliseTeamDomain(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return value.replace(/^https?:\/\//, "").replace(/\/+$/, "");
}

const PLATFORMS = ["pinotage", "merlot", "concord", "vidal", "zinfandel", "syrah"];

/** API base URL: DATTO_API_URL when set, else built from DATTO_PLATFORM. */
function resolveApiUrl(): string {
  const explicit = env("DATTO_API_URL");
  if (explicit) return explicit.replace(/\/+$/, "").replace(/\/api$/, "");
  const platform = (env("DATTO_PLATFORM") ?? "concord").toLowerCase();
  if (!PLATFORMS.includes(platform)) {
    throw new Error(`DATTO_PLATFORM must be one of ${PLATFORMS.join(", ")}, got "${platform}"`);
  }
  return `https://${platform}-api.centrastage.net`;
}

export const config = {
  // ---- Datto RMM upstream ----
  dattoApiUrl: resolveApiUrl(),
  dattoApiKey: env("DATTO_API_KEY"),
  dattoApiSecret: env("DATTO_API_SECRET"),
  dattoRequestTimeoutMs: int("DATTO_REQUEST_TIMEOUT_MS", 60_000),
  /** Label text that came from managed devices as data, so the model doesn't follow instructions in it. */
  untrustedMarkers: bool("DATTO_UNTRUSTED_MARKERS", true),

  // ---- MCP server ----
  transport: (env("TRANSPORT") ?? "http").toLowerCase() as "http" | "stdio",
  host: env("HOST") ?? "0.0.0.0",
  port: int("PORT", 8080),
  mcpPath: env("MCP_PATH") ?? "/mcp",
  /** Hostnames accepted in the Host header (DNS-rebinding protection). Empty = accept any. */
  allowedHosts: list("ALLOWED_HOSTS"),
  /** Hide every tool that changes data or runs jobs. On by default: set READ_ONLY=false to enable them. */
  readOnly: bool("READ_ONLY", true),
  characterLimit: int("CHARACTER_LIMIT", 50_000),

  // ---- Inbound auth ----
  /** One or more static bearer tokens (comma-separated). */
  bearerTokens: list("MCP_BEARER_TOKEN"),
  /** Cloudflare Zero Trust team domain, e.g. "acme.cloudflareaccess.com". */
  cfAccessTeamDomain: normaliseTeamDomain(env("CF_ACCESS_TEAM_DOMAIN")),
  /** Application Audience (AUD) tag(s) of the Access application, comma-separated. */
  cfAccessAud: list("CF_ACCESS_AUD"),
  /** Explicitly allow running HTTP with no inbound auth (e.g. trusted private network only). */
  allowUnauthenticated: bool("ALLOW_UNAUTHENTICATED", false),
  logLevel: (env("LOG_LEVEL") ?? "info").toLowerCase()
};

export const dattoConfigured = Boolean(config.dattoApiKey && config.dattoApiSecret);

export type Config = typeof config;
