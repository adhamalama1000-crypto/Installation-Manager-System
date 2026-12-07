#Requires -Version 5.1
<#
.SYNOPSIS
  Backs up OR VIP: the database and every uploaded file, as one verified backup generation in
  .orvip\backups\generations (see docs/OR_VIP_WINDOWS_LAUNCHER.md, "Backups"). Nothing is ever
  restored, deleted or overwritten by this script; old generations beyond the newest 14 are
  removed only after a new one has been verified.

.PARAMETER Scheduled
  Run by the daily scheduled task (recorded as a "scheduled" backup; no message box).
.PARAMETER Status
  Show the scheduled task and the newest backup, and change nothing.
.PARAMETER Install
  Create (or update in place) the daily scheduled task for this folder and check that it exists.
.PARAMETER At
  Time of day for the daily task (with -Install), default 02:30.
.PARAMETER NoGui
  Print the result instead of showing a message box.
#>
[CmdletBinding()]
param([switch]$Scheduled, [switch]$Status, [switch]$Install, [string]$At = '02:30', [switch]$NoGui)

$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'OrVip.psm1') -Force -DisableNameChecking
Initialize-OrVip -LogName 'backup'
$quiet = $NoGui -or $Scheduled -or $Status -or $Install

function Show-Result([string]$En, [string]$Ar, [string]$Icon) {
    if ($quiet) { Write-Host $En; if ($Ar) { Write-Host $Ar } }
    else {
        Add-Type -AssemblyName System.Windows.Forms
        [void][System.Windows.Forms.MessageBox]::Show(($En + [Environment]::NewLine + [Environment]::NewLine + $Ar), 'OR VIP ERP', 'OK', $Icon)
    }
}

if ($Status) {
    $task = Get-OrVipBackupTask
    if ($task.Registered) {
        Write-Host ('Scheduled task: {0} ({1}); last run {2}, result {3}; next run {4}' -f $task.Name, $task.State, $task.LastRunTime, $task.LastResult, $task.NextRunTime)
    } else {
        Write-Host ('Scheduled task: NOT registered (run: backup-or-vip.ps1 -Install)')
    }
    $h = Get-OrVipBackupHealth
    if ($h.LatestId) { Write-Host ('Newest backup: {0}, completed {1:u}' -f $h.LatestId, $h.LatestAt) } else { Write-Host 'Newest backup: none' }
    Write-Host ('Last backup result: ' + $h.LastStatus)
    if ($h.LastStatus -eq 'failed') { Write-Host ('Last error: ' + $h.LastError) }
    if ($h.Unreadable -gt 0) { Write-Host ('Backups that could not be read (kept, not used): ' + $h.Unreadable) }
    Write-Host ('Backup folder: ' + (Join-Path (Get-OrVipRoot) '.orvip\backups\generations'))
    exit 0
}

if ($Install) {
    try {
        $name = Register-OrVipBackupTask -At $At
        Write-Host ('Daily backup scheduled at {0} (task "{1}").' -f $At, $name)
        exit 0
    } catch {
        $f = Resolve-OrVipFailure $_
        Write-Host $f.Text.en
        Write-Host $f.Text.ar
        exit $f.ExitCode
    }
}

$exitCode = 0
try {
    $req = Test-OrVipRequirements
    $cli = ''
    $project = ''
    $migrationUrl = ''
    if ($req.Mode -eq 'docker') {
        $cli = Get-OrVipDockerCli
        if (-not $cli) { Throw-OrVip 'error.dockerMissing' 'Docker' }
        $project = Get-OrVipComposeProject $req.Config
        # The migration version is read with the administrator password only if it is already
        # saved; a backup never creates or changes passwords.
        $secretsFile = Join-Path (Get-OrVipRoot) '.orvip\secrets\database.json'
        if (Test-Path -LiteralPath $secretsFile) {
            try {
                $saved = [System.IO.File]::ReadAllText($secretsFile) | ConvertFrom-Json
                $compose = Get-OrVipComposeDatabase
                if ([string]$saved.adminPassword -match '^[A-Za-z0-9]{32,128}$') {
                    $migrationUrl = New-OrVipDatabaseUrl $compose.User ([string]$saved.adminPassword) @{ Host = $req.Db.Host; Port = $req.Db.Port; Database = $compose.Database }
                }
            } catch { $migrationUrl = '' }
        }
    } else {
        $migrationUrl = $req.Db.Url
    }
    $reason = if ($Scheduled) { 'scheduled' } else { 'manual' }
    $id = Invoke-OrVipBackup -Node $req.Node -Mode $req.Mode -DockerCli $cli -Project $project -Database $req.Db -Reason $reason -MigrationUrl $migrationUrl -EnvValues $req.Env
    $folder = Join-Path (Get-OrVipRoot) ('.orvip\backups\generations\' + $id)
    Show-Result ('Backup complete: ' + $folder) '' 'Information'
} catch {
    $f = Resolve-OrVipFailure $_
    $exitCode = $f.ExitCode
    if (-not $exitCode) { $exitCode = 1 }
    Show-Result $f.Text.en $f.Text.ar 'Error'
}
foreach ($w in Get-OrVipWarnings) { Write-OrVipLog 'WARN' $w }
exit $exitCode
