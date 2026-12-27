# Norschel (Xebia) Hyper-V Action (HyperV)

Start and stop Hyper-V virtual machines and manage their checkpoints from GitHub Actions without SCVMM.

## Changelog / What's new?

- Unreleased
  - Updated the action runtime and build pipeline to Node.js 24.
  - Fixed script lookup for workflows that use the published action.
  - Both SSH authentication methods and Windows runners now honor `pwshcore`.
    Set it to `false` on machines with only Windows PowerShell.
  - Validate VM and checkpoint targets before making changes. Failed commands,
    unsupported runners and startup timeouts now fail the step.
  - Fixed multi-VM polling, heartbeat timeouts and short startup waits.
  - Isolated each SSH run in its own temporary directory.
  - **Breaking change for SSH users** — supply `sshhostfingerprint` to verify
    the server before authentication. An explicit `false` disables verification
    and logs a warning. SSH operations now time out after 30
    minutes by default. Timestamp names survive the PowerShell handoff.
  - Recheck all VMs together before reporting readiness and verify the
    restored checkpoint ID on each VM.
- v1
  - Ported Azure Pipeline Hyper-V task to GitHub Actions action, based on v8 [VS Marketplace](https://marketplace.visualstudio.com/items?itemName=Orschel.HyperV)
  - Added (PowerShell over) SSH mode (for cross-platform support)
  - Renamed commands for consistency
- v2:  
  - Updated to  @actions/github v6.0.0
  - Node20 support
  - Allow to choose PowerShell Core / Windows PowerShell
  - Moved logging commands into library to allow using core script for GH action and AzD pipeline task

## Usage

<!-- start usage -->

These examples run this repository's unreleased action from a checkout.
In another repository, replace the checkout and `uses: ./` with a reference
to the action pinned to a reviewed commit containing these changes. The
`v2` tag predates the new SSH inputs and support for names with spaces.

### Windows runner

```yaml
- uses: actions/checkout@v7
- name: Start two VMs
  uses: ./
  with:
    hostname: hyperv.example.com
    vmname: 'Build VM 1, Build VM 2'
    command: startvm
    pwshcore: true
```

### SSH from any runner

```yaml
- uses: actions/checkout@v7
- name: Create a checkpoint
  uses: ./
  with:
    hostname: localhost
    vmname: 'Build VM 1'
    command: createcheckpoint
    checkpointname: 'Before upgrade'
    sshmode: true
    sshhostname: hyperv.example.com
    sshhostfingerprint: ${{ vars.HYPERV_SSH_HOST_FINGERPRINT }}
    sshport: 22
    sshusername: ${{ secrets.HYPERV_SSH_USERNAME }}
    sshprivatekey: ${{ secrets.HYPERV_SSH_KEY }}
```

Obtain the fingerprint from a trusted administrator or directly on the
Windows SSH host. For example, run this command on the server if it uses
the default OpenSSH Ed25519 host key.

```powershell
ssh-keygen -lf "$env:ProgramData\ssh\ssh_host_ed25519_key.pub" -E sha256
```

Store just the `SHA256:…` field for the host key negotiated by SSH in the
`HYPERV_SSH_HOST_FINGERPRINT` Actions variable. With a gateway, pin the
gateway's host key. Verify any key rotation before changing the variable.

To disable host verification for a step, replace the fingerprint in its
`with` block with `sshhostfingerprint: false`. The action logs a warning and
accepts any server key. An impersonating server could receive your SSH
password. Omitting the input or leaving it empty still fails in SSH mode.

### Commands and inputs

Supply `hostname` and `vmname` for every operation. Use comma-separated,
distinct VM names. Spaces inside names are preserved. Wildcard patterns and
empty names are rejected. Script arguments cannot begin with a dash or
contain line breaks. The action checks all targets before starting work.
A later failure does not roll back completed operations.

| Command | Behavior |
| --- | --- |
| `startvm` (default) | Start the VMs and wait for the configured startup check. |
| `shutdownvm` | Request shutdown with `Stop-VM -Force`. If VMs remain on after five minutes of polling, force power off for those VMs. |
| `turnoffvm` | Cut power immediately and verify that each VM is off. |
| `createcheckpoint` | Create a checkpoint with the specified name on each VM. |
| `restorecheckpoint` | Restore each VM and verify that its current parent checkpoint ID matches the selected checkpoint. |
| `removecheckpoint` | Delete the specified checkpoint from each VM. |

Both shutdown modes can lose unsaved data. See Microsoft's [Stop-VM documentation](https://learn.microsoft.com/en-us/powershell/module/hyper-v/stop-vm).
All three checkpoint commands require `checkpointname`. Each checkpoint to
restore or remove must exist and have a unique name on its VM.

| Optional input | Default | Behavior |
| --- | --- | --- |
| `pwshcore` | `true` | Use PowerShell 7 (`pwsh`). Set to `false` for Windows PowerShell 5.1 (`powershell.exe`). |
| `startvmstatuschecktype` | `HeartBeatApplicationsHealthy` | Wait for every VM to be running with a healthy application heartbeat. Use `WaitingTime` for guests without heartbeat support, or `None` to skip startup checks. |
| `startvmwaittimebasedcheckinterval` | `60` | Seconds to wait after all VMs are running in `WaitingTime` mode. The action checks them again at the end. |
| `hyperv_startvmwaitingnumberofstatusnotifications` | `30` | Maximum progress messages during that wait. Zero uses the default. |
| `hyperv_startvmapphealthyheartbeattimeout` | `300` | Seconds allowed for startup polling across all VMs. Zero uses the default. The fixed wait follows polling. |
| `hyperv_psmoduleversion` | System default | Load a specific Hyper-V PowerShell module version for older hosts. |
| `sshmode` | `false` | Enable SSH and supply `sshhostname`, `sshhostfingerprint`, `sshusername` and a credential. |
| `sshhostfingerprint` | Required for SSH | OpenSSH SHA256 fingerprint of the SSH server's public host key. A mismatch fails the step. Set to `false` to skip verification (insecure). |
| `sshport` | `22` | SSH server port. |
| `sshtimeout` | `1800` | Overall SSH deadline in seconds (1–2147483), including connection, uploads, execution and cleanup. |

Use a secret for `sshprivatekey` or `sshpassword`. A private key takes precedence
if both are set. The SSH host can be a Windows gateway. In SSH mode,
`hostname` identifies the Hyper-V server as seen from that gateway.
Allow enough time for the startup checks and fixed wait. On timeout, the
action disconnects. Remote operations may continue and temporary files may
remain. Check the VM state before retrying.

<!-- end usage -->

## Prerequisites

Self-hosted runners need [GitHub Actions runner v2.327.1](https://github.com/actions/runner/releases/tag/v2.327.1)
or later to run Node.js 24 actions. The runner supplies Node.js.

Install the selected PowerShell executable and Hyper-V management tools on
the machine running the script. Its account needs Hyper-V management
permissions on the target server.

- Local mode requires a Windows runner. The runner service account runs the script.
- SSH mode supports any runner OS. The Windows SSH server must support command
  execution and SFTP. The SSH user needs access to a writable temporary directory.
  The action uploads both scripts there and attempts cleanup after execution.

## Build and test

Use Node.js 24.x and PowerShell 7 (`pwsh`) to run the build and tests.

```sh
npm ci
npm test
```

`npm test` compiles the TypeScript, rebuilds `dist/index.js` and
`dist/licenses.txt` with ncc and runs
the Node tests. Use `npm run build` for the build alone. Include the rebuilt
bundle with source changes. The build excludes optional native SSH add-ons
so the same bundle can run on different runner platforms.

Run the PowerShell tests with Pester 5.7.1 installed.

```powershell
Invoke-Pester -Path ./tests -CI
```

CI runs mocked tests with PowerShell 7 and Windows PowerShell 5.1. Both manual
workflows operate on the real local VM `win11test` and share a concurrency
group. Assign the `hyperv-win11test` label only to the intended self-hosted
Windows runner. The SSH workflow also needs the host fingerprint variable
above and the `sshusername` and `sshpassword` secrets. Verify the target
before dispatching either workflow.

## Contribute

Contributions to the Hyper-V GitHub Actions action are welcome. Some ways to contribute are to try things out, file issues and make pull-requests.

## The past and the future

This repo and action is based on Azure Pipelines Hyper-V task v8 ([VS Marketplace](https://marketplace.visualstudio.com/items?itemName=Orschel.HyperV)).
In the future we try to use the same back-end script (ps1) for both targets (Azure Pipelines and GitHub Actions.)
