import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { config } from "../config.js";
import { dattoList, dattoRequest, seg } from "../datto/client.js";
import { compact, defineTool, listResult, maxArg, READ, siteUidArg } from "./common.js";

export function registerAccountTools(server: McpServer): void {
  defineTool(
    server,
    "datto_check_connection",
    {
      title: "Check Datto RMM Connection",
      description:
        "Check that the server can sign in to Datto RMM: fetches the account and reports whether write tools are enabled. Use this first when other tools fail with auth errors.",
      inputSchema: z.strictObject({}),
      annotations: READ
    },
    async (_args, signal) => ({
      ok: true,
      apiUrl: config.dattoApiUrl,
      readOnly: config.readOnly,
      account: await dattoRequest({ path: "/account", signal })
    })
  );

  defineTool(
    server,
    "datto_list_sites",
    {
      title: "List Sites",
      description:
        "List sites (usually one per customer), optionally filtered by name. Returns { returned, hasMore, sites }. Each site's uid is the siteUid other tools take.",
      inputSchema: z.strictObject({
        name: z.string().trim().min(1).optional().describe("Case-insensitive part of the site name"),
        max: maxArg(50)
      }),
      annotations: READ
    },
    async ({ name, max }, signal) => {
      const needle = name?.toLowerCase();
      const filter = needle ? (site: { name?: string }) => Boolean(site.name?.toLowerCase().includes(needle)) : undefined;
      return listResult("sites", await dattoList<{ name?: string }>("/account/sites", "sites", { max, filter, signal }));
    }
  );

  defineTool(
    server,
    "datto_get_site",
    {
      title: "Get Site",
      description: "Get one site by its UID.",
      inputSchema: z.strictObject({ siteUid: siteUidArg }),
      annotations: READ
    },
    async ({ siteUid }, signal) => compact(await dattoRequest({ path: `/site/${seg(siteUid)}`, signal }))
  );
}
