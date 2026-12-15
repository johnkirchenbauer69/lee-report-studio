import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { existsSync } from "node:fs";
import type { SalesforceAuthStrategy } from "./SalesforceClient.ts";

async function displayOrg(username: string) {
  const args = ["org", "display", "--target-org", username, "--json"];
  let executable = "sf";
  if (process.platform === "win32") {
    // Invoke the CLI directly without interpolating a username into cmd.exe.
    const bin = [process.env.LOCALAPPDATA, process.env.ProgramFiles]
      .filter((root): root is string => Boolean(root))
      .map(root => path.join(root, "sf", "client", "bin"))
      .find(dir => existsSync(path.join(dir, "run.js")) && existsSync(path.join(dir, "node.exe")));
    if (!bin) throw new Error("Salesforce CLI is unavailable.");
    executable = path.join(bin, "node.exe");
    args.unshift(path.join(bin, "run.js"));
  }
  return (await promisify(execFile)(executable, args, { windowsHide: true, timeout: 90000 })).stdout;
}

export function cliAuth(username: string, display = displayOrg): SalesforceAuthStrategy {
  return {
    mode: "cli",
    async authenticate() {
      try {
        const { result } = JSON.parse(await display(username));
        const url = new URL(result.instanceUrl);
        if (result.username?.toLowerCase() !== username.toLowerCase() ||
            result.connectedStatus !== "Connected" || typeof result.accessToken !== "string" ||
            !result.accessToken || url.protocol !== "https:" || !url.hostname.endsWith(".salesforce.com"))
          throw new Error();
        return { accessToken: result.accessToken, instanceUrl: url.origin };
      } catch {
        // Subprocess errors can contain stdout, including the access token.
        throw new Error("Salesforce CLI sign-in unavailable. Reconnect the configured Salesforce account and retry.");
      }
    },
  };
}
