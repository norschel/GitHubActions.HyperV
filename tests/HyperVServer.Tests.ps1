# Only the stub signatures below are needed. Pester provides their implementations.
[Diagnostics.CodeAnalysis.SuppressMessageAttribute('PSReviewUnusedParameter', '', Scope='Function', Target='*-VM*')]
[Diagnostics.CodeAnalysis.SuppressMessageAttribute('PSUseShouldProcessForStateChangingFunctions', '', Scope='Function', Target='^(Start|Stop)-VM$')]
[Diagnostics.CodeAnalysis.SuppressMessageAttribute('PSShouldProcess', '', Scope='Function', Target='^(Restore|Remove)-VMCheckpoint$')]
param()

BeforeAll {
    $script:scriptPath = Join-Path $PSScriptRoot '../ps/HyperVServer.ps1'

    # Stand-ins keep the tests independent of the installed Hyper-V module.
    function Get-VM { [CmdletBinding()]param($Name, $ComputerName) }
    function Start-VM { [CmdletBinding()]param($Name, $ComputerName) }
    function Stop-VM { [CmdletBinding()]param($Name, $ComputerName, [switch]$Force, [switch]$TurnOff) }
    function Disable-VMEventing { param($ComputerName, [switch]$Force) }
    function Enable-VMEventing { param($ComputerName, [switch]$Force) }
    function Get-VMCheckpoint { [CmdletBinding()]param($VMName, $ComputerName, $ParentOf) }
    function Checkpoint-VM { [CmdletBinding()]param($Name, $ComputerName, $CheckpointName) }
    function Restore-VMCheckpoint { [CmdletBinding(SupportsShouldProcess)]param($VMSnapshot) }
    function Remove-VMCheckpoint { [CmdletBinding(SupportsShouldProcess)]param($VMSnapshot) }
}

