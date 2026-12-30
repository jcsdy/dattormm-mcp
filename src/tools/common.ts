/**
 * Shared helpers for tool registration: schemas, result formatting, read-only gating.
 */
import type { CallToolResult, McpServer, ToolAnnotations } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { config } from "../config.js";
import { DattoRateLimitError, type Page } from "../datto/client.js";
import { log } from "../log.js";
import { markUntrusted } from "../untrustedContent.js";

// ---- Shared argument schemas ----

/** Datto RMM UIDs are GUIDs (alerts and jobs included), so nothing else can reach a request path. */
export const uid = (what: string) =>
  z.string().trim().regex(/^[A-Za-z0-9-]{1,64}$/, "must be a Datto RMM UID (letters, digits and hyphens)").describe(what);

export const deviceUidArg = uid("Device UID (from datto_find_device or datto_list_devices)");
export const siteUidArg = uid("Site UID (from datto_list_sites)");
export const jobUidArg = uid("Job UID (from datto_run_quickjob or datto_list_device_jobs)");

export const maxArg = (fallback: number, limit = 1000) =>
  z.number().int().min(1).max(limit).default(fallback).describe("Maximum number of results");

// ---- Result formatting ----

type JsonValue = unknown;

/** Finds the largest array in the value (top level, or one level down), to trim when over the limit. */
function largestArray(value: JsonValue): { holder: Record<string, unknown> | null; key: string | null; array: unknown[] } | null {
  if (Array.isArray(value)) return { holder: null, key: null, array: value };
  if (!value || typeof value !== "object") return null;
  let best: { holder: Record<string, unknown>; key: string; array: unknown[] } | null = null;
  const visit = (obj: Record<string, unknown>) => {
    for (const [key, child] of Object.entries(obj)) {
      if (Array.isArray(child) && (!best || child.length > best.array.length)) best = { holder: obj, key, array: child };
    }
  };
  visit(value as Record<string, unknown>);
  if (!best) {
    for (const child of Object.values(value as Record<string, unknown>)) {
      if (child && typeof child === "object" && !Array.isArray(child)) visit(child as Record<string, unknown>);
    }
  }
  return best;
}

/**
 * Serialises API data as JSON text, staying under CHARACTER_LIMIT by returning fewer list
 * items (never by cutting JSON mid-way, unless a single item is itself too large).
 */
export function jsonText(data: JsonValue): string {
  const limit = config.characterLimit;
  let text = JSON.stringify(data ?? null);

  if (text.length > limit) {
    const copy = structuredClone(data);
    const target = largestArray(copy);
    if (target && target.array.length > 1) {
      const total = target.array.length;
      let keep = total;
      const render = (n: number) => {
        const sliced = target.array.slice(0, n);
        let shaped: JsonValue;
        if (target.holder && target.key) {
          target.holder[target.key] = sliced;
          shaped = copy;
        } else {
          shaped = sliced;
        }
        return JSON.stringify({
          _truncated: `Response too large: showing the first ${n} of ${total} items in "${target.key ?? "result"}". Lower max or use narrower filters to see the rest.`,
          data: shaped
        });
      };
      do {
        keep = Math.max(1, Math.floor(keep / 2));
        text = render(keep);
      } while (keep > 1 && text.length > limit);
    }
    if (text.length > limit) {
      text = `${text.slice(0, limit)}\n…[output cut at ${limit} characters; request less data]`;
    }
  }

  return text;
}

/** Drops null and empty-string fields: devices alone have hundreds of unset UDFs. */
export function compact<T>(value: T): T {
  if (Array.isArray(value)) return value.map(compact) as T;
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, v]) => v !== null && v !== undefined && v !== "")
      .map(([k, v]) => [k, compact(v)])
  ) as T;
}

/** Standard shape for list tools. */
export const listResult = <T>(key: string, page: Page<T>) => ({
  returned: page.items.length,
  hasMore: page.hasMore,
  [key]: compact(page.items)
});

/** Adds result metadata (seen by the client app, not the model) to a tool's data. */
export class WithMeta {
  constructor(
    readonly data: unknown,
    readonly meta: Record<string, unknown>
  ) {}
}

// ---- Registration ----

export interface ToolSpec<S extends z.ZodObject> {
  title: string;
  description: string;
  inputSchema: S;
  annotations: ToolAnnotations;
  /** Write tools are hidden when READ_ONLY=true. */
  write?: boolean;
  meta?: Record<string, unknown>;
}

export const READ: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
export const UPDATE: ToolAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true };
/** Runs a script on a device: can do anything, and again each time. */
export const EXECUTE: ToolAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };

/** Registers a tool whose handler returns API data. Failures become tool errors the model can read. */
export function defineTool<S extends z.ZodObject>(
  server: McpServer,
  name: string,
  spec: ToolSpec<S>,
  run: (args: z.infer<S>, signal: AbortSignal) => Promise<unknown>
): void {
  if (spec.write && config.readOnly) return;
  const register = server.registerTool.bind(server) as (
    name: string,
    config: Record<string, unknown>,
    cb: (args: z.infer<S>, ctx: { mcpReq: { signal: AbortSignal } }) => Promise<CallToolResult>
  ) => unknown;

  register(
    name,
    {
      title: spec.title,
      description: spec.description,
      inputSchema: spec.inputSchema,
      annotations: { title: spec.title, ...spec.annotations },
      ...(spec.meta ? { _meta: spec.meta } : {})
    },
    async (args, ctx) => {
      try {
        const result = await run(args, ctx.mcpReq.signal);
        const { data, meta } = result instanceof WithMeta ? result : { data: result, meta: undefined };
        return {
          content: [{ type: "text", text: markUntrusted(name, jsonText(data)) }],
          ...(meta ? { _meta: meta } : {})
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log.warn("Tool call failed", { tool: name, error: message });
        return {
          content: [{ type: "text", text: `Error: ${message}` }],
          isError: true,
          ...(error instanceof DattoRateLimitError
            ? { structuredContent: { error_type: "rate_limited", retry_after_seconds: error.retryAfterSeconds } }
            : {})
        };
      }
    }
  );
}
