[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [ValidateSet('startvm', 'shutdownvm', 'turnoffvm', 'createcheckpoint', 'restorecheckpoint', 'removecheckpoint')]
    [string]$Action,
    [Parameter(Mandatory)]
    [string]$VMName,
    [Parameter(Mandatory)]
    [string]$ComputerName,
    [string]$CheckpointName,
    [ValidateRange(0, 2147483647)]
    [int]$StartVMWaitTimeBasedCheckInterval = 60,
    [ValidateSet('HeartBeatApplicationsHealthy', 'WaitingTime', 'None')]
    [string]$StartVMStatusCheckType = 'HeartBeatApplicationsHealthy',
    [ValidateRange(0, 2147483647)]
    [int]$HyperV_StartVMWaitingNumberOfStatusNotifications = 30,
    [ValidateRange(0, 2147483647)]
    [int]$HyperV_StartVMAppHealthyHeartbeatTimeout = 300,
    [string]$HyperV_PsModuleVersion
)

$ErrorActionPreference = 'Stop'
$ConfirmPreference = 'None'
. (Join-Path $PSScriptRoot 'Logging.ps1')

function Get-TargetVM {
    param([string]$Name)

    $matchesFound = @(Get-VM -Name $Name -ComputerName $ComputerName -ErrorAction Stop)
    if ($matchesFound.Count -ne 1 -or $matchesFound[0].Name -ne $Name) {
        throw "Expected exactly one VM named '$Name' on $ComputerName."
    }
    return $matchesFound[0]
}

function Test-TargetCheckpoint {
    param([string]$Name)

    $checkpoints = @(Get-VMCheckpoint -VMName $Name -ComputerName $ComputerName -ErrorAction Stop |
        Where-Object { $_.Name -eq $CheckpointName })
    if ($checkpoints.Count -gt 1) {
        throw "Multiple checkpoints named '$CheckpointName' exist on '$Name'."
    }
    return $checkpoints.Count -eq 1
}

function Wait-VMState {
    param(
        [string[]]$Names,
        [string]$Description,
        [scriptblock]$Ready,
        [int]$TimeoutSeconds = 300,
        [switch]$TurnOffOnTimeout
    )

    $timer = [System.Diagnostics.Stopwatch]::StartNew()
    $pending = $Names
    while ($pending.Count -gt 0) {
        $remaining = @()
        foreach ($name in $pending) {
            $vm = Get-TargetVM $name
            if (& $Ready $vm) {
                write-LogInfo "VM '$name' reached the requested state ($Description)."
            }
            else {
                $remaining += $name
            }
        }
        if (!$remaining.Count) { return }
        $pending = $remaining
        $secondsLeft = $TimeoutSeconds - $timer.Elapsed.TotalSeconds
        if ($secondsLeft -le 0) {
            if ($TurnOffOnTimeout) {
                write-LogWarning "Shutdown timed out. Forcing power off for $($pending -join ', ')."
                Stop-TargetVM -Names $pending -TurnOff
                return
            }
            throw "Timed out after $TimeoutSeconds seconds waiting for $Description on $($pending -join ', ')."
        }
        write-LogInfo "Waiting for $Description on $($pending -join ', ')."
        Start-Sleep -Milliseconds ([int][Math]::Ceiling([Math]::Min(5.0, $secondsLeft) * 1000))
    }
}

function Wait-StartupInterval {
    param([int]$Seconds, [int]$Notifications)

    if ($Seconds -eq 0) { return }
    if ($Notifications -eq 0) { $Notifications = 30 }
    $count = [Math]::Min($Seconds, $Notifications)
    # Round cumulative targets so short and uneven intervals keep their full duration.
    $elapsed = 0
    for ($i = 1; $i -le $count; $i++) {
        $target = [int][Math]::Ceiling([double]$Seconds * $i / $count)
        Start-Sleep -Seconds ($target - $elapsed)
        $elapsed = $target
        write-LogInfo "Startup wait remaining: $($Seconds - $elapsed) seconds."
    }
}

function Start-TargetVM {
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [string[]]$Names,
        [string]$CheckType,
        [int]$Timeout,
        [int]$WaitSeconds,
        [int]$Notifications
    )

    foreach ($name in $Names) {
        $vm = Get-TargetVM $name
        if ($vm.State -notin 'Running', 'Starting' -and $PSCmdlet.ShouldProcess($name, 'Start VM')) {
            write-LogInfo "Starting VM '$name' on $ComputerName."
            Start-VM -Name $name -ComputerName $ComputerName -ErrorAction Stop
        }
    }

    if (!$timeout) { $timeout = 300 }
    switch ($CheckType) {
        'HeartBeatApplicationsHealthy' {
            Wait-VMState $Names 'healthy application heartbeat' -TimeoutSeconds $timeout -Ready {
                param($vm)
                $vm.State -eq 'Running' -and $vm.Heartbeat -eq 'OkApplicationsHealthy'
            }
        }
        'WaitingTime' {
            Wait-VMState $Names 'running' -TimeoutSeconds $timeout -Ready { param($vm) $vm.State -eq 'Running' }
            Wait-StartupInterval $WaitSeconds $Notifications
        }
        'None' { write-LogInfo 'Skipping startup status checks.' }
    }
}

