import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { beforeEach, afterEach, test } from "node:test";
import { Client, ConnectConfig } from "ssh2";
import { run, scriptParameters } from "../index";
import { PowerShellSSHClient } from "../PowerShellSshClient";

const bundle: typeof import("../index") = require("../dist/index.js");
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
  });
}

test("refuses an invalid SSH port before connecting", async () => {
  sshInputs();
  process.env.INPUT_SSHPORT = "22xyz";
  await assert.rejects(run(), /sshport/);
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
    assert.deepEqual(config, {
      host: "gateway", port: 22, username: "runner",
      ...(key ? { privateKey: "key" } : { password: " password " }),
    });
  });
}

class MockSSH extends EventEmitter {
  commands: string[] = [];
  uploads: string[] = [];
  ended = false;
  sftpEnded = false;
  input = "";
  constructor(readonly failure?: "upload" | "sftp" | "exit" | "disconnect") { super(); }
  connect() { this.emit("ready"); }
  end() { this.ended = true; }
  sftp(callback: Function) {
    if (this.failure === "sftp") return callback(new Error("SFTP unavailable"));
    callback(null, {
      fastPut: (local: string, remote: string, done: Function) => {
        this.uploads.push(local);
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
      end: (data: string) => { this.input = Buffer.from(data, "base64").toString(); },
    });
    callback(null, stream);
    if (code.includes("New-Item")) stream.emit("data", Buffer.from("C:\\Temp Folder\r\n"));
    if (code.includes("ReadLine") && this.failure === "disconnect") return this.emit("close");
    stream.emit("close", code.includes("ReadLine") && this.failure === "exit" ? 7 : 0);
  }
}

test("SSH uploads both scripts, sends parameters as data and finishes cleanup", async () => {
  const connection = new MockSSH();
  const client = new PowerShellSSHClient({}, "pwsh", connection as unknown as Client);
  await client.executeScript(script, scriptParameters());
  assert.deepEqual(connection.uploads, [script, resolve(__dirname, "../ps/Logging.ps1")]);
  assert.deepEqual(JSON.parse(connection.input), scriptParameters());
  assert.ok(connection.commands.every(code => !code.includes(names)));
  assert.match(connection.commands[2], /Remove-Item/);
  assert.ok(connection.ended && connection.sftpEnded);
});

for (const [failure, expected] of [
  ["sftp", /SFTP unavailable/], ["upload", /upload failed/],
  ["exit", /code 7/], ["disconnect", /closed unexpectedly/],
] as const) {
  test(`SSH closes after ${failure} failure`, async () => {
    const connection = new MockSSH(failure);
    const client = new PowerShellSSHClient({}, "pwsh", connection as unknown as Client);
    await assert.rejects(client.executeScript(script, scriptParameters()), expected);
    if (failure !== "disconnect") assert.match(connection.commands.at(-1)!, /Remove-Item/);
    assert.ok(connection.ended);
  });
}
