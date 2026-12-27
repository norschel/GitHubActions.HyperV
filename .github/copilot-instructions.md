# Copilot instructions for the Hyper-V GitHub Action

## Project overview

This action manages one or more Hyper-V VMs without SCVMM. TypeScript handles
GitHub Actions inputs and execution. PowerShell controls VMs and checkpoints.

## Layout and execution

- [action.yml](../action.yml) declares the inputs and defaults. GitHub Actions
  runs the checked-in `dist/index.js` bundle on Node.js 20.
- [index.ts](../index.ts) reads inputs with `@actions/core`. Both execution
  modes use `createHyperVScriptCommand()` to build PowerShell arguments.
  - By default, a Windows runner starts PowerShell locally. Hyper-V cmdlets
    target the host specified by `hostname`.
  - With `sshmode: true`, a runner on any supported OS uses
    [PowerShellSshClient.ts](../PowerShellSshClient.ts) and `ssh2` to upload
    both scripts to the Windows SSH host's temporary directory. `sshhostname`
    can be a gateway distinct from the Hyper-V host.
- [ps/HyperVServer.ps1](../ps/HyperVServer.ps1) dispatches commands and polls
  VM state. It loads [ps/Logging.ps1](../ps/Logging.ps1) from `$PSScriptRoot`.
  Keep the scripts together and use the `write-Log*` helpers for workflow output.

## Conventions

- Keep input changes consistent across `action.yml`, `index.ts`, and the
  PowerShell `param()` block for values passed to the script. Map `command`
  to `-Action`, `hostname` to `-ComputerName`, and `vmname` to `-VMName`.
  Omit empty optional arguments. Preserve comma-separated VM names.
- Check the PowerShell `switch ($Action)` when writing examples. It accepts
  `startvm`, `shutdownvm`, `turnoffvm`, `createcheckpoint`, `restorecheckpoint`,
  and `removecheckpoint`. Specify a command explicitly. The manifest default
  `start` and the README example `stopvm` are unsupported.
- Keep Windows PowerShell 5.1 and PowerShell 7 compatibility. Preserve older
  Hyper-V module support and restore cmdlet caching in `finally`.
- When changing shell selection, check both SSH authentication paths.
  Currently `getPwsh()` parses the literal `"pwshcore"` and the private-key
  path uses the client's default shell.
- Prefer the SSH private key when both credentials are supplied. Never log
  passwords or private keys. Propagate nonzero exit codes through `setFailed`
  in both execution modes.

## Build and verification

Run from the repository root to reproduce [Check dist](workflows/check-dist.yml)
with Node.js 23.x.

```sh
npm ci
npm run build
git diff --ignore-space-at-eol -- dist/
```

Edit TypeScript sources and regenerate the bundle with `tsc` and `ncc` via
`npm run build`. Include resulting `dist/` changes with source or dependency
updates. CI expects a clean diff after rebuilding the committed files.

`npm test` is a placeholder that exits with an error. CI runs
[PSScriptAnalyzer](workflows/powershell.yml). The manual
[PowerShell](workflows/HyperVActionRemotePowerShellTest.yml) and
[SSH](workflows/HyperVActionSSHModeTest.yml) workflows use self-hosted runners
and modify a real VM and its checkpoints. Verify the target before dispatching.

## Documentation

Update [README.md](../README.md) usage, prerequisites, and changelog for
user-visible changes. Verify defaults against `action.yml`, including SSH
port `22`, and check command names against the PowerShell script.
