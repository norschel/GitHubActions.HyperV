import { spawn } from "node:child_process";
import { basename, resolve } from "node:path";
import { createHash } from "node:crypto";
import { PowerShellSSHClient } from "./PowerShellSshClient";

// Load the ESM-only toolkit in the same ncc bundle as the CommonJS entry point.
const core = import(/* webpackMode: "eager" */ "@actions/core");

// tsc emits beside index.ts, while the published ncc bundle lives in dist/.
const actionRoot = basename(__dirname) === "dist" ? resolve(__dirname, "..") : __dirname;
const scriptPath = resolve(actionRoot, "ps", "HyperVServer.ps1");
const commands = [
  "startvm", "shutdownvm", "turnoffvm",
  "createcheckpoint", "restorecheckpoint", "removecheckpoint",
];

function flag(name: string, input: string, fallback: boolean): boolean {
  const value = input.toLowerCase();
  if (!value) return fallback;
  if (["true", "1", "on", "yes"].includes(value)) return true;
  if (["false", "0", "off", "no"].includes(value)) return false;
  throw new Error(`${name} must be true or false.`);
}

function integer(name: string, value: string, min = 1, max = 2147483647): number {
  const number = Number(value);
  if (!/^\d+$/.test(value) || number < min || number > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  }
  return number;
}

export function scriptParameters(getInput: typeof import("@actions/core").getInput): Record<string, string> {
  const Action = getInput("command").toLowerCase() || "startvm";
  if (!commands.includes(Action)) {
    throw new Error(`Invalid command. Choose one of ${commands.join(", ")}.`);
  }
  const parameters: Record<string, string> = {
    ComputerName: getInput("hostname", { required: true }),
    Action,
    VMName: getInput("vmname", { required: true }),
  };
  if (parameters.VMName.split(",").some(name => !name.trim())) {
    throw new Error("vmname contains an empty VM name.");
  }
  const checkpoint = getInput("checkpointname", { required: Action.endsWith("checkpoint") });
  if (checkpoint) parameters.CheckpointName = checkpoint;

  for (const name of ["StartVMStatusCheckType", "HyperV_PsModuleVersion"]) {
    const value = getInput(name);
    if (value) parameters[name] = value;
  }
  for (const name of [
    "StartVMWaitTimeBasedCheckInterval",
    "HyperV_StartVMWaitingNumberOfStatusNotifications",
    "HyperV_StartVMAppHealthyHeartbeatTimeout",
  ]) {
    const value = getInput(name);
    if (value) parameters[name] = String(integer(name, value, 0));
  }
  for (const [name, value] of Object.entries(parameters)) {
    if (/^[-\u2013\u2014\u2015]|[\r\n\0]/.test(value)) {
      throw new Error(`${name} cannot start with a dash or contain line breaks or null characters.`);
    }
  }
  return parameters;
}

export async function run(platform = process.platform): Promise<void> {
  const { getInput, warning } = await core;
  const sshMode = flag("sshmode", getInput("sshmode"), false);
  if (!sshMode && platform !== "win32") {
    throw new Error("PowerShell remote mode requires Windows. Enable sshmode on this runner.");
  }
  const shell = flag("pwshcore", getInput("pwshcore"), true) ? "pwsh" : "powershell.exe";
  const parameters = scriptParameters(getInput);

  if (sshMode) {
    const fingerprint = getInput("sshhostfingerprint", { required: true });
    const skipHostVerification = fingerprint.toLowerCase() === "false";
    if (skipHostVerification) {
      warning("SSH host verification is disabled. The action will accept any server host key.");
    } else if (!/^SHA256:[A-Za-z0-9+/]{43}$/.test(fingerprint)) {
      throw new Error("sshhostfingerprint must be an OpenSSH SHA256 fingerprint or false.");
    }
    const timeout = integer("sshtimeout", getInput("sshtimeout") || "1800", 1, 2147483);
    const privateKey = getInput("sshprivatekey");
    const client = new PowerShellSSHClient({
      host: getInput("sshhostname", { required: true }),
      port: integer("sshport", getInput("sshport") || "22", 1, 65535),
      hostVerifier: skipHostVerification ? undefined : (key: Buffer) =>
        "SHA256:" + createHash("sha256").update(key).digest("base64").replace(/=$/, "") === fingerprint,
      username: getInput("sshusername", { required: true }),
      ...(privateKey ? { privateKey } : {
        password: getInput("sshpassword", { required: true, trimWhitespace: false }),
      }),
    }, shell);
    await client.executeScript(scriptPath, parameters, timeout * 1000);
    return;
  }

  const args = Object.entries(parameters).flatMap(([name, value]) => [`-${name}`, value]);
  await new Promise<void>((resolve, reject) => {
    const child = spawn(shell, ["-NoProfile", "-NonInteractive", "-File", scriptPath, ...args], {
      stdio: "inherit",
    });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`PowerShell exited with ${signal || "code " + code}.`));
    });
  });
}

if (require.main === module) {
  run().catch(async error => {
    const { setFailed } = await core;
    setFailed(error instanceof Error ? error.message : String(error));
  });
}
