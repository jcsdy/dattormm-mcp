import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { ALERT_CARD_RESULT_KEY, ALERT_CARD_TOOL_META, buildAlertCard, type Alert } from "../alertCard.js";
import { dattoList, dattoRequest, seg } from "../datto/client.js";
import { compact, defineTool, listResult, maxArg, READ, siteUidArg, uid, UPDATE, WithMeta } from "./common.js";

const alertUidArg = uid("Alert UID (from datto_list_alerts)");

export function registerAlertTools(server: McpServer): void {
  defineTool(
    server,
    "datto_list_alerts",
    {
      title: "List Open Alerts",
      description: "List open alerts, for one site or the whole account. Returns { returned, hasMore, alerts }.",
      inputSchema: z.strictObject({
        siteUid: siteUidArg.optional().describe("Only alerts at this site. Omit for every site."),
        max: maxArg(50)
      }),
      annotations: READ
    },
    async ({ siteUid, max }, signal) => {
      const path = siteUid ? `/site/${seg(siteUid)}/alerts/open` : "/account/alerts/open";
      return listResult("alerts", await dattoList(path, "alerts", { max, signal }));
    }
  );

  defineTool(
    server,
    "datto_get_alert",
    {
      title: "Get Alert",
      description: "Get one alert by its UID. Shown as an interactive card in apps that support MCP Apps.",
      inputSchema: z.strictObject({ alertUid: alertUidArg }),
      annotations: READ,
      meta: ALERT_CARD_TOOL_META
    },
    async ({ alertUid }, signal) => {
      const alert = await dattoRequest<Alert | null>({ path: `/alert/${seg(alertUid)}`, signal });
      const card = buildAlertCard(alert);
      return card ? new WithMeta(compact(alert), { [ALERT_CARD_RESULT_KEY]: card }) : alert;
    }
  );

  defineTool(
    server,
    "datto_resolve_alert",
    {
      title: "Resolve Alert",
      description: "Mark an alert as resolved. This can't be undone.",
      inputSchema: z.strictObject({ alertUid: alertUidArg }),
      annotations: UPDATE,
      write: true
    },
    async ({ alertUid }, signal) => {
      await dattoRequest({ method: "POST", path: `/alert/${seg(alertUid)}/resolve`, signal });
      return { alertUid, resolved: true };
    }
  );
}
