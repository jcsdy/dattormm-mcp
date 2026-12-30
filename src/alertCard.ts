/**
 * Data and branding for the alert card, an MCP Apps UI that hosts can show for datto_get_alert.
 * Hosts without MCP Apps support just get the alert as JSON.
 */
import { config } from "./config.js";

export const ALERT_CARD_URI = "ui://dattormm-mcp/alert-card.html";
export const ALERT_CARD_MIME = "text/html;profile=mcp-app";

/** Tool _meta pointing at the card, in both the nested and the older flat form. */
export const ALERT_CARD_TOOL_META = {
  ui: { resourceUri: ALERT_CARD_URI },
  "ui/resourceUri": ALERT_CARD_URI
};

/** Result _meta key the card reads its data from. Keep in sync with ui/alert-card.ts. */
export const ALERT_CARD_RESULT_KEY = "dattormm-mcp/alert-card";

export interface Alert {
  alertUid?: string;
  priority?: string;
  diagnostics?: string;
  resolved?: boolean;
  resolvedBy?: string;
  timestamp?: string | number;
  alertContext?: Record<string, unknown>;
  alertSourceInfo?: { deviceName?: string; siteName?: string };
}

/** Mirror of AlertCard in ui/alert-card.ts. */
export interface AlertCard {
  alertUid: string;
  title: string;
  message?: string;
  priority?: string;
  status: string;
  device?: string;
  site?: string;
  createdAt?: string;
  resolvedBy?: string;
  canResolve: boolean;
}

/** Readable names for the alert context's `@class`. */
const CONTEXT_TITLES: Record<string, string> = {
  antivirus_ctx: "Antivirus",
  comp_script_ctx: "Component script",
  custom_snmp_ctx: "SNMP",
  disk_health_ctx: "Disk health",
  eventlog_ctx: "Event log",
  fan_ctx: "Fan",
  fs_object_ctx: "File or folder size",
  online_offline_status_ctx: "Online/offline status",
  patch_ctx: "Patch",
  perf_disk_usage_ctx: "Disk usage",
  perf_mon_ctx: "Performance counter",
  perf_resource_usage_ctx: "CPU or memory usage",
  ping_ctx: "Ping",
  process_resource_usage_ctx: "Process resource usage",
  process_status_ctx: "Process status",
  psu_ctx: "Power supply",
  ransomware_ctx: "Ransomware",
  sec_management_ctx: "Security management",
  srvc_resource_usage_ctx: "Service resource usage",
  srvc_status_ctx: "Service status",
  sw_action_ctx: "Software change",
  temperature_ctx: "Temperature",
  wmi_ctx: "WMI"
};

const MESSAGE_MAX_LENGTH = 500;

/** One line per simple context field, e.g. "diskName: C:". */
function describeContext(context: Record<string, unknown> | undefined): string | undefined {
  const lines = Object.entries(context ?? {})
    .filter(([key, value]) => key !== "@class" && value !== "" && ["string", "number", "boolean"].includes(typeof value))
    .map(([key, value]) => `${key}: ${String(value)}`);
  return lines.length > 0 ? lines.join("\n") : undefined;
}

export function buildAlertCard(alert: Alert | null): AlertCard | undefined {
  if (!alert?.alertUid) return undefined;
  const contextClass = alert.alertContext?.["@class"];
  const raised = alert.timestamp === undefined || alert.timestamp === null ? undefined : new Date(alert.timestamp);
  return {
    alertUid: alert.alertUid,
    title: `${(typeof contextClass === "string" && CONTEXT_TITLES[contextClass]) || "Datto RMM"} alert`,
    message: (alert.diagnostics || describeContext(alert.alertContext))?.slice(0, MESSAGE_MAX_LENGTH),
    priority: alert.priority,
    status: alert.resolved ? "Resolved" : "Open",
    device: alert.alertSourceInfo?.deviceName,
    site: alert.alertSourceInfo?.siteName,
    createdAt: raised && !Number.isNaN(raised.getTime()) ? raised.toISOString() : undefined,
    resolvedBy: alert.resolvedBy ?? undefined,
    canResolve: alert.resolved === false && !config.readOnly
  };
}

/** Adds the MCP_BRAND_* settings to the card. With none set, the HTML is unchanged. */
export function brandCard(html: string, env: NodeJS.ProcessEnv = process.env): string {
  const brand = {
    name: env.MCP_BRAND_NAME,
    logoUrl: env.MCP_BRAND_LOGO_URL,
    primaryColor: env.MCP_BRAND_PRIMARY_COLOR,
    accentColor: env.MCP_BRAND_ACCENT_COLOR,
    bg: env.MCP_BRAND_BG,
    text: env.MCP_BRAND_TEXT
  };
  const entries = Object.entries(brand).filter(([, value]) => value);
  if (entries.length === 0) return html;
  // "<" is escaped so a value can't close the script tag; the function avoids "$" patterns
  const json = JSON.stringify(Object.fromEntries(entries)).replace(/</g, "\\u003c");
  return html.replace("<!-- BRAND_INJECT -->", () => `<script>window.__BRAND__=${json}</script>`);
}
