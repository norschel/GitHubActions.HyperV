import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { before, beforeEach, afterEach, test } from "node:test";
import { Client, ConnectConfig, SyncHostVerifier } from "ssh2";
import { run, scriptParameters as readParameters } from "../index";
import { PowerShellSSHClient } from "../PowerShellSshClient";

const bundle: typeof import("../index") = require("../dist/index.js");
let getInput: typeof import("@actions/core").getInput;
before(async () => { ({ getInput } = await import("@actions/core")); });
const scriptParameters = () => readParameters(getInput);
const original = process.env;
const script = resolve(__dirname, "../ps/HyperVServer.ps1");
const names = "VM one, VM two & 'three'";
beforeEach(() => {
  process.env = { ...original };
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("INPUT_")) delete process.env[key];
  }
  Object.assign(process.env, { INPUT_HOSTNAME: "host", INPUT_VMNAME: names });
});
afterEach(() => { process.env = original; });

test("omits empty optional parameters and defaults to startvm", () => {
  assert.deepEqual(scriptParameters(), { Action: "startvm", ComputerName: "host", VMName: names });
});

test("rejects invalid commands, missing checkpoints, malformed numbers and empty VM names", () => {
  process.env.INPUT_COMMAND = "stopvm";
  assert.throws(scriptParameters, /Invalid command/);
  process.env.INPUT_COMMAND = "restorecheckpoint";
  assert.throws(scriptParameters, /checkpointname/);
  process.env.INPUT_CHECKPOINTNAME = "snapshot one";
  process.env.INPUT_STARTVMWAITTIMEBASEDCHECKINTERVAL = "10abc";
  assert.throws(scriptParameters, /integer/);
  process.env.INPUT_VMNAME = "first, ,second";
  assert.throws(scriptParameters, /empty VM/);
});

test("unsupported runners fail the bundled action", async () => {
  await assert.rejects(run("linux"), /requires Windows/);
  if (process.platform !== "win32") {
    const result = childProcess.spawnSync(process.execPath, [resolve(__dirname, "../dist/index.js")], {
      cwd: tmpdir(), encoding: "utf8",
    });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /::error::.*requires Windows/);
  }
});

test("bundle launches its own script from outside the action with literal arguments", async t => {
  const cwd = process.cwd();
  t.after(() => process.chdir(cwd));
  process.chdir(tmpdir());
  process.env.INPUT_COMMAND = "CreateCheckpoint";
  process.env.INPUT_CHECKPOINTNAME = "pre-release & QA";
  const spawn = t.mock.method(childProcess, "spawn", () => {
    const child = new EventEmitter();
    queueMicrotask(() => child.emit("close", 0));
    return child;
  });
  await bundle.run("win32");
  assert.deepEqual(spawn.mock.calls[0].arguments, ["pwsh", [
    "-NoProfile", "-NonInteractive", "-File", script, "-ComputerName", "host",
    "-Action", "createcheckpoint", "-VMName", names, "-CheckpointName", "pre-release & QA",
  ], { stdio: "inherit" }]);
});

test("Windows PowerShell reports spawn errors and nonzero exit codes", async t => {
  process.env.INPUT_PWSHCORE = "false";
  let failed = false;
  t.mock.method(childProcess, "spawn", (shell: string) => {
    assert.equal(shell, "powershell.exe");
    const child = new EventEmitter();
    queueMicrotask(() => failed ? child.emit("close", 9) : child.emit("error", new Error("missing shell")));
    return child;
  });
  await assert.rejects(run("win32"), /missing shell/);
  failed = true;
  await assert.rejects(run("win32"), /code 9/);
});

function sshInputs() {
  Object.assign(process.env, {
    INPUT_SSHMODE: "true", INPUT_SSHHOSTNAME: "gateway", INPUT_SSHUSERNAME: "runner",
    INPUT_SSHPASSWORD: " password ",
    INPUT_SSHHOSTFINGERPRINT: "SHA256:mMqNFkZX1musX+JNx4OV7g8Qo14Z0TWl8OwJN0GrZcY",
  });
}

test("refuses an invalid SSH port before connecting", async () => {
  sshInputs();
  process.env.INPUT_SSHPORT = "22xyz";
  await assert.rejects(run(), /sshport/);
});

test("refuses missing or invalid host pins and out-of-range timeouts before connecting", async t => {
  const connect = t.mock.method(Client.prototype, "connect", () => { throw new Error("unexpected connection"); });
  sshInputs();
  for (const timeout of ["0", "1.5", "2147484"]) {
    process.env.INPUT_SSHTIMEOUT = timeout;
    await assert.rejects(run(), /sshtimeout/);
  }
  delete process.env.INPUT_SSHTIMEOUT;
  for (const pin of ["", "MD5:abc", "SHA256:short", "off", "0", "true"]) {
    process.env.INPUT_SSHHOSTFINGERPRINT = pin;
    await assert.rejects(run(), /sshhostfingerprint/);
  }
  assert.equal(connect.mock.callCount(), 0);
});

test("sshhostfingerprint false skips host verification and warns before connecting", async t => {
  sshInputs();
  process.env.INPUT_SSHHOSTFINGERPRINT = "false";
  let output = "";
  t.mock.method(process.stdout, "write", (text: string) => {
    output += text;
    return true;
  });
  t.mock.method(Client.prototype, "connect", (options: ConnectConfig) => {
    assert.match(output, /::warning::SSH host verification is disabled/);
    assert.equal(options.hostVerifier, undefined);
    throw new Error("mock connection stopped");
  });
  await assert.rejects(run(), /mock connection stopped/);
});