Describe 'Hyper-V script' {
    BeforeEach {
        $vms = @{}
        foreach ($target in 'first VM', 'second') {
            $vms[$target] = [pscustomobject]@{
                Name = $target
                State = 'Running'
                Status = 'Operating normally'
                Heartbeat = 'OkApplicationsHealthy'
                Uptime = [TimeSpan]::FromSeconds(605)
            }
        }
        $script:clock = @{ elapsed = 0 }
        $script:options = @{ ComputerName = 'host'; VMName = 'first VM, second' }
        Mock Get-VM { $vms[$Name] }
        Mock Start-VM { $vms[$Name].State = 'Running' }
        Mock Stop-VM { $vms[$Name].State = 'Off' }
        Mock Disable-VMEventing {}
        Mock Enable-VMEventing {}
        Mock Start-Sleep { throw 'Unexpected polling delay' }
    }

    It 'uses the legacy eventing parameters with module version 1.1 and a single target' {
        Mock Import-Module {} -ParameterFilter { $Name -eq 'Hyper-V' }
        $options.VMName = 'first VM'
        & $scriptPath @options -Action startvm -HyperV_PsModuleVersion '1.1'
        Should -Invoke Disable-VMEventing -Exactly -Times 1 -ParameterFilter { !$ComputerName }
        Should -Invoke Enable-VMEventing -Exactly -Times 1 -ParameterFilter { !$ComputerName }
        Should -Invoke Start-VM -Times 0
    }

    It 'validates the entire VM list before stopping anything and restores eventing' {
        $vms.Remove('second')
        { & $scriptPath @options -Action turnoffvm } | Should -Throw '*second*'
        Should -Invoke Stop-VM -Times 0
        Should -Invoke Enable-VMEventing -Exactly -Times 1 -ParameterFilter { $ComputerName -eq 'host' }
    }

    It 'rejects invalid targets before making changes' -ForEach @('a,,b', 'a,A', 'vm*') {
        { & $scriptPath -Action startvm -ComputerName $options.ComputerName -VMName $_ } | Should -Throw
        Should -Invoke Disable-VMEventing -Times 0
    }

    It 'starts only stopped VMs and waits for each heartbeat independently' {
        $vms['first VM'].Heartbeat = 'NoContact'
        $vms['second'].State = 'Off'
        Mock Start-Sleep { $vms['first VM'].Heartbeat = 'OkApplicationsHealthy' }
        & $scriptPath @options -Action StartVM
        Should -Invoke Start-VM -Exactly -Times 1 -ParameterFilter { $Name -eq 'second' }
        Should -Invoke Start-Sleep -Exactly -Times 1
        Should -Invoke Get-VM -Exactly -Times 4 -ParameterFilter { $Name -eq 'first VM' }
        Should -Invoke Get-VM -Exactly -Times 4 -ParameterFilter { $Name -eq 'second' }
    }

    It 'keeps polling if an earlier VM goes offline before the last VM is healthy' {
        $vms.second.Heartbeat = 'NoContact'
        Mock Start-Sleep {
            if ($clock.elapsed++ -eq 0) {
                $vms['first VM'].State = 'Off'
                $vms.second.Heartbeat = 'OkApplicationsHealthy'
            }
            else {
                $vms['first VM'].State = 'Running'
            }
        }
        & $scriptPath @options -Action startvm
        Should -Invoke Start-Sleep -Exactly -Times 2
    }

    It 'fails when a VM powers off during the fixed startup wait' {
        Mock Start-Sleep { $vms.second.State = 'Off' }
        { & $scriptPath @options -Action startvm -StartVMStatusCheckType WaitingTime -StartVMWaitTimeBasedCheckInterval 1 } |
            Should -Throw '*running after startup wait*second*'
        Should -Invoke Enable-VMEventing -Exactly -Times 1
    }

    It 'times out an unhealthy VM and identifies the unfinished target' {
        $vms['first VM'].Heartbeat = 'NoContact'
        Mock Start-Sleep {
            if ($clock.elapsed++) { throw 'Timeout was ignored' }
            [Threading.Thread]::Sleep(1001)
        }
        { & $scriptPath @options -Action startvm -HyperV_StartVMAppHealthyHeartbeatTimeout 1 } |
            Should -Throw '*Timed out*first VM*'
        Should -Invoke Enable-VMEventing -Exactly -Times 1
    }

    It 'waits the full <duration> seconds with <notifications> notifications' -ForEach @(
        @{ duration = 15; notifications = 30 }
        @{ duration = 61; notifications = 4 }
        @{ duration = 0; notifications = 0 }
    ) {
        Mock Start-Sleep { $clock.elapsed += $Seconds }
        & $scriptPath @options -Action startvm -StartVMStatusCheckType WaitingTime -StartVMWaitTimeBasedCheckInterval $duration -HyperV_StartVMWaitingNumberOfStatusNotifications $notifications
        $clock.elapsed | Should -Be $duration
        Should -Invoke Start-Sleep -Exactly -Times ([Math]::Min($duration, $notifications))
    }

    It 'fails on a forced power-off error' {
        Mock Stop-VM { Write-Error 'Cannot stop this VM' }
        { & $scriptPath @options -Action turnoffvm } | Should -Throw '*Cannot stop*'
        Should -Invoke Enable-VMEventing -Exactly -Times 1
    }

    It 'waits until power off is confirmed for <command>' -ForEach @(
        @{ command = 'shutdownvm'; forced = $false }
        @{ command = 'turnoffvm'; forced = $true }
    ) {
        Mock Stop-VM { $vms[$Name].State = 'Stopping' }
        Mock Start-Sleep { foreach ($vm in $vms.Values) { $vm.State = 'Off' } }
        & $scriptPath @options -Action $command
        Should -Invoke Stop-VM -Times 2 -Exactly -ParameterFilter { [bool]$TurnOff -eq $forced }
        Should -Invoke Start-Sleep -Exactly -Times 1
    }

    It 'checks every checkpoint before restoring any VM' {
        Mock Get-VMCheckpoint { if ($VMName -eq 'first VM') { @{ Name = 'test'; Id = 'first-id' } } }
        Mock Restore-VMCheckpoint {}
        { & $scriptPath @options -Action restorecheckpoint -CheckpointName test } | Should -Throw '*second*'
        Should -Invoke Restore-VMCheckpoint -Times 0
    }

    It 'waits for the restored checkpoint ID even when the VM already looks idle' {
        $options.VMName = 'second'
        Mock Get-VMCheckpoint {
            if ($ParentOf -and !$clock.elapsed) { return @{ Name = 'test'; Id = 'wrong-id' } }
            @{ Name = 'test'; Id = 'target-id' }
        }
        Mock Restore-VMCheckpoint {}
        Mock Start-Sleep { $clock.elapsed++ }
        & $scriptPath @options -Action restorecheckpoint -CheckpointName test
        Should -Invoke Restore-VMCheckpoint -Exactly -Times 1 -ParameterFilter { $VMSnapshot.Id -eq 'target-id' }
        Should -Invoke Start-Sleep -Exactly -Times 1
    }

    It 'rejects a checkpoint without an ID before restoring any VM' {
        Mock Get-VMCheckpoint {
            if ($VMName -eq 'second') { return @{ Name = 'test' } }
            @{ Name = 'test'; Id = 'first-id' }
        }
        Mock Restore-VMCheckpoint {}
        { & $scriptPath @options -Action restorecheckpoint -CheckpointName test } |
            Should -Throw '*checkpoint ID*second*'
        Should -Invoke Restore-VMCheckpoint -Times 0
        Should -Invoke Enable-VMEventing -Exactly -Times 1
    }

    It 'verifies creation, restoration and removal for both VMs' {
        $snapshots = @{}
        Mock Get-VMCheckpoint {
            if ($ParentOf) { return $snapshots[$ParentOf.Name] }
            $snapshots[$VMName]
        }
        Mock Checkpoint-VM { $snapshots[$Name] = @{ Name = $CheckpointName; Id = [guid]::NewGuid(); VMName = $Name } }
        Mock Restore-VMCheckpoint {}
        Mock Remove-VMCheckpoint { $snapshots.Remove($VMSnapshot.VMName) }
        foreach ($command in 'createcheckpoint', 'restorecheckpoint', 'removecheckpoint') {
            & $scriptPath @options -Action $command -CheckpointName 'test snapshot'
        }
        Should -Invoke Checkpoint-VM -Times 2 -Exactly
        Should -Invoke Restore-VMCheckpoint -Times 2 -Exactly
        Should -Invoke Remove-VMCheckpoint -Times 2 -Exactly
        $snapshots.Count | Should -Be 0
    }
}
