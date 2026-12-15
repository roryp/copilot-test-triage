import {existsSync} from "node:fs";
import {delimiter, isAbsolute, join} from "node:path";
import {CopilotClient, RuntimeConnection} from "@microsoft/copilot-sdk";

// The SDK's bundled runtime (1.0.122 in SDK 2.0.9) has no Decision API, so prefer an installed Copilot CLI.
export function findCli(env = process.env, platform = process.platform) {
  if (env.COPILOT_CLI_PATH) return env.COPILOT_CLI_PATH;
  const executable = platform === "win32" ? "copilot.exe" : "copilot";
  return env.PATH?.split(delimiter).filter(isAbsolute)
    .map(dir => join(dir, executable)).find(existsSync);
}

export function createClient(path = findCli()) {
  return new CopilotClient({mode: "coding-agent", runtime: RuntimeConnection.forSpawnedStdio({path})});
}