function Stop-TargetVM {
    [CmdletBinding(SupportsShouldProcess)]
    param([string[]]$Names, [switch]$TurnOff)

    foreach ($name in $Names) {
        $vm = Get-TargetVM $name
        if ($vm.State -ne 'Off' -and $PSCmdlet.ShouldProcess($name, 'Stop VM')) {
            write-LogInfo "Stopping VM '$name' on $ComputerName."
            if ($TurnOff) {
                Stop-VM -Name $name -ComputerName $ComputerName -TurnOff -Force -ErrorAction Stop
            }
            else {
                Stop-VM -Name $name -ComputerName $ComputerName -Force -ErrorAction Stop
            }
        }
    }
    Wait-VMState $Names 'power off' -TurnOffOnTimeout:(!$TurnOff) -Ready { param($vm) $vm.State -eq 'Off' }
}

function Invoke-CheckpointAction {
    param([string[]]$Names)

    # Check every target before changing any checkpoint.
    foreach ($name in $Names) {
        $exists = Test-TargetCheckpoint $name
        if ($Action -eq 'createcheckpoint' -and $exists) {
            throw "Checkpoint '$CheckpointName' already exists on '$name'."
        }
        if ($Action -ne 'createcheckpoint' -and !$exists) {
            throw "Checkpoint '$CheckpointName' does not exist on '$name'."
        }
    }

    foreach ($name in $Names) {
        write-LogInfo "Running $Action for '$CheckpointName' on '$name'."
        switch ($Action) {
            'createcheckpoint' {
                Checkpoint-VM -Name $name -ComputerName $ComputerName -CheckpointName $CheckpointName -ErrorAction Stop
            }
            'restorecheckpoint' {
                Restore-VMCheckpoint -VMName $name -ComputerName $ComputerName -Name $CheckpointName -Confirm:$false -ErrorAction Stop
            }
            'removecheckpoint' {
                Remove-VMCheckpoint -VMName $name -ComputerName $ComputerName -Name $CheckpointName -Confirm:$false -ErrorAction Stop
            }
        }
    }

    Wait-VMState $Names $Action -Ready {
        param($vm)
        switch ($Action) {
            'createcheckpoint' { $vm.Status -notmatch 'Creating' -and (Test-TargetCheckpoint $vm.Name) }
            'restorecheckpoint' { $vm.Status -notmatch 'Applying' -and $vm.State -ne 'ApplyingSnapshot' }
            'removecheckpoint' { $vm.Status -notmatch 'Merg' -and !(Test-TargetCheckpoint $vm.Name) }
        }
    }
}

$cacheDisabled = $false
$eventing = @{ Force = $true }
try {
    $names = @($VMName.Split(',') | ForEach-Object { $_.Trim() })
    foreach ($name in $names) {
        if (!$name -or [WildcardPattern]::ContainsWildcardCharacters($name)) {
            throw 'Provide nonempty, exact VM names without wildcards.'
        }
    }
    if (@($names | Group-Object).Count -ne $names.Count) {
        throw 'Duplicate VM names are not allowed.'
    }
    if ($Action -like '*checkpoint' -and ([string]::IsNullOrWhiteSpace($CheckpointName) -or
            [WildcardPattern]::ContainsWildcardCharacters($CheckpointName))) {
        throw 'Provide an exact checkpoint name without wildcards.'
    }

    if ($HyperV_PsModuleVersion) {
        Import-Module -Name Hyper-V -RequiredVersion $HyperV_PsModuleVersion -Force -Global -ErrorAction Stop
    }
    foreach ($command in 'Get-VM', 'Get-VMCheckpoint', 'Restore-VMCheckpoint', 'Start-VM', 'Stop-VM',
        'Checkpoint-VM', 'Remove-VMCheckpoint', 'Disable-VMEventing', 'Enable-VMEventing') {
        if (!(Get-Command $command -ErrorAction SilentlyContinue)) {
            throw "Missing $command. Install the Hyper-V PowerShell management tools on this Windows machine."
        }
    }

    # Legacy Hyper-V modules do not accept -ComputerName for VM eventing.
    if ($HyperV_PsModuleVersion -notin '1.0', '1.1') {
        $eventing.ComputerName = $ComputerName
    }
    Disable-VMEventing @eventing
    $cacheDisabled = $true
    foreach ($name in $names) {
        $null = Get-TargetVM $name
    }

    switch ($Action) {
        'startvm' {
            $startup = @{
                Names = $names
                CheckType = $StartVMStatusCheckType
                Timeout = $HyperV_StartVMAppHealthyHeartbeatTimeout
                WaitSeconds = $StartVMWaitTimeBasedCheckInterval
                Notifications = $HyperV_StartVMWaitingNumberOfStatusNotifications
            }
            Start-TargetVM @startup
        }
        'shutdownvm' { Stop-TargetVM $names }
        'turnoffvm' { Stop-TargetVM $names -TurnOff }
        'createcheckpoint' { Invoke-CheckpointAction $names }
        'restorecheckpoint' { Invoke-CheckpointAction $names }
        'removecheckpoint' { Invoke-CheckpointAction $names }
        default { throw "Invalid command '$Action'." }
    }
}
catch {
    write-LogError $_.Exception.Message
    throw
}
finally {
    if ($cacheDisabled) { Enable-VMEventing @eventing }
}
