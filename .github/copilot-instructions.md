# Copilot instructions for the Hyper-V GitHub Action

## Project overview

This action manages one or more Hyper-V VMs without SCVMM. TypeScript handles
GitHub Actions inputs and execution. PowerShell controls VMs and checkpoints.

## Layout and execution

- [action.yml](../action.yml) declares the inputs and defaults. GitHub Actions
  runs the checked-in `dist/index.js` bundle on Node.js 24.
- [index.ts](../index.ts) reads inputs with `@actions/core`. Both execution
  modes use `scriptParameters()` to build PowerShell arguments. Pass values
  as separate local arguments or as JSON with individually base64-encoded
  UTF-8 values over SSH stdin. This preserves timestamp strings.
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
  and `removecheckpoint`. The default is `startvm`.
- Keep Windows PowerShell 5.1 and PowerShell 7 compatibility. Preserve older
  Hyper-V module support and restore cmdlet caching in `finally`.
- When changing shell selection, check both SSH authentication paths.
  Both SSH and local execution honor `pwshcore` (default `true`).
- Prefer the SSH private key when both credentials are supplied. Never log
  passwords or private keys. Verify `sshhostfingerprint` before authentication
  unless explicitly set to `false`, which must log a warning. Enforce
  `sshtimeout` across the SSH session. Propagate nonzero exit
  codes through `setFailed` in both execution modes.

## Build and verification

Run from the repository root to reproduce [Check dist](workflows/check-dist.yml)
with Node.js 24.x.

```sh
npm ci
npm test
git diff --ignore-space-at-eol -- dist/
```

Edit TypeScript sources and regenerate the bundle with `tsc` and `ncc` via
`npm run build`. Include resulting `dist/` changes with source or dependency
updates. CI rebuilds into an empty directory and compares all files, including
the list of generated assets.

`npm test` rebuilds the action and licenses and runs the Node tests, including
an SSH parameter round trip through `pwsh`. Run
`Invoke-Pester -Path ./tests -CI` with Pester 5.7.1 to check mocked Hyper-V
operations. CI also runs [PSScriptAnalyzer](workflows/powershell.yml). The manual
[PowerShell](workflows/HyperVActionRemotePowerShellTest.yml) and
[SSH](workflows/HyperVActionSSHModeTest.yml) workflows use self-hosted runners
and modify a real VM and its checkpoints. Verify the target before dispatching.

## Documentation

Update [README.md](../README.md) usage, prerequisites, and changelog for
user-visible changes. Verify defaults against `action.yml`, including SSH
port `22`, and check command names against the PowerShell script.