for (const key of [true, false]) {
  test(`SSH honors pwshcore with ${key ? "key" : "password"} authentication`, async t => {
    sshInputs();
    process.env.INPUT_PWSHCORE = String(!key);
    if (key) process.env.INPUT_SSHPRIVATEKEY = "key";
    let config: ConnectConfig | undefined;
    t.mock.method(Client.prototype, "connect", function (this: Client, options: ConnectConfig) {
      config = options;
      this.emit("ready");
    });
    t.mock.method(Client.prototype, "end", () => {});
    t.mock.method(Client.prototype, "exec", (command: string, callback: Function) => {
      assert.equal(command.split(" ")[0], key ? "powershell.exe" : "pwsh");
      callback(new Error("mock exec error"));
    });
    await assert.rejects(run(), /mock exec error/);
    assert.ok(config);
    const { hostVerifier, ...options } = config;
    const verify = hostVerifier as SyncHostVerifier;
    assert.equal(verify(Buffer.from("test host key")), true);
    assert.equal(verify(Buffer.from("different key")), false);
    assert.deepEqual(options, {
      host: "gateway", port: 22, username: "runner",
      ...(key ? { privateKey: "key" } : { password: " password " }),
    });
  });
}

class MockSSH extends EventEmitter {
  commands: string[] = [];
  uploads: string[] = [];
  ended = false;
  destroyed = false;
  sftpEnded = false;
  input = "";
  constructor(readonly failure?: "upload" | "sftp" | "exit" | "disconnect" | "stalled-upload" | "stalled-command") { super(); }
  connect() { this.emit("ready"); }
  end() { this.ended = true; }
  destroy() { this.destroyed = true; this.emit("close"); }
  sftp(callback: Function) {
    if (this.failure === "sftp") return callback(new Error("SFTP unavailable"));
    callback(null, {
      fastPut: (local: string, remote: string, done: Function) => {
        this.uploads.push(local);
        if (this.failure === "stalled-upload") return;
        assert.ok(remote.startsWith("C:\\Temp Folder\\"));
        done(this.failure === "upload" ? new Error("upload failed") : null);
      },
      end: () => { this.sftpEnded = true; },
    });
  }
  exec(command: string, callback: Function) {
    const code = Buffer.from(command.split(" ").pop()!, "base64").toString("utf16le");
    this.commands.push(code);
    const stream = Object.assign(new EventEmitter(), {
      stderr: new EventEmitter(),
      end: (data: string) => { this.input = data; },
    });
    callback(null, stream);
    if (code.includes("New-Item")) stream.emit("data", Buffer.from("C:\\Temp Folder\r\n"));
    if (code.includes("ReadLine") && this.failure === "disconnect") return this.emit("close");
    if (code.includes("ReadLine") && this.failure === "stalled-command") return;
    stream.emit("close", code.includes("ReadLine") && this.failure === "exit" ? 7 : 0);
  }
}

test("SSH uploads both scripts, sends parameters as data and finishes cleanup", async () => {
  const connection = new MockSSH();
  const client = new PowerShellSSHClient({}, "pwsh", connection as unknown as Client);
  await client.executeScript(script, scriptParameters(), 5000);
  assert.deepEqual(connection.uploads, [script, resolve(__dirname, "../ps/Logging.ps1")]);
  assert.deepEqual(JSON.parse(connection.input, (key, value) =>
    key ? Buffer.from(value, "base64").toString() : value), scriptParameters());
  assert.ok(connection.commands.every(code => !code.includes(names)));
  assert.match(connection.commands[2], /Remove-Item/);
  assert.ok(connection.ended && connection.sftpEnded);
});

test("PowerShell receives distinct timestamp names and Unicode literally over SSH stdin", async () => {
  const connection = new MockSSH();
  const client = new PowerShellSSHClient({}, "pwsh", connection as unknown as Client);
  const parameters = {
    VMName: "2026-12-27T18:05:46.123Z", CheckpointName: "2026-12-27T18:05:46.998Z",
    ComputerName: "höst", Action: "createcheckpoint",
  };
  await client.executeScript(script, parameters, 5000);
  // Exercise the real decoder, substituting a harmless echo for the Hyper-V script.
  const decoder = connection.commands[1].replace(
    "& (Join-Path $dir 'HyperVServer.ps1') @parameters", "$parameters | ConvertTo-Json -Compress");
  const result = childProcess.spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-EncodedCommand",
    Buffer.from(decoder, "utf16le").toString("base64")],
    { input: connection.input, encoding: "utf8", timeout: 15000 });
  assert.equal(result.status, 0, result.error?.message || result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), parameters);
});

for (const failure of ["stalled-upload", "stalled-command"] as const) {
  test(`SSH aborts a ${failure} at the overall deadline`, async () => {
    const connection = new MockSSH(failure);
    const client = new PowerShellSSHClient({}, "pwsh", connection as unknown as Client);
    await assert.rejects(client.executeScript(script, scriptParameters(), 20), /timed out/);
    assert.ok(connection.destroyed && connection.ended);
  });
}

for (const [failure, expected] of [
  ["sftp", /SFTP unavailable/], ["upload", /upload failed/],
  ["exit", /code 7/], ["disconnect", /closed unexpectedly/],
] as const) {
  test(`SSH closes after ${failure} failure`, async () => {
    const connection = new MockSSH(failure);
    const client = new PowerShellSSHClient({}, "pwsh", connection as unknown as Client);
    await assert.rejects(client.executeScript(script, scriptParameters(), 5000), expected);
    if (failure !== "disconnect") assert.match(connection.commands.at(-1)!, /Remove-Item/);
    assert.ok(connection.ended);
  });
}
