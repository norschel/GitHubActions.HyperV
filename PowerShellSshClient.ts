import { randomUUID } from "node:crypto";
import { dirname, join, win32 } from "node:path";
import { Client, ConnectConfig, SFTPWrapper } from "ssh2";

export class PowerShellSSHClient {
  constructor(
    private readonly config: ConnectConfig,
    private readonly shell: "pwsh" | "powershell.exe",
    private readonly client = new Client(),
  ) {}

  async executeScript(scriptPath: string, parameters: Record<string, string>): Promise<void> {
    const disconnected = new Promise<never>((_, reject) => {
      this.client.on("error", reject);
      this.client.once("close", () => reject(new Error("SSH connection closed unexpectedly.")));
    });
    try {
      const ready = new Promise<void>(resolve => {
        this.client.once("ready", resolve);
        this.client.connect(this.config);
      });
      await Promise.race([ready, disconnected]);
      await Promise.race([this.runRemote(scriptPath, parameters), disconnected]);
    } finally {
      this.client.end();
    }
  }

  private async runRemote(scriptPath: string, parameters: Record<string, string>): Promise<void> {
    // Only the generated directory name is interpolated into PowerShell source.
    const folder = `$dir = Join-Path ([IO.Path]::GetTempPath()) 'hyperv-${randomUUID()}'`;
    const remoteDir = await this.command(`${folder}
      (New-Item -ItemType Directory -Path $dir).FullName`);
    try {
      const sftp = await new Promise<SFTPWrapper>((resolve, reject) => {
        this.client.sftp((error, session) => error ? reject(error) : resolve(session));
      });
      try {
        for (const file of ["HyperVServer.ps1", "Logging.ps1"]) {
          await new Promise<void>((resolve, reject) => {
            sftp.fastPut(join(dirname(scriptPath), file), win32.join(remoteDir, file),
              error => error ? reject(error) : resolve());
          });
        }
      } finally {
        sftp.end();
      }

      // ASCII stdin works with both Windows PowerShell and PowerShell Core.
      const input = Buffer.from(JSON.stringify(parameters), "utf8").toString("base64");
      await this.command(`${folder}
        $bytes = [Convert]::FromBase64String([Console]::ReadLine())
        $values = [Text.Encoding]::UTF8.GetString($bytes) | ConvertFrom-Json
        $parameters = @{}
        foreach ($property in $values.PSObject.Properties) {
          $parameters[$property.Name] = $property.Value
        }
        & (Join-Path $dir 'HyperVServer.ps1') @parameters
        if ($LASTEXITCODE) { exit $LASTEXITCODE }`, input);
    } finally {
      await this.command(`${folder}
        Remove-Item -LiteralPath $dir -Recurse -Force`).catch(error => {
        console.warn("Could not clean up remote temporary directory.", error.message);
      });
    }
  }

  private command(script: string, input?: string): Promise<string> {
    const command = `$ErrorActionPreference = 'Stop'
      [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
      ${script}`;
    const encoded = Buffer.from(command, "utf16le").toString("base64");
    return new Promise((resolve, reject) => {
      this.client.exec(`${this.shell} -NoProfile -NonInteractive -EncodedCommand ${encoded}`, (error, stream) => {
        if (error) return reject(error);
        const output: Buffer[] = [];
        stream.once("error", reject);
        stream.on("data", (chunk: Buffer) => {
          if (input) process.stdout.write(chunk);
          else output.push(chunk);
        });
        stream.stderr.on("data", (chunk: Buffer) => process.stderr.write(chunk));
        stream.once("close", (code: number | null, signal?: string) => {
          if (code !== 0 || signal) {
            reject(new Error(`Remote PowerShell exited with ${signal || "code " + code}.`));
          } else {
            resolve(Buffer.concat(output).toString("utf8").trim());
          }
        });
        if (input) stream.end(input + "\n");
      });
    });
  }
}
