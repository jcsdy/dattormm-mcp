import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { dattoList, dattoRequest, seg } from "../datto/client.js";
import { compact, defineTool, deviceUidArg, listResult, maxArg, READ, siteUidArg, UPDATE } from "./common.js";

interface Device {
  uid: string;
  hostname?: string;
  siteUid?: string;
  siteName?: string;
  online?: boolean;
  intIpAddress?: string;
  operatingSystem?: string;
  lastSeen?: number | string;
  portalUrl?: string;
}

const devicesPath = (siteUid?: string) => (siteUid ? `/site/${seg(siteUid)}/devices` : "/account/devices");

export function registerDeviceTools(server: McpServer): void {
  defineTool(
    server,
    "datto_list_devices",
    {
      title: "List Devices",
      description:
        "List devices with their details, for one site or the whole account. Returns { returned, hasMore, devices }; empty fields are left out. To look up a device by hostname, use datto_find_device instead.",
      inputSchema: z.strictObject({
        siteUid: siteUidArg.optional().describe("Only devices at this site. Omit for every site."),
        max: maxArg(50)
      }),
      annotations: READ
    },
    async ({ siteUid, max }, signal) => listResult("devices", await dattoList(devicesPath(siteUid), "devices", { max, signal }))
  );

  defineTool(
    server,
    "datto_find_device",
    {
      title: "Find Device",
      description:
        "Find devices by hostname and return each one's UID with a short summary. Use this before datto_get_device when you have a hostname instead of a UID.",
      inputSchema: z.strictObject({
        hostname: z.string().trim().min(1).describe("Hostname to search for, e.g. APP-HV-HOST06"),
        siteUid: siteUidArg.optional().describe("Only look at this site"),
        exactMatch: z.boolean().default(true).describe("Match the whole hostname (case-insensitive). false also finds partial matches."),
        max: maxArg(25, 250)
      }),
      annotations: READ
    },
    async ({ hostname, siteUid, exactMatch, max }, signal) => {
      const needle = hostname.toLowerCase();
      const page = await dattoList<Device>(devicesPath(siteUid), "devices", {
        max,
        // Only the account endpoint filters by hostname itself (partial match)
        query: siteUid ? {} : { hostname },
        filter: device => {
          const candidate = device.hostname?.trim().toLowerCase() ?? "";
          return exactMatch ? candidate === needle : candidate.includes(needle);
        },
        signal
      });
      if (page.items.length === 0) {
        const hint = exactMatch ? "Try exactMatch: false for partial matches." : "Check the name with datto_list_devices.";
        throw new Error(`No device found with hostname "${hostname}"${siteUid ? ` at site ${siteUid}` : ""}. ${hint}`);
      }
      return listResult("devices", {
        hasMore: page.hasMore,
        items: page.items.map(d => ({
          uid: d.uid,
          hostname: d.hostname,
          siteUid: d.siteUid,
          siteName: d.siteName,
          online: d.online,
          intIpAddress: d.intIpAddress,
          operatingSystem: d.operatingSystem,
          lastSeen: d.lastSeen,
          portalUrl: d.portalUrl
        }))
      });
    }
  );

  defineTool(
    server,
    "datto_get_device",
    {
      title: "Get Device",
      description: "Get full details for one device by its UID, including user-defined fields. Empty fields are left out.",
      inputSchema: z.strictObject({ deviceUid: deviceUidArg }),
      annotations: READ
    },
    async ({ deviceUid }, signal) => compact(await dattoRequest({ path: `/device/${seg(deviceUid)}`, signal }))
  );

  defineTool(
    server,
    "datto_get_device_audit",
    {
      title: "Get Device Audit",
      description:
        "Get audit data for a device: hardware and operating system details, or its installed software. Returns { returned, hasMore, software } for software.",
      inputSchema: z.strictObject({
        deviceUid: deviceUidArg,
        auditType: z.enum(["full", "software"]).default("full").describe("'full' for hardware and OS details, 'software' for installed software"),
        max: maxArg(500).describe("Maximum number of software entries (software only)")
      }),
      annotations: READ
    },
    async ({ deviceUid, auditType, max }, signal) => {
      const path = `/audit/device/${seg(deviceUid)}`;
      if (auditType === "full") return compact(await dattoRequest({ path, signal }));
      return listResult("software", await dattoList(`${path}/software`, "software", { max, signal }));
    }
  );

  defineTool(
    server,
    "datto_get_device_patches",
    {
      title: "Get Device Patches",
      description:
        "Get Windows patch status for a device: each patch's install status, severity, reboot requirement and KB article. Returns { returned, hasMore, patches }.",
      inputSchema: z.strictObject({ deviceUid: deviceUidArg, max: maxArg(250) }),
      annotations: READ
    },
    async ({ deviceUid, max }, signal) =>
      listResult("patches", await dattoList(`/device/${seg(deviceUid)}/patches`, "patches", { max, signal }))
  );

  defineTool(
    server,
    "datto_get_site_patches",
    {
      title: "Get Site Patches",
      description: "Get Windows patch status across the devices at a site. Returns { returned, hasMore, patches }.",
      inputSchema: z.strictObject({ siteUid: siteUidArg, max: maxArg(250) }),
      annotations: READ
    },
    async ({ siteUid, max }, signal) =>
      listResult("patches", await dattoList(`/site/${seg(siteUid)}/patches`, "patches", { max, signal }))
  );

  defineTool(
    server,
    "datto_set_device_udf",
    {
      title: "Set Device User-Defined Fields",
      description:
        "Set user-defined fields (udf1 to udf300) on a device. Only the fields you send change. An empty string clears a field.",
      inputSchema: z.strictObject({
        deviceUid: deviceUidArg,
        udf: z
          .record(z.string().regex(/^udf([1-9]\d?|[12]\d\d|300)$/, "use udf1 to udf300"), z.string())
          .refine(fields => Object.keys(fields).length > 0, "must contain at least one field")
          .describe('Values keyed udf1 to udf300, e.g. { "udf3": "Finance" }')
      }),
      annotations: UPDATE,
      write: true
    },
    async ({ deviceUid, udf }, signal) => {
      // The API answers with an empty body, so confirm from the validated input
      await dattoRequest({ method: "POST", path: `/device/${seg(deviceUid)}/udf`, body: udf, signal });
      return { deviceUid, updated: udf };
    }
  );
}
