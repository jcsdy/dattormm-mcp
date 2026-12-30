import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { dattoList, dattoRequest, seg } from "../datto/client.js";
import { DEFAULT_MAX_JOBS, listDeviceJobs, MAX_MAX_JOBS } from "../datto/deviceJobs.js";
import { compact, defineTool, deviceUidArg, EXECUTE, jobUidArg, listResult, maxArg, READ, uid } from "./common.js";

interface Component {
  uid: string;
  name?: string;
  description?: string;
  categoryCode?: string;
  credentialsRequired?: boolean;
  variables?: { name?: string; type?: string; direction?: boolean; defaultVal?: string; description?: string }[];
}

export function registerJobTools(server: McpServer): void {
  defineTool(
    server,
    "datto_list_components",
    {
      title: "List Components",
      description:
        "List components (the scripts available to run as quick jobs), optionally filtered by name. Returns { returned, hasMore, components }. Use it to find the componentUid for datto_run_quickjob; each component's variables are what that tool's variables argument takes.",
      inputSchema: z.strictObject({
        name: z.string().trim().min(1).optional().describe('Case-insensitive part of the component name, e.g. "disk"'),
        max: maxArg(50)
      }),
      annotations: READ
    },
    async ({ name, max }, signal) => {
      const needle = name?.toLowerCase();
      const page = await dattoList<Component>("/account/components", "components", {
        max,
        filter: needle ? c => Boolean(c.name?.toLowerCase().includes(needle)) : undefined,
        signal
      });
      return listResult("components", {
        hasMore: page.hasMore,
        items: page.items.map(c => ({
          uid: c.uid,
          name: c.name,
          description: c.description,
          categoryCode: c.categoryCode,
          credentialsRequired: c.credentialsRequired,
          variables: c.variables?.map(v => ({
            name: v.name,
            type: v.type,
            direction: v.direction,
            defaultValue: v.defaultVal,
            description: v.description
          }))
        }))
      });
    }
  );

  defineTool(
    server,
    "datto_run_quickjob",
    {
      title: "Run Quick Job",
      description:
        "Run a component on a device as a quick job. This executes a script on a real machine: confirm the device, component and variables with the user first. Returns as soon as the job is created; pass its job.uid to datto_get_job, then datto_get_job_results, datto_get_job_stdout or datto_get_job_stderr. An HTTP 500 usually means the API user's component level is below the component's level, which you can check in the Datto RMM web UI.",
      inputSchema: z.strictObject({
        deviceUid: deviceUidArg,
        jobName: z.string().trim().min(1).describe("Name for the job, shown in Datto RMM"),
        componentUid: uid("Component UID (from datto_list_components)"),
        variables: z.record(z.string(), z.string()).optional().describe('Component variables, e.g. { "Path": "C:\\\\Temp" }')
      }),
      annotations: EXECUTE,
      write: true
    },
    async ({ deviceUid, jobName, componentUid, variables }, signal) =>
      dattoRequest({
        method: "PUT",
        path: `/device/${seg(deviceUid)}/quickjob`,
        body: {
          jobName,
          jobComponent: { componentUid, variables: Object.entries(variables ?? {}).map(([name, value]) => ({ name, value })) }
        },
        signal
      })
  );

  defineTool(
    server,
    "datto_get_job",
    {
      title: "Get Job",
      description: "Get a job's name, creation date and status (active or completed). For the outcome on a device, use datto_get_job_results.",
      inputSchema: z.strictObject({ jobUid: jobUidArg }),
      annotations: READ
    },
    async ({ jobUid }, signal) => dattoRequest({ path: `/job/${seg(jobUid)}`, signal })
  );

  defineTool(
    server,
    "datto_get_job_components",
    {
      title: "Get Job Components",
      description: "Get the components a job runs and the variables it passes them. Returns { returned, hasMore, components }.",
      inputSchema: z.strictObject({ jobUid: jobUidArg, max: maxArg(50) }),
      annotations: READ
    },
    async ({ jobUid, max }, signal) =>
      listResult("components", await dattoList(`/job/${seg(jobUid)}/components`, "jobComponents", { max, signal }))
  );

  const jobOnDevice = z.strictObject({ jobUid: jobUidArg, deviceUid: deviceUidArg });
  const resultPath = (a: { jobUid: string; deviceUid: string }) => `/job/${seg(a.jobUid)}/results/${seg(a.deviceUid)}`;

  defineTool(
    server,
    "datto_get_job_results",
    {
      title: "Get Job Results",
      description:
        "Get the outcome of a job on one device: overall status, run time, and each component's status, warnings and whether it wrote stdout or stderr. For a recurring job this is the latest run.",
      inputSchema: jobOnDevice,
      annotations: READ
    },
    async (args, signal) => dattoRequest({ path: resultPath(args), signal })
  );

  defineTool(
    server,
    "datto_get_job_stdout",
    {
      title: "Get Job Output",
      description: "Get what a job's components wrote to stdout on one device. For a recurring job this is the latest run.",
      inputSchema: jobOnDevice,
      annotations: READ
    },
    async (args, signal) => dattoRequest({ path: `${resultPath(args)}/stdout`, signal })
  );

  defineTool(
    server,
    "datto_get_job_stderr",
    {
      title: "Get Job Errors",
      description: "Get what a job's components wrote to stderr on one device. Use it to find out why a job failed.",
      inputSchema: jobOnDevice,
      annotations: READ
    },
    async (args, signal) => dattoRequest({ path: `${resultPath(args)}/stderr`, signal })
  );

  defineTool(
    server,
    "datto_list_device_jobs",
    {
      title: "List Device Jobs",
      description:
        "List the jobs that ran on a device, newest first, from the activity log. Use it to find a jobUid, then call datto_get_job_results, datto_get_job_stdout or datto_get_job_stderr. Defaults to the last 7 days. Datto RMM keeps results only for a job's latest run on a device, so older runs of a recurring job have no status. Needs the API user to have the Audit: View permission.",
      inputSchema: z.strictObject({
        deviceUid: deviceUidArg,
        since: z.string().optional().describe("Start, as an ISO 8601 date or date-time (UTC if no offset). Default: 7 days before until."),
        until: z.string().optional().describe("End, as an ISO 8601 date or date-time. Default: now."),
        name: z.string().optional().describe('Case-insensitive part of the job name or a component name, e.g. "NitroPDF"'),
        max: maxArg(DEFAULT_MAX_JOBS, MAX_MAX_JOBS)
      }),
      annotations: READ
    },
    async ({ deviceUid, ...options }, signal) => compact(await listDeviceJobs(deviceUid, { ...options, signal }))
  );
}
