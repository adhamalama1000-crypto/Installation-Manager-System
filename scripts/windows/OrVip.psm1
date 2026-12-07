#Requires -Version 5.1
<#
  OR VIP Windows launcher - shared logic.

  Written for Windows PowerShell 5.1 (built into Windows 10 and 11), so nothing extra has to be
  installed; it also runs under PowerShell 7. Every script in this folder imports this module.

  Safety rules this module follows (see docs/OR_VIP_WINDOWS_LAUNCHER.md):
  - Never resets, re-creates or seeds the database. Only `prisma migrate deploy` (forward-only),
    after a backup, and only when migrations are pending.
  - Never runs `docker compose down` or removes volumes. The database container is only started
    (`up -d db`) or, on explicit request, stopped (`stop db`).
  - Stops only the server process tree it started itself, identified by process id AND creation
    time, so a re-used process id after a Windows restart is never killed.
  - Never prints or logs passwords: connection strings are masked before they are written.
  - Bundled database: published on 127.0.0.1 only; the application connects as the restricted
    role ims_app; the administrator (bootstrap) role is used only to migrate and maintain, with a
    random password kept in .orvip\secrets (see docs/OR_VIP_WINDOWS_LAUNCHER.md, section 4).
#>

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

# --------------------------------------------------------------------------------------------
# Paths, exit codes and state
# --------------------------------------------------------------------------------------------

$script:Root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$script:StateDir = Join-Path $script:Root '.orvip'
$script:LogDir = Join-Path $script:StateDir 'logs'
$script:BackupDir = Join-Path $script:StateDir 'backups'
$script:ServerStateFile = Join-Path $script:StateDir 'server.json'
$script:ConfigFile = Join-Path $script:StateDir 'config.json'
# Database administrator password of the bundled database (never in .env); readable only by this Windows user.
$script:SecretsDir = Join-Path $script:StateDir 'secrets'
$script:DatabaseSecretsFile = Join-Path $script:SecretsDir 'database.json'
# The restricted role the application connects as (bundled database; see scripts/db-roles.ts).
$script:RuntimeRole = 'ims_app'
$script:LogFile = $null
$script:Messages = $null
$script:Pump = $null          # GUI mode: a scriptblock that keeps the window responsive.
$script:Mutex = $null
$script:Warnings = New-Object System.Collections.ArrayList

$script:ExitCodes = @{
    Ok = 0; Requirements = 10; Environment = 11; Docker = 20; Database = 30; Dependencies = 40
    Migrations = 50; Build = 60; PortBusy = 70; ServerExited = 71; ServerTimeout = 72
    ServerDatabase = 73; Busy = 80; Unexpected = 90
}

function Get-OrVipRoot { $script:Root }
function Get-OrVipLogFile { $script:LogFile }
function Get-OrVipLogDir { $script:LogDir }
function Get-OrVipExitCodes { $script:ExitCodes }
function Get-OrVipWarnings { return [string[]]@($script:Warnings | Where-Object { $_ }) }

# --------------------------------------------------------------------------------------------
# Messages, errors, logging
# --------------------------------------------------------------------------------------------

function Initialize-OrVip {
    param([scriptblock]$Pump, [string]$LogName = 'launcher')
    foreach ($d in @($script:StateDir, $script:LogDir, $script:BackupDir)) {
        if (-not (Test-Path -LiteralPath $d)) { New-Item -ItemType Directory -Path $d -Force | Out-Null }
    }
    $script:Pump = $Pump
    $script:LogFile = Join-Path $script:LogDir ('{0}-{1}.log' -f $LogName, (Get-Date -Format 'yyyyMMdd'))
    $json = [System.IO.File]::ReadAllText((Join-Path $PSScriptRoot 'messages.json'), [System.Text.Encoding]::UTF8)
    $script:Messages = $json | ConvertFrom-Json
    $script:Warnings.Clear()
    # Keep two weeks of logs.
    Get-ChildItem -LiteralPath $script:LogDir -Filter '*.log' -ErrorAction SilentlyContinue |
        Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-14) } |
        Remove-Item -Force -ErrorAction SilentlyContinue
    Write-OrVipLog 'INFO' ('---- {0} (PowerShell {1}) in {2}' -f $LogName, $PSVersionTable.PSVersion, $script:Root)
}

<# Masks the password of any connection string and any KEY=value secret in a text. #>
function Protect-OrVipSecret {
    param([AllowNull()][string]$Text)
    if ([string]::IsNullOrEmpty($Text)) { return $Text }
    $t = [regex]::Replace($Text, '(?i)((?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?)://[^:/@\s"'']+:)[^@\s"'']+@', '${1}****@')
    $t = [regex]::Replace($t, '(?i)\b((?:[A-Z0-9_]*(?:PASSWORD|SECRET|TOKEN)[A-Z0-9_]*)\s*[=:]\s*)("[^"]*"|''[^'']*''|\S+)', '${1}****')
    # Password verifiers (salted hashes) sent to PostgreSQL: not secrets, but never worth logging.
    $t = [regex]::Replace($t, 'SCRAM-SHA-256\$[^\s''"]+', 'SCRAM-SHA-256$$****')
    return $t
}

function Write-OrVipLog {
    param([string]$Level, [AllowNull()][string]$Text)
    if (-not $script:LogFile) { return }
    $line = '{0} [{1}] {2}{3}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Level, (Protect-OrVipSecret $Text), [Environment]::NewLine
    try { [System.IO.File]::AppendAllText($script:LogFile, $line, (New-Object System.Text.UTF8Encoding $false)) } catch { }
}

function Add-OrVipWarning {
    param([string]$Text)
    [void]$script:Warnings.Add($Text)
    Write-OrVipLog 'WARN' $Text
}

<# Returns @{ en = '...'; ar = '...' } for a message key, with {placeholders} filled in. #>
function Get-OrVipText {
    param([string]$Key, [hashtable]$Params = @{})
    $entry = $null
    if ($script:Messages) {
        $prop = $script:Messages.PSObject.Properties[$Key]
        if ($prop) { $entry = $prop.Value }
    }
    if (-not $entry) { return @{ en = $Key; ar = $Key } }
    $en = [string]$entry.en
    $ar = [string]$entry.ar
    foreach ($k in $Params.Keys) {
        $v = Protect-OrVipSecret ([string]$Params[$k])
        $en = $en.Replace('{' + $k + '}', $v)
        $ar = $ar.Replace('{' + $k + '}', $v)
    }
    return @{ en = $en; ar = $ar }
}

<# Throws a launcher failure that the UI turns into a bilingual message and an exit code. #>
function Throw-OrVip {
    param([string]$Key, [string]$Exit = 'Unexpected', [hashtable]$Params = @{}, [string]$Detail = '')
    $text = Get-OrVipText $Key $Params
    $ex = New-Object System.Exception ($text.en)
    $ex.Data['OrVipKey'] = $Key
    $ex.Data['OrVipExit'] = $Exit
    $ex.Data['OrVipParams'] = $Params
    $ex.Data['OrVipDetail'] = (Protect-OrVipSecret $Detail)
    Write-OrVipLog 'ERROR' ('{0}: {1} {2}' -f $Key, $text.en, $Detail)
    throw $ex
}

<# Converts any exception into @{ Key; ExitCode; Text = @{en;ar}; Detail }. #>
function Resolve-OrVipFailure {
    param($ErrorRecord)
    $ex = $ErrorRecord
    if ($ErrorRecord -is [System.Management.Automation.ErrorRecord]) { $ex = $ErrorRecord.Exception }
    while ($ex -and -not $ex.Data.Contains('OrVipKey') -and $ex.InnerException) { $ex = $ex.InnerException }
    if ($ex -and $ex.Data.Contains('OrVipKey')) {
        $exitName = [string]$ex.Data['OrVipExit']
        return @{
            Key = [string]$ex.Data['OrVipKey']; ExitCode = $script:ExitCodes[$exitName]
            Text = (Get-OrVipText ([string]$ex.Data['OrVipKey']) $ex.Data['OrVipParams']); Detail = [string]$ex.Data['OrVipDetail']
        }
    }
    $message = if ($ErrorRecord -is [System.Management.Automation.ErrorRecord]) { "$ErrorRecord" + ' @ ' + $ErrorRecord.InvocationInfo.PositionMessage } else { "$ErrorRecord" }
    Write-OrVipLog 'ERROR' ('unexpected: ' + $message)
    return @{ Key = 'error.unexpected'; ExitCode = $script:ExitCodes.Unexpected; Text = (Get-OrVipText 'error.unexpected' @{ detail = "$ErrorRecord" }); Detail = '' }
}

# --------------------------------------------------------------------------------------------
# Waiting and external commands (never block the window; always bounded by a timeout)
# --------------------------------------------------------------------------------------------

function Invoke-OrVipPump { if ($script:Pump) { & $script:Pump } }

function Wait-OrVip {
    param([int]$Milliseconds)
    $until = (Get-Date).AddMilliseconds($Milliseconds)
    do { Invoke-OrVipPump; Start-Sleep -Milliseconds 100 } while ((Get-Date) -lt $until)
}

function ConvertTo-OrVipArgument {
    param([string]$Value)
    if ($Value -eq '') { return '""' }
    if ($Value -match '[\s"]') { return '"' + $Value.Replace('"', '\"') + '"' }
    return $Value
}

function Stop-OrVipProcessTree {
    param([int]$ProcessId)
    $taskkill = Join-Path $env:SystemRoot 'System32\taskkill.exe'
    # Windows PowerShell 5.1 turns a native program's error output into a terminating error when
    # $ErrorActionPreference is Stop; "process not found" (already ended) is fine here.
    $old = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try { & $taskkill /PID $ProcessId /T /F *> $null } finally { $ErrorActionPreference = $old }
}

<#
  Runs a console program hidden, with its output appended to .orvip\logs\<LogName>.log, and
  waits for it with a timeout while keeping the window responsive. Extra environment variables
  (for example a new admin password) go to that process only and are never written anywhere.
  Returns @{ ExitCode; Output } (Output is this run's text, secrets masked).
#>
function Invoke-OrVipCommand {
    param(
        [Parameter(Mandatory)][string]$FilePath,
        [string[]]$Arguments = @(),
        [string]$LogName = 'commands',
        [int]$TimeoutSec = 300,
        [hashtable]$Environment = @{},
        [string]$WorkingDirectory = $script:Root,
        # Binary-safe: standard output goes to this file and only error output to the log.
        [string]$StdoutFile = ''
    )
    $runLog = Join-Path $script:LogDir ('run-{0}.tmp' -f ([guid]::NewGuid().ToString('N')))
    $argText = ($Arguments | ForEach-Object { ConvertTo-OrVipArgument $_ }) -join ' '
    if ($StdoutFile) { $inner = '"{0}" {1} 1>"{2}" 2>"{3}"' -f $FilePath, $argText, $StdoutFile, $runLog }
    else { $inner = '"{0}" {1} 1>"{2}" 2>&1' -f $FilePath, $argText, $runLog }
    Write-OrVipLog 'INFO' ('run: {0} {1}' -f [System.IO.Path]::GetFileName($FilePath), $argText)

    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = Join-Path $env:SystemRoot 'System32\cmd.exe'
    $psi.Arguments = '/d /s /c "' + $inner + '"'
    $psi.WorkingDirectory = $WorkingDirectory
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    foreach ($k in $Environment.Keys) { $psi.EnvironmentVariables[$k] = [string]$Environment[$k] }
    $p = [System.Diagnostics.Process]::Start($psi)

    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    $timedOut = $false
    while (-not $p.HasExited) {
        if ((Get-Date) -gt $deadline) { $timedOut = $true; Stop-OrVipProcessTree $p.Id; break }
        Invoke-OrVipPump
        Start-Sleep -Milliseconds 150
    }
    $p.WaitForExit(5000) | Out-Null
    $output = ''
    if (Test-Path -LiteralPath $runLog) {
        $output = Protect-OrVipSecret ([System.IO.File]::ReadAllText($runLog))
        Remove-Item -LiteralPath $runLog -Force -ErrorAction SilentlyContinue
    }
    $logPath = Join-Path $script:LogDir ($LogName + '.log')
    $header = '==== {0} {1} {2}{3}' -f (Get-Date -Format 's'), [System.IO.Path]::GetFileName($FilePath), (Protect-OrVipSecret $argText), [Environment]::NewLine
    [System.IO.File]::AppendAllText($logPath, $header + $output + [Environment]::NewLine, (New-Object System.Text.UTF8Encoding $false))
    $code = if ($timedOut) { -1 } else { $p.ExitCode }
    Write-OrVipLog 'INFO' ('exit {0}{1}' -f $code, $(if ($timedOut) { ' (timed out after ' + $TimeoutSec + ' s)' } else { '' }))
    return @{ ExitCode = $code; Output = $output; TimedOut = $timedOut }
}

function Get-OrVipLastLines {
    param([string]$Text, [int]$Count = 12)
    if (-not $Text) { return '' }
    $lines = $Text -split "`r?`n" | Where-Object { $_.Trim() -ne '' }
    return (($lines | Select-Object -Last $Count) -join [Environment]::NewLine)
}

# --------------------------------------------------------------------------------------------
# Configuration (.orvip\config.json) and the .env file
# --------------------------------------------------------------------------------------------

function Get-OrVipConfig {
    $config = @{
        databaseMode = 'auto'        # auto | docker | external
        appPort = 3000
        listenOnNetwork = $false     # true: other computers on the network can open OR VIP
        composeProject = $null       # remembered so moving the folder keeps the same data volume
        dockerTimeoutSec = 240
        databaseTimeoutSec = 90
        serverTimeoutSec = 120
        dependencyTimeoutSec = 1200
        buildTimeoutSec = 1500
    }
    if (Test-Path -LiteralPath $script:ConfigFile) {
        try {
            $saved = [System.IO.File]::ReadAllText($script:ConfigFile) | ConvertFrom-Json
            foreach ($p in $saved.PSObject.Properties) { $config[$p.Name] = $p.Value }
        } catch { Add-OrVipWarning ('Ignoring an unreadable .orvip\config.json: ' + $_.Exception.Message) }
    }
    if ($env:ORVIP_DATABASE_MODE) { $config.databaseMode = $env:ORVIP_DATABASE_MODE }
    if ($env:ORVIP_APP_PORT) { $config.appPort = [int]$env:ORVIP_APP_PORT }
    $config.appPort = [int]$config.appPort
    return $config
}

function Save-OrVipConfig {
    param([hashtable]$Config)
    $json = $Config | ConvertTo-Json -Depth 4
    [System.IO.File]::WriteAllText($script:ConfigFile, $json, (New-Object System.Text.UTF8Encoding $false))
}

<# Reads KEY=value / KEY="value" lines; comments and blank lines are ignored. #>
function Read-OrVipEnvFile {
    param([string]$Path = (Join-Path $script:Root '.env'))
    $values = @{}
    foreach ($raw in [System.IO.File]::ReadAllLines($Path)) {
        $line = $raw.Trim()
        if ($line -eq '' -or $line.StartsWith('#')) { continue }
        if ($line.StartsWith('export ')) { $line = $line.Substring(7).Trim() }
        $eq = $line.IndexOf('=')
        if ($eq -lt 1) { continue }
        $key = $line.Substring(0, $eq).Trim()
        $value = $line.Substring($eq + 1).Trim()
        if ($value.Length -ge 2 -and (($value.StartsWith('"') -and $value.EndsWith('"')) -or ($value.StartsWith("'") -and $value.EndsWith("'")))) {
            $value = $value.Substring(1, $value.Length - 2)
        } else {
            $hash = $value.IndexOf(' #')
            if ($hash -ge 0) { $value = $value.Substring(0, $hash).Trim() }
        }
        $values[$key] = $value
    }
    return $values
}

<#
  Parses a PostgreSQL connection string. Returns @{ Valid; Problem; Url; User; Password; Host; Port;
  Database; Masked; IsLocal }. The password is only kept in memory and never shown (Masked).
#>
function ConvertFrom-OrVipDatabaseUrl {
    param([AllowNull()][string]$Url)
    $r = @{ Valid = $false; Problem = ''; Url = $Url; User = ''; Password = ''; Host = ''; Port = 5432; Database = ''; Masked = ''; IsLocal = $false }
    if ([string]::IsNullOrWhiteSpace($Url)) { $r.Problem = 'DATABASE_URL is empty'; return $r }
    if ($Url -notmatch '^(?i)postgres(ql)?://') { $r.Problem = 'DATABASE_URL must start with postgresql://'; return $r }
    $m = [regex]::Match($Url, '^(?i)postgres(?:ql)?://(?:(?<user>[^:@/]*)(?::(?<pass>[^@]*))?@)?(?<host>\[[^\]]+\]|[^:/?]+)(?::(?<port>[^/?]*))?(?:/(?<db>[^?]*))?(?:\?.*)?$')
    if (-not $m.Success) { $r.Problem = 'DATABASE_URL is not a valid connection string'; return $r }
    $r.User = [uri]::UnescapeDataString($m.Groups['user'].Value)
    $r.Password = [uri]::UnescapeDataString($m.Groups['pass'].Value)
    $r.Host = $m.Groups['host'].Value
    $portText = $m.Groups['port'].Value
    if ($portText -ne '') {
        $port = 0
        if (-not [int]::TryParse($portText, [ref]$port) -or $port -lt 1 -or $port -gt 65535) { $r.Problem = 'the port in DATABASE_URL is not a number between 1 and 65535'; return $r }
        $r.Port = $port
    }
    $r.Database = [uri]::UnescapeDataString($m.Groups['db'].Value)
    if ($r.User -eq '') { $r.Problem = 'DATABASE_URL has no user name'; return $r }
    if ($r.Database -eq '') { $r.Problem = 'DATABASE_URL has no database name'; return $r }
    $r.IsLocal = @('localhost', '127.0.0.1', '[::1]', '::1') -contains $r.Host.ToLowerInvariant()
    $r.Masked = 'postgresql://{0}:****@{1}:{2}/{3}' -f $r.User, $r.Host, $r.Port, $r.Database
    $r.Valid = $true
    return $r
}

<# Validates .env; returns @{ Env; Db }. Throws error.envMissing / error.envInvalid. #>
function Test-OrVipEnvironment {
    $path = Join-Path $script:Root '.env'
    # Read-only: a missing .env is reported, never recreated or restored from a backup (B1).
    if (-not (Test-Path -LiteralPath $path)) {
        $backups = @(Get-OrVipEnvBackups -EnvPath $path)
        if ($backups.Count -gt 0) {
            Throw-OrVip 'error.envMissingBackups' 'Environment' @{ folder = (Split-Path -Parent $path); backups = (($backups | Select-Object -First 5) -join ', ') }
        }
        Throw-OrVip 'error.envMissing' 'Environment'
    }
    $envValues = Read-OrVipEnvFile $path
    if (-not $envValues.ContainsKey('DATABASE_URL')) { Throw-OrVip 'error.envInvalid' 'Environment' @{ detail = 'DATABASE_URL is missing' } }
    $db = ConvertFrom-OrVipDatabaseUrl $envValues['DATABASE_URL']
    if (-not $db.Valid) { Throw-OrVip 'error.envInvalid' 'Environment' @{ detail = $db.Problem } }
    if ($envValues.ContainsKey('APP_URL') -and $envValues['APP_URL'] -notmatch '^https?://') {
        Throw-OrVip 'error.envInvalid' 'Environment' @{ detail = 'APP_URL must start with http:// or https://' }
    }
    Write-OrVipLog 'INFO' ('database: ' + $db.Masked)
    return @{ Env = $envValues; Db = $db }
}

<#
  The bootstrap user, database, host address and port of the bundled PostgreSQL container
  (docker-compose.yml). The file holds no password: the bootstrap password is generated per
  computer (Get-OrVipDatabaseSecrets) and given to Docker Compose as IMS_DB_ADMIN_PASSWORD.
#>
function Get-OrVipComposeDatabase {
    $file = Join-Path $script:Root 'docker-compose.yml'
    $r = @{ Exists = $false; User = 'ims'; Database = 'installation_manager'; Port = 5433; BindAddress = '' }
    if (-not (Test-Path -LiteralPath $file)) { return $r }
    $r.Exists = $true
    $text = [System.IO.File]::ReadAllText($file)
    $u = [regex]::Match($text, '(?m)^\s*POSTGRES_USER:\s*"?([^"\r\n]+?)"?\s*$'); if ($u.Success) { $r.User = $u.Groups[1].Value }
    $d = [regex]::Match($text, '(?m)^\s*POSTGRES_DB:\s*"?([^"\r\n]+?)"?\s*$'); if ($d.Success) { $r.Database = $d.Groups[1].Value }
    $port = [regex]::Match($text, 'IMS_DB_PORT:-(\d+)'); if ($port.Success) { $r.Port = [int]$port.Groups[1].Value }
    $bind = [regex]::Match($text, '(?m)^\s*-\s*"?([0-9.]+):\$\{IMS_DB_PORT'); if ($bind.Success) { $r.BindAddress = $bind.Groups[1].Value }
    if ($env:IMS_DB_PORT) { $r.Port = [int]$env:IMS_DB_PORT }
    return $r
}

# --------------------------------------------------------------------------------------------
# Secrets of the bundled database
# --------------------------------------------------------------------------------------------

<#
  A random secret of letters and digits from the operating system's cryptographic generator
  (RandomNumberGenerator), without modulo bias. Throws when the generator fails; there is no
  fallback value.
#>
function New-OrVipSecret {
    param([int]$Length = 40)
    if ($Length -lt 32 -or $Length -gt 128) { throw 'A generated secret must be 32 to 128 characters long.' }
    $alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try {
        $out = New-Object System.Text.StringBuilder
        $buffer = New-Object byte[] 64
        while ($out.Length -lt $Length) {
            $rng.GetBytes($buffer)
            foreach ($b in $buffer) {
                # 62 x 4 = 248: bytes 248-255 are skipped so that every character is equally likely.
                if ($b -lt 248 -and $out.Length -lt $Length) { [void]$out.Append($alphabet[$b % 62]) }
            }
        }
        return $out.ToString()
    } finally { $rng.Dispose() }
}

<# Restricts a file or folder to the current Windows user (inherited permissions removed). #>
function Set-OrVipPrivateAccess {
    param([Parameter(Mandatory)][string]$Path)
    $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $item = Get-Item -LiteralPath $Path -Force
    $acl = Get-Acl -LiteralPath $Path
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($rule in @($acl.Access)) { [void]$acl.RemoveAccessRule($rule) }
    if ($item.PSIsContainer) {
        $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow')
    } else {
        $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'Allow')
    }
    $acl.AddAccessRule($rule)
    Set-Acl -LiteralPath $Path -AclObject $acl
}

<#
  Replaces Destination with Source in one rename, never leaving Destination missing (review
  finding R-2). Preferred: MoveFileEx(MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH), a single
  rename on the same volume - what .NET's File.Move(..., overwrite) does on newer PowerShell. The
  file keeps its own (already private) permissions. If that API cannot be loaded, File.Replace
  (ReplaceFile) is used: it keeps the REPLACED file's permissions, so those are made private first.
  Windows does not formally promise either to be atomic against a power loss (see the launcher
  documentation, "Database access"). Returns the mechanism used.
#>
$script:NativeMove = $null
function Move-OrVipFileReplacing {
    param([Parameter(Mandatory)][string]$Source, [Parameter(Mandatory)][string]$Destination)
    if ([System.IO.File].GetMethod('Move', [type[]]@([string], [string], [bool]))) {
        [System.IO.File]::Move($Source, $Destination, $true)
        return 'File.Move(overwrite)'
    }
    if ($null -eq $script:NativeMove) {
        try {
            if (-not ('OrVip.NativeFile' -as [type])) {
                Add-Type -Namespace OrVip -Name NativeFile -MemberDefinition '[DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] public static extern bool MoveFileEx(string existingFileName, string newFileName, int flags);'
            }
            $script:NativeMove = $true
        } catch { $script:NativeMove = $false }
    }
    if ($script:NativeMove) {
        if (-not [OrVip.NativeFile]::MoveFileEx($Source, $Destination, 0x9)) {
            throw (New-Object System.ComponentModel.Win32Exception ([System.Runtime.InteropServices.Marshal]::GetLastWin32Error()))
        }
        return 'MoveFileEx'
    }
    if (Test-Path -LiteralPath $Destination) {
        Set-OrVipPrivateAccess $Destination
        [System.IO.File]::Replace($Source, $Destination, $null)
        return 'File.Replace'
    }
    [System.IO.File]::Move($Source, $Destination)
    return 'File.Move'
}

<#
  Leftover temporary files of an interrupted private write (they may hold secrets). Only files
  named "<name>.orvip-<32 hex>.tmp" and older than -OlderThanMinutes (10) are removed; nothing is
  restored. Two callers: Write-OrVipPrivateFile (that file's own leftovers, on every private write,
  including setup's, which runs outside the launcher lock) and Clear-OrVipInterruptedWrites
  (everything next to .env and in .orvip\secrets, at each start, under the lock).
#>
function Remove-OrVipStaleTempFiles {
    param([Parameter(Mandatory)][string]$Directory, [string]$Name = '*', [int]$OlderThanMinutes = 10)
    if (-not (Test-Path -LiteralPath $Directory)) { return 0 }
    $stale = @(Get-ChildItem -LiteralPath $Directory -Filter ($Name + '.orvip-*.tmp') -Force -File -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -match '\.orvip-[0-9a-f]{32}\.tmp$' -and $_.LastWriteTime -lt (Get-Date).AddMinutes(-$OlderThanMinutes) })
    foreach ($f in $stale) { Remove-Item -LiteralPath $f.FullName -Force -ErrorAction SilentlyContinue }
    return $stale.Count
}

<#
  Writes a file that holds secrets without ever writing over it (review finding R-2):
    1. a temporary file "<name>.orvip-<random>.tmp" is created EMPTY next to it, made private
       (current Windows user only), then filled, flushed to disk and closed;
    2. it is read back and compared, and -Validate (if given) must accept it;
    3. it replaces the file in one rename (Move-OrVipFileReplacing).
  On any failure the existing file is untouched and the temporary file is removed. The temporary
  name holds no secret, and errors never include the content.
#>
function Write-OrVipPrivateFile {
    param(
        [Parameter(Mandatory, Position = 0)][string]$Path,
        [Parameter(Position = 1)][AllowEmptyString()][string]$Text = '',
        [byte[]]$Bytes,
        [scriptblock]$Validate,
        [object]$ValidateArgument
    )
    $dir = Split-Path -Parent $Path
    if (-not $dir) { $dir = '.' }
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $leaf = Split-Path -Leaf $Path
    [void](Remove-OrVipStaleTempFiles -Directory $dir -Name $leaf)
    if (-not $PSBoundParameters.ContainsKey('Bytes')) { $Bytes = (New-Object System.Text.UTF8Encoding $false).GetBytes($Text) }
    $tmp = Join-Path $dir ('{0}.orvip-{1}.tmp' -f $leaf, [guid]::NewGuid().ToString('N'))
    try {
        $fs = New-Object System.IO.FileStream($tmp, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
        $fs.Dispose()
        Set-OrVipPrivateAccess $tmp
        $fs = New-Object System.IO.FileStream($tmp, [System.IO.FileMode]::Truncate, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
        try {
            $fs.Write($Bytes, 0, $Bytes.Length)
            $fs.Flush($true)
        } finally { $fs.Dispose() }
        $back = [System.IO.File]::ReadAllBytes($tmp)
        if ($back.Length -ne $Bytes.Length -or [Convert]::ToBase64String($back) -ne [Convert]::ToBase64String($Bytes)) {
            throw (New-Object System.IO.IOException ('The new ' + $leaf + ' could not be verified after writing; the existing file was kept.'))
        }
        if ($Validate -and -not (& $Validate $tmp $ValidateArgument)) {
            throw (New-Object System.IO.InvalidDataException ('The new ' + $leaf + ' did not pass validation; the existing file was kept.'))
        }
        $how = Move-OrVipFileReplacing -Source $tmp -Destination $Path
        try { Set-OrVipPrivateAccess $Path } catch { Add-OrVipWarning ('Could not re-apply private permissions to ' + $leaf + ': ' + $_.Exception.Message) }
        Write-OrVipLog 'INFO' ('{0} written ({1})' -f $leaf, $how)
    } finally {
        if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
    }
}

<# A private, byte-for-byte copy of a file (backups of .env), written the same safe way. #>
function Copy-OrVipPrivateFile {
    param([Parameter(Mandatory)][string]$Source, [Parameter(Mandatory)][string]$Destination)
    Write-OrVipPrivateFile -Path $Destination -Bytes ([System.IO.File]::ReadAllBytes($Source))
}

<#
  Start-up clean-up after an interrupted private write (R-2): removes leftover temporary files
  next to .env and in .orvip\secrets. It never restores .env: every .env.backup-* is a copy of the
  settings BEFORE a change (one may even hold the database administrator's credentials), so
  bringing one back is left to the operator (review blocker B1). Called only by Start-OrVipSystem,
  while it holds the launcher lock; diagnostic scripts never call it. (Write-OrVipPrivateFile also
  removes its own file's leftovers; see Remove-OrVipStaleTempFiles.) Returns the number removed.
#>
function Clear-OrVipInterruptedWrites {
    param([string]$EnvPath = (Join-Path $script:Root '.env'))
    $removed = (Remove-OrVipStaleTempFiles -Directory (Split-Path -Parent $EnvPath)) + (Remove-OrVipStaleTempFiles -Directory $script:SecretsDir)
    if ($removed -gt 0) { Write-OrVipLog 'INFO' ('removed {0} leftover temporary file(s) of an interrupted write' -f $removed) }
    return $removed
}

<# The .env backups next to .env, newest first (names only). Reads nothing else and changes nothing. #>
function Get-OrVipEnvBackups {
    param([string]$EnvPath = (Join-Path $script:Root '.env'))
    $dir = Split-Path -Parent $EnvPath
    $leaf = Split-Path -Leaf $EnvPath
    if (-not (Test-Path -LiteralPath $dir)) { return @() }
    return @(Get-ChildItem -LiteralPath $dir -Filter ($leaf + '.backup-*') -Force -File -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -match '\.backup-\d{8}-\d{6}$' } | Sort-Object Name -Descending | ForEach-Object { $_.Name })
}

function Get-OrVipRuntimeRole { $script:RuntimeRole }

<#
  The bundled database's administrator (bootstrap) password, from .orvip\secrets\database.json.
  Generated once, on first need, and kept: later starts reuse it. An unreadable file is set aside
  (kept private) and a new password is generated; the launcher then sets it inside the container
  (Repair-OrVipBundledAdminPassword). Returns @{ AdminPassword; Created }.
#>
function Get-OrVipDatabaseSecrets {
    param([scriptblock]$NewSecret = { New-OrVipSecret })
    if (-not (Test-Path -LiteralPath $script:SecretsDir)) { New-Item -ItemType Directory -Path $script:SecretsDir -Force | Out-Null }
    Set-OrVipPrivateAccess $script:SecretsDir
    if (Test-Path -LiteralPath $script:DatabaseSecretsFile) {
        $saved = $null
        try { $saved = [System.IO.File]::ReadAllText($script:DatabaseSecretsFile) | ConvertFrom-Json } catch { $saved = $null }
        if ($saved -and ([string]$saved.adminPassword) -match '^[A-Za-z0-9]{32,128}$') {
            return @{ AdminPassword = [string]$saved.adminPassword; Created = $false }
        }
        $aside = '{0}.unreadable-{1}' -f $script:DatabaseSecretsFile, (Get-Date -Format 'yyyyMMdd-HHmmss')
        Move-Item -LiteralPath $script:DatabaseSecretsFile -Destination $aside -Force
        Add-OrVipWarning 'The saved database administrator password was unreadable; a new one was generated and will be set in the database.'
    }
    $password = $null
    try { $password = [string](& $NewSecret) } catch { $password = $null }
    if ($password -notmatch '^[A-Za-z0-9]{32,128}$') { Throw-OrVip 'error.databaseSecret' 'Environment' }
    $json = [ordered]@{ format = 1; adminPassword = $password; created = (Get-Date -Format 's') } | ConvertTo-Json
    Write-OrVipPrivateFile $script:DatabaseSecretsFile $json
    Write-OrVipLog 'INFO' 'database administrator password generated and saved in .orvip\secrets'
    return @{ AdminPassword = $password; Created = $true }
}

<#
  A connection string to the bundled database for another role (both parts URL-encoded).
  $RoleName is the PostgreSQL login role, $Secret its password.
#>
function New-OrVipDatabaseUrl {
    param([string]$RoleName, [string]$Secret, [hashtable]$Db)
    return 'postgresql://{0}:{1}@{2}:{3}/{4}?schema=public' -f [uri]::EscapeDataString($RoleName), [uri]::EscapeDataString($Secret), $Db.Host, $Db.Port, [uri]::EscapeDataString($Db.Database)
}

<#
  Replaces DATABASE_URL in .env (after a private backup of the previous file) and removes a
  TEST_DATABASE_URL that used the bootstrap role. Every other line is kept as it is.
#>
function Set-OrVipEnvDatabaseUrl {
    param([Parameter(Mandatory)][string]$Url, [string]$BootstrapUser = 'ims', [string]$Path = (Join-Path $script:Root '.env'))
    if (-not (Test-Path -LiteralPath $Path)) { Throw-OrVip 'error.envMissing' 'Environment' }
    $original = [System.IO.File]::ReadAllText($Path)
    $backup = '{0}.backup-{1}' -f $Path, (Get-Date -Format 'yyyyMMdd-HHmmss')
    # The previous file, byte for byte and private, before anything changes (kept afterwards).
    Copy-OrVipPrivateFile -Source $Path -Destination $backup
    $lines = New-Object System.Collections.ArrayList
    $replaced = $false
    foreach ($line in ($original -split "`r?`n")) {
        if ($line -match '^\s*(?:export\s+)?DATABASE_URL\s*=') { [void]$lines.Add('DATABASE_URL="' + $Url + '"'); $replaced = $true; continue }
        if ($line -match '^\s*(?:export\s+)?TEST_DATABASE_URL\s*=' -and $line -match ('(?i)postgres(?:ql)?://' + [regex]::Escape($BootstrapUser) + '[:@]')) {
            [void]$lines.Add('# TEST_DATABASE_URL is not set on this computer (it used the database administrator role).')
            continue
        }
        [void]$lines.Add($line)
    }
    if (-not $replaced) { [void]$lines.Insert(0, 'DATABASE_URL="' + $Url + '"') }
    while ($lines.Count -gt 0 -and $lines[$lines.Count - 1] -eq '') { $lines.RemoveAt($lines.Count - 1) }
    Write-OrVipPrivateFile $Path (($lines -join "`r`n") + "`r`n") -Validate { param($p, $expected) (Read-OrVipEnvFile $p)['DATABASE_URL'] -eq $expected } -ValidateArgument $Url
    Write-OrVipLog 'INFO' ('.env updated (previous file kept as ' + [System.IO.Path]::GetFileName($backup) + ')')
    return $backup
}

<# docker: the bundled PostgreSQL container; external: a PostgreSQL server you run yourself. #>
function Resolve-OrVipDatabaseMode {
    param([hashtable]$Config, [hashtable]$Db)
    $mode = [string]$Config.databaseMode
    if ($mode -eq 'docker' -or $mode -eq 'external') { return $mode }
    $compose = Get-OrVipComposeDatabase
    if ($compose.Exists -and $Db.IsLocal) { return 'docker' }
    return 'external'
}

# --------------------------------------------------------------------------------------------
# Step A - requirements
# --------------------------------------------------------------------------------------------

function Get-OrVipWindowsInfo {
    $v = [Environment]::OSVersion.Version
    $caption = 'Windows'
    try { $caption = (Get-CimInstance Win32_OperatingSystem -ErrorAction Stop).Caption } catch { }
    return @{ Caption = $caption; Build = $v.Build; Version = $v; Text = ('{0} (build {1})' -f $caption, $v.Build) }
}

function Find-OrVipTool {
    param([string]$Name)
    $cmd = Get-Command $Name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cmd) { return $cmd.Path }
    return $null
}

function Get-OrVipNode {
    $node = Find-OrVipTool 'node.exe'
    if (-not $node) {
        foreach ($c in @((Join-Path $env:ProgramFiles 'nodejs\node.exe'), (Join-Path ${env:ProgramFiles(x86)} 'nodejs\node.exe'))) {
            if ($c -and (Test-Path -LiteralPath $c)) { $node = $c; break }
        }
    }
    if (-not $node) { return $null }
    $old = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try { $versionText = [string](& $node -v 2>$null | Select-Object -First 1) } finally { $ErrorActionPreference = $old }
    $version = $null
    if ($versionText -match 'v?(\d+\.\d+\.\d+)') { $version = [version]$Matches[1] }
    $npm = Join-Path (Split-Path $node -Parent) 'npm.cmd'
    if (-not (Test-Path -LiteralPath $npm)) { $npm = Find-OrVipTool 'npm.cmd' }
    return @{ Node = $node; Version = $version; VersionText = $versionText; Npm = $npm }
}

<#
  Checks everything that does not change state. Returns @{ Windows; Node; Env; Db; Config; Mode }.
  With -NoThrow it returns @{ Problems = @(...) } style results for the setup and check scripts.
#>
function Test-OrVipRequirements {
    $win = Get-OrVipWindowsInfo
    Write-OrVipLog 'INFO' ('windows: ' + $win.Text)
    if ($win.Build -lt 19041) { Throw-OrVip 'error.windowsVersion' 'Requirements' @{ version = $win.Text } }

    $node = Get-OrVipNode
    if (-not $node) { Throw-OrVip 'error.nodeMissing' 'Requirements' }
    Write-OrVipLog 'INFO' ('node: {0} ({1})' -f $node.VersionText, $node.Node)
    if (-not $node.Version -or $node.Version -lt [version]'20.9.0') { Throw-OrVip 'error.nodeOld' 'Requirements' @{ version = $node.VersionText } }
    if (-not $node.Npm) { Throw-OrVip 'error.npmMissing' 'Requirements' }

    foreach ($f in @('package.json', 'package-lock.json', 'prisma\schema.prisma', 'next.config.ts')) {
        if (-not (Test-Path -LiteralPath (Join-Path $script:Root $f))) { Throw-OrVip 'error.projectMissing' 'Requirements' @{ path = $script:Root } }
    }

    $environment = Test-OrVipEnvironment
    $config = Get-OrVipConfig
    $mode = Resolve-OrVipDatabaseMode $config $environment.Db
    Write-OrVipLog 'INFO' ('database mode: ' + $mode + ', app port: ' + $config.appPort)
    return @{ Windows = $win; Node = $node; Env = $environment.Env; Db = $environment.Db; Config = $config; Mode = $mode }
}

# --------------------------------------------------------------------------------------------
# Step B - Docker Desktop and the PostgreSQL container
# --------------------------------------------------------------------------------------------

function Get-OrVipDockerDesktopPath {
    $candidates = @()
    foreach ($base in @($env:ProgramFiles, $env:ProgramW6432, $env:LOCALAPPDATA)) {
        if ($base) { $candidates += (Join-Path $base 'Docker\Docker\Docker Desktop.exe') }
    }
    foreach ($c in $candidates) { if (Test-Path -LiteralPath $c) { return $c } }
    return $null
}

function Get-OrVipDockerCli {
    $cli = Find-OrVipTool 'docker.exe'
    if ($cli) { return $cli }
    foreach ($base in @($env:ProgramFiles, $env:ProgramW6432)) {
        if ($base) {
            $c = Join-Path $base 'Docker\Docker\resources\bin\docker.exe'
            if (Test-Path -LiteralPath $c) { return $c }
        }
    }
    return $null
}

<# 'linux' / 'windows' when the Docker engine answers, otherwise $null. #>
function Get-OrVipDockerEngine {
    param([string]$Cli)
    $r = Invoke-OrVipCommand -FilePath $Cli -Arguments @('info', '--format', '{{.OSType}}') -LogName 'docker' -TimeoutSec 25
    if ($r.ExitCode -eq 0) {
        $m = [regex]::Match($r.Output, '(?im)^\s*(linux|windows)\s*$')
        if ($m.Success) { return $m.Groups[1].Value.ToLowerInvariant() }
    }
    return $null
}

function Start-OrVipDocker {
    param([hashtable]$Config, [scriptblock]$Status = {})
    $cli = Get-OrVipDockerCli
    $desktop = Get-OrVipDockerDesktopPath
    if (-not $cli -and -not $desktop) { Throw-OrVip 'error.dockerMissing' 'Docker' }
    if (-not $cli) { $cli = Join-Path (Split-Path $desktop -Parent) 'resources\bin\docker.exe' }

    $engine = Get-OrVipDockerEngine $cli
    if (-not $engine) {
        if (-not $desktop) { Throw-OrVip 'error.dockerMissing' 'Docker' }
        if (-not (Get-Process -Name 'Docker Desktop' -ErrorAction SilentlyContinue)) {
            Write-OrVipLog 'INFO' 'starting Docker Desktop'
            Start-Process -FilePath $desktop | Out-Null
        }
        & $Status 'status.waitingDocker'
        $deadline = (Get-Date).AddSeconds([int]$Config.dockerTimeoutSec)
        while (-not $engine) {
            if ((Get-Date) -gt $deadline) { Throw-OrVip 'error.dockerTimeout' 'Docker' @{ seconds = $Config.dockerTimeoutSec } }
            Wait-OrVip 3000
            $engine = Get-OrVipDockerEngine $cli
        }
    }
    if ($engine -ne 'linux') { Throw-OrVip 'error.dockerWindowsContainers' 'Docker' }
    $compose = Invoke-OrVipCommand -FilePath $cli -Arguments @('compose', 'version') -LogName 'docker' -TimeoutSec 30
    if ($compose.ExitCode -ne 0) { Throw-OrVip 'error.composeMissing' 'Docker' }
    Write-OrVipLog 'INFO' ('docker engine ready (' + $engine + ')')
    return $cli
}

<# Docker Compose's own project name for this folder (it names the data volume <project>_pgdata). #>
function Get-OrVipComposeProject {
    param([hashtable]$Config)
    if ($Config.composeProject) { return [string]$Config.composeProject }
    $name = (Split-Path $script:Root -Leaf).ToLowerInvariant() -replace '[^a-z0-9_-]', ''
    if ($name -eq '' -or $name -notmatch '^[a-z0-9]') { $name = 'orvip' + $name }
    $Config.composeProject = $name
    Save-OrVipConfig $Config
    Write-OrVipLog 'INFO' ('compose project remembered: ' + $name)
    return $name
}

function Test-OrVipTcpPort {
    param([string]$HostName, [int]$Port, [int]$TimeoutMs = 1500)
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $h = $HostName.Trim('[', ']')
        $async = $client.BeginConnect($h, $Port, $null, $null)
        if (-not $async.AsyncWaitHandle.WaitOne($TimeoutMs)) { return $false }
        $client.EndConnect($async)
        return $true
    } catch { return $false } finally { $client.Close() }
}

<#
  Starts the bundled PostgreSQL container and waits until it answers. The data volume is never
  removed; Docker Compose re-creates the container itself only when docker-compose.yml changed
  (for example once after the update that moved it to 127.0.0.1), keeping the volume.
  IMS_DB_ADMIN_PASSWORD (this computer's generated bootstrap password) only matters when the
  volume is created for the first time; an existing volume keeps its passwords.
#>
function Start-OrVipDatabaseContainer {
    param([string]$Cli, [hashtable]$Config, [hashtable]$Db, [scriptblock]$Status = {})
    $project = Get-OrVipComposeProject $Config
    $base = @('compose', '-p', $project)
    $secrets = Get-OrVipDatabaseSecrets
    $up = Invoke-OrVipCommand -FilePath $Cli -Arguments ($base + @('up', '-d', 'db')) -LogName 'docker' -TimeoutSec 600 -Environment @{ IMS_DB_ADMIN_PASSWORD = $secrets.AdminPassword }
    if ($up.ExitCode -ne 0) {
        $compose = Get-OrVipComposeDatabase
        if ($up.Output -match '(?i)port is already allocated|address already in use|bind:|Only one usage of each socket') {
            Throw-OrVip 'error.databasePortBusy' 'Database' @{ port = $compose.Port } (Get-OrVipLastLines $up.Output 4)
        }
        Throw-OrVip 'error.databaseStart' 'Database' @{ detail = (Get-OrVipLastLines $up.Output 3) } $up.Output
    }

    $portResult = Invoke-OrVipCommand -FilePath $Cli -Arguments ($base + @('port', 'db', '5432')) -LogName 'docker' -TimeoutSec 30
    $published = [regex]::Match($portResult.Output, ':(\d+)\s*$', 'Multiline')
    if ($published.Success) {
        $dockerPort = [int]$published.Groups[1].Value
        Write-OrVipLog 'INFO' ('database container published on port ' + $dockerPort)
        if ($Db.IsLocal -and $Db.Port -ne $dockerPort) {
            Throw-OrVip 'error.databasePortMismatch' 'Database' @{ urlPort = $Db.Port; dockerPort = $dockerPort }
        }
    }

    & $Status 'status.waitingDatabase'
    $deadline = (Get-Date).AddSeconds([int]$Config.databaseTimeoutSec)
    while ($true) {
        $ready = Invoke-OrVipCommand -FilePath $Cli -Arguments ($base + @('exec', '-T', 'db', 'pg_isready', '-U', $Db.User, '-d', $Db.Database)) -LogName 'docker' -TimeoutSec 20
        if ($ready.ExitCode -eq 0 -and (Test-OrVipTcpPort $Db.Host $Db.Port)) { break }
        if ((Get-Date) -gt $deadline) {
            Throw-OrVip 'error.databaseTimeout' 'Database' @{ seconds = $Config.databaseTimeoutSec; target = ('{0}:{1}' -f $Db.Host, $Db.Port) }
        }
        Wait-OrVip 2000
    }
    Write-OrVipLog 'INFO' 'database container is accepting connections'
    return $project
}

<# An external PostgreSQL server: only wait until its port answers. #>
function Wait-OrVipExternalDatabase {
    param([hashtable]$Config, [hashtable]$Db, [scriptblock]$Status = {})
    & $Status 'status.waitingDatabase'
    $deadline = (Get-Date).AddSeconds([int]$Config.databaseTimeoutSec)
    while (-not (Test-OrVipTcpPort $Db.Host $Db.Port)) {
        if ((Get-Date) -gt $deadline) {
            Throw-OrVip 'error.databaseTimeout' 'Database' @{ seconds = $Config.databaseTimeoutSec; target = ('{0}:{1}' -f $Db.Host, $Db.Port) }
        }
        Wait-OrVip 2000
    }
    Write-OrVipLog 'INFO' ('external database answers at {0}:{1}' -f $Db.Host, $Db.Port)
}

# --------------------------------------------------------------------------------------------
# Step C - dependencies (npm ci only when node_modules is missing or out of date)
# --------------------------------------------------------------------------------------------

function Get-OrVipDependencyStamp {
    param([hashtable]$Node)
    $lock = (Get-FileHash -LiteralPath (Join-Path $script:Root 'package-lock.json') -Algorithm SHA256).Hash
    return ('{0}|node{1}' -f $lock, $Node.Version.Major)
}

function Test-OrVipKeyModules {
    foreach ($f in @('node_modules\next\dist\bin\next', 'node_modules\prisma\build\index.js', 'node_modules\.prisma\client\index.js', 'node_modules\@prisma\client\package.json')) {
        if (-not (Test-Path -LiteralPath (Join-Path $script:Root $f))) { return $false }
    }
    return $true
}

<# Returns 'current' or 'installed'. Throws error.dependencies / error.dependenciesInUse. #>
function Update-OrVipDependencies {
    param([hashtable]$Node, [hashtable]$Config, [scriptblock]$Status = {})
    $stampFile = Join-Path $script:StateDir 'dependencies.stamp'
    $want = Get-OrVipDependencyStamp $Node
    $have = if (Test-Path -LiteralPath $stampFile) { [System.IO.File]::ReadAllText($stampFile).Trim() } else { '' }
    $modules = Join-Path $script:Root 'node_modules'

    if ((Test-Path -LiteralPath $modules) -and (Test-OrVipKeyModules)) {
        if ($have -eq $want) { Write-OrVipLog 'INFO' 'dependencies are current (skipped npm ci)'; return 'current' }
        if ($have -eq '') {
            # First run of the launcher on an existing install: accept it if npm agrees it matches.
            $ls = Invoke-OrVipCommand -FilePath $Node.Npm -Arguments @('ls', '--depth=0') -LogName 'npm' -TimeoutSec 120
            if ($ls.ExitCode -eq 0) {
                [System.IO.File]::WriteAllText($stampFile, $want)
                Write-OrVipLog 'INFO' 'existing node_modules matches package.json (skipped npm ci)'
                return 'current'
            }
        }
    }

    & $Status 'status.installingDependencies'
    $ci = Invoke-OrVipCommand -FilePath $Node.Npm -Arguments @('ci', '--no-audit', '--no-fund') -LogName 'npm' -TimeoutSec ([int]$Config.dependencyTimeoutSec)
    if ($ci.ExitCode -ne 0) {
        if ($ci.Output -match '(?i)\bEPERM\b|\bEBUSY\b|operation not permitted|resource busy') {
            Throw-OrVip 'error.dependenciesInUse' 'Dependencies' @{} (Get-OrVipLastLines $ci.Output 6)
        }
        Throw-OrVip 'error.dependencies' 'Dependencies' @{} (Get-OrVipLastLines $ci.Output 8)
    }
    if (-not (Test-Path -LiteralPath (Join-Path $script:Root 'node_modules\.prisma\client\index.js'))) {
        $gen = Invoke-OrVipPrisma $Node @('generate') 'npm' 300
        if ($gen.ExitCode -ne 0) { Throw-OrVip 'error.dependencies' 'Dependencies' @{} (Get-OrVipLastLines $gen.Output 8) }
    }
    if (-not (Test-OrVipKeyModules)) { Throw-OrVip 'error.dependencies' 'Dependencies' @{} 'key modules missing after npm ci' }
    [System.IO.File]::WriteAllText($stampFile, $want)
    return 'installed'
}

# --------------------------------------------------------------------------------------------
# Step D - database migrations (forward-only, after a backup, only when pending)
# --------------------------------------------------------------------------------------------

function Invoke-OrVipPrisma {
    param([hashtable]$Node, [string[]]$Arguments, [string]$LogName = 'migrations', [int]$TimeoutSec = 300, [hashtable]$Environment = @{})
    $cli = Join-Path $script:Root 'node_modules\prisma\build\index.js'
    return Invoke-OrVipCommand -FilePath $Node.Node -Arguments (@($cli) + $Arguments) -LogName $LogName -TimeoutSec $TimeoutSec -Environment $Environment
}

# --------------------------------------------------------------------------------------------
# Database roles of the bundled database (scripts/db-roles.ts)
# --------------------------------------------------------------------------------------------

<# Runs scripts/db-roles.ts with secrets in its environment only (never on its command line). #>
function Invoke-OrVipDbRoles {
    param([hashtable]$Node, [string]$Command, [hashtable]$Environment = @{}, [string]$StdoutFile = '')
    $tsx = Join-Path $script:Root 'node_modules\tsx\dist\cli.mjs'
    return Invoke-OrVipCommand -FilePath $Node.Node -Arguments @($tsx, 'scripts/db-roles.ts', $Command) -LogName 'database-roles' -TimeoutSec 180 -Environment $Environment -StdoutFile $StdoutFile
}

<# 'ok' | 'auth' | 'unreachable' | 'error': whether a connection string can sign in. #>
function Test-OrVipDatabaseLogin {
    param([hashtable]$Node, [string]$Url)
    $r = Invoke-OrVipDbRoles $Node 'check' @{ ORVIP_DB_URL = $Url }
    $m = [regex]::Match($r.Output, 'DB_CHECK=(\w+)')
    if ($m.Success) { return $m.Groups[1].Value }
    return 'error'
}

<#
  Sets the bootstrap role's password inside the container, where local connections are trusted,
  so it works even when the current password is not known (a new, lost or unreadable secret, or a
  restored volume). Only a SCRAM verifier (salted hash) crosses the command line, never the password.
#>
function Repair-OrVipBundledAdminPassword {
    param([hashtable]$Node, [string]$DockerCli, [string]$Project, [hashtable]$Compose, [string]$Password)
    if ($Compose.User -notmatch '^[a-z_][a-z0-9_]*$' -or $Compose.Database -notmatch '^[a-z_][a-z0-9_]*$') { Throw-OrVip 'error.databaseRoles' 'Database' @{} 'unexpected database user or name in docker-compose.yml' }
    $file = Join-Path $script:SecretsDir ('verifier-{0}.tmp' -f [guid]::NewGuid().ToString('N'))
    $verifier = ''
    try {
        $v = Invoke-OrVipDbRoles $Node 'verifier' @{ ORVIP_DB_SECRET = $Password } $file
        if ($v.ExitCode -eq 0 -and (Test-Path -LiteralPath $file)) { $verifier = ([System.IO.File]::ReadAllText($file)).Trim() }
    } finally { Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue }
    if ($verifier -notmatch '^SCRAM-SHA-256\$4096:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$') {
        Throw-OrVip 'error.databaseRoles' 'Database' @{} 'could not prepare the administrator password'
    }
    $sql = "ALTER ROLE {0} PASSWORD '{1}'" -f $Compose.User, $verifier
    $r = Invoke-OrVipCommand -FilePath $DockerCli -Arguments @('compose', '-p', $Project, 'exec', '-T', 'db', 'psql', '-v', 'ON_ERROR_STOP=1', '-U', $Compose.User, '-d', $Compose.Database, '-c', $sql) -LogName 'database-roles' -TimeoutSec 120
    if ($r.ExitCode -ne 0) { Throw-OrVip 'error.databaseRoles' 'Database' @{} (Get-OrVipLastLines $r.Output 4) }
    Write-OrVipLog 'INFO' 'database administrator password set inside the container'
}

<#
  Before migrations (bundled database): returns @{ Legacy; MigrationUrl; AdminUrl; Secrets; Compose }.
  - Legacy: .env still connects as the bootstrap role (installations from before PR #1). This run
    migrates with that connection as before; Complete-OrVipBundledDatabaseAccess then moves the
    application to the runtime role.
  - Otherwise migrations use the bootstrap role with this computer's generated password, which is
    first (re)set inside the container when it does not sign in.
#>
function Initialize-OrVipBundledDatabaseAccess {
    param([hashtable]$Node, [string]$DockerCli, [string]$Project, [hashtable]$Db)
    $compose = Get-OrVipComposeDatabase
    $secrets = Get-OrVipDatabaseSecrets
    $adminDb = @{ Host = $Db.Host; Port = $Db.Port; Database = $compose.Database }
    $adminUrl = New-OrVipDatabaseUrl $compose.User $secrets.AdminPassword $adminDb
    $access = @{ Legacy = $false; MigrationUrl = $adminUrl; AdminUrl = $adminUrl; Secrets = $secrets; Compose = $compose }
    if ($Db.User -eq $compose.User) {
        Write-OrVipLog 'INFO' 'database access: .env uses the administrator role; moving the application to the restricted role after the migrations'
        $access.Legacy = $true
        $access.MigrationUrl = $Db.Url
        return $access
    }
    $login = Test-OrVipDatabaseLogin $Node $adminUrl
    if ($login -eq 'auth') {
        Repair-OrVipBundledAdminPassword $Node $DockerCli $Project $compose $secrets.AdminPassword
        $login = Test-OrVipDatabaseLogin $Node $adminUrl
    }
    if ($login -eq 'unreachable') { Throw-OrVip 'error.databaseTimeout' 'Database' @{ seconds = 30; target = ('{0}:{1}' -f $Db.Host, $Db.Port) } }
    if ($login -ne 'ok') { Throw-OrVip 'error.databaseRoles' 'Database' @{} ('administrator sign-in: ' + $login) }
    return $access
}

<#
  After migrations (bundled database): gives the runtime role exactly the rights the application
  needs (scripts/db-roles.ts verifies them by signing in as that role).
  - Normal start: re-applies the role and its grants with the password in .env (idempotent).
  - Legacy installation: creates ims_app with a new random password, verifies it, then rewrites
    DATABASE_URL in .env (previous file backed up, privately), and only then changes the bootstrap
    role's password away from the old one. If anything before the .env change fails, nothing is
    switched: OR VIP keeps its previous settings, shows a warning and tries again on the next start.
#>
function Complete-OrVipBundledDatabaseAccess {
    param([hashtable]$Node, [hashtable]$Db, [hashtable]$Access)
    if (-not $Access.Legacy) {
        $r = Invoke-OrVipDbRoles $Node 'provision' @{ ORVIP_DB_ADMIN_URL = $Access.AdminUrl; ORVIP_DB_APP_ROLE = $Db.User; ORVIP_DB_APP_PASSWORD = $Db.Password }
        if ($r.ExitCode -ne 0 -or $r.Output -notmatch 'RUNTIME_ROLE=ok') { Throw-OrVip 'error.databaseRoles' 'Database' @{} (Get-OrVipLastLines $r.Output 4) }
        return 'current'
    }
    try {
        $appPassword = New-OrVipSecret
        $r = Invoke-OrVipDbRoles $Node 'provision' @{ ORVIP_DB_ADMIN_URL = $Db.Url; ORVIP_DB_APP_ROLE = $script:RuntimeRole; ORVIP_DB_APP_PASSWORD = $appPassword }
        if ($r.ExitCode -ne 0 -or $r.Output -notmatch 'RUNTIME_ROLE=ok') { throw ('runtime role: ' + (Get-OrVipLastLines $r.Output 3)) }
        Set-OrVipEnvDatabaseUrl (New-OrVipDatabaseUrl $script:RuntimeRole $appPassword $Db) $Access.Compose.User | Out-Null
    } catch {
        Add-OrVipWarning ('The database could not be switched to the restricted application role yet, so OR VIP keeps its previous database settings and tries again on the next start: ' + (Protect-OrVipSecret "$_"))
        return 'legacy'
    }
    # The application no longer uses the bootstrap role: retire its old password.
    $s = Invoke-OrVipDbRoles $Node 'set-admin-password' @{ ORVIP_DB_ADMIN_URL = $Db.Url; ORVIP_DB_NEW_ADMIN_PASSWORD = $Access.Secrets.AdminPassword }
    if ($s.ExitCode -ne 0 -or $s.Output -notmatch 'ADMIN_ROLE=updated') {
        Add-OrVipWarning 'OR VIP now uses its restricted database role, but the database administrator password could not be changed yet; the launcher changes it on the next start.'
    }
    Write-OrVipLog 'INFO' 'database access: the application now connects as the restricted runtime role'
    return 'upgraded'
}

<# Classifies `prisma migrate status` output: UpToDate | Pending | NeedsAttention | Auth | Missing | Unreachable | Unknown #>
function Get-OrVipMigrationState {
    param([string]$Output, [int]$ExitCode)
    if ($Output -match '(?i)\bP1000\b|Authentication failed|password authentication failed') { return 'Auth' }
    if ($Output -match '(?i)\bP1003\b|Database .* does not exist') { return 'Missing' }
    if ($Output -match "(?i)\bP1001\b|Can't reach database server|\bP1002\b|timed out") { return 'Unreachable' }
    if ($Output -match '(?i)\bP3009\b|failed migrations?|migrations? .*failed|drift|have been modified|is not in sync|was modified after it was applied|not found locally') { return 'NeedsAttention' }
    if ($Output -match '(?i)not yet been applied|have not been applied|No migration found in prisma/migrations|database is empty') { return 'Pending' }
    if ($ExitCode -eq 0 -and $Output -match '(?i)Database schema is up to date') { return 'UpToDate' }
    return 'Unknown'
}

<#
  Backups (P0): every backup is one verified generation (database dump + uploaded files + manifest)
  made by scripts/backup.ts, under .orvip\backups\generations\<id>. See docs/OR_VIP_WINDOWS_LAUNCHER.md,
  "Backups". Older before-migrate-*.dump files are left as they are.
#>
$script:BackupBypassPhrase = 'I-ACCEPT-UPDATING-WITHOUT-A-BACKUP'

<# The uploads folder the application uses: UPLOAD_DIR from .env (relative to the program folder), else storage\uploads. #>
function Get-OrVipUploadDir {
    param([hashtable]$EnvValues = @{})
    $dir = [string]$EnvValues['UPLOAD_DIR']
    if (-not $dir) { return (Join-Path $script:Root 'storage\uploads') }
    if ([System.IO.Path]::IsPathRooted($dir)) { return $dir }
    return [System.IO.Path]::GetFullPath((Join-Path $script:Root $dir))
}

<# The program's commit, read from .git without needing git installed; '' when unknown. #>
function Get-OrVipAppCommit {
    try {
        $git = Join-Path $script:Root '.git'
        $head = Join-Path $git 'HEAD'
        if (-not (Test-Path -LiteralPath $head -PathType Leaf)) { return '' }
        $text = ([System.IO.File]::ReadAllText($head)).Trim()
        if ($text -match '^[0-9a-f]{40}$') { return $text }
        if ($text -match '^ref:\s*(\S+)$') {
            $ref = $Matches[1]
            $refFile = Join-Path $git ($ref -replace '/', '\')
            if (Test-Path -LiteralPath $refFile -PathType Leaf) { return ([System.IO.File]::ReadAllText($refFile)).Trim() }
            $packed = Join-Path $git 'packed-refs'
            if (Test-Path -LiteralPath $packed) {
                foreach ($line in [System.IO.File]::ReadAllLines($packed)) { if ($line -match ('^([0-9a-f]{40}) ' + [regex]::Escape($ref) + '$')) { return $Matches[1] } }
            }
        }
    } catch { }
    return ''
}

<# Creates .orvip\backups if needed and makes it private (current Windows user only). Throws error.backupPermissions. #>
function Initialize-OrVipBackupDir {
    try {
        if (-not (Test-Path -LiteralPath $script:BackupDir)) { New-Item -ItemType Directory -Path $script:BackupDir -Force | Out-Null }
        Set-OrVipPrivateAccess $script:BackupDir
        if (-not (Get-Acl -LiteralPath $script:BackupDir).AreAccessRulesProtected) { throw 'inherited permissions are still in effect' }
    } catch {
        Throw-OrVip 'error.backupPermissions' 'Migrations' @{} ([string]$_.Exception.Message)
    }
}

<#
  Makes one backup generation and returns its id. Throws error.backupToolMissing (external mode
  without pg_dump.exe / pg_restore.exe), error.backupPermissions, error.backupBusy (another backup
  is running) or error.backupFailed. Never reports a failed backup as made.
#>
function Invoke-OrVipBackup {
    param(
        [Parameter(Mandatory)][hashtable]$Node,
        [Parameter(Mandatory)][string]$Mode,
        [string]$DockerCli = '',
        [string]$Project = '',
        # Not "$Db": with [Parameter()] this is an advanced function, and -Db is the alias of the
        # common parameter -Debug, so PowerShell would refuse every call (Windows CI, PR #28).
        [hashtable]$Database = @{},
        [ValidateSet('manual', 'scheduled', 'before-migrate')][string]$Reason = 'manual',
        [string]$MigrationUrl = '',
        [hashtable]$EnvValues = @{}
    )
    $backupEnv = @{
        ORVIP_BACKUP_ROOT = $script:BackupDir
        ORVIP_BACKUP_UPLOAD_DIR = (Get-OrVipUploadDir $EnvValues)
        ORVIP_BACKUP_REASON = $Reason
        ORVIP_BACKUP_MODE = $Mode
        ORVIP_BACKUP_APP_COMMIT = (Get-OrVipAppCommit)
    }
    if ($MigrationUrl) { $backupEnv.ORVIP_BACKUP_MIGRATION_URL = $MigrationUrl }
    if ($Mode -eq 'docker') {
        if (-not $DockerCli -or -not $Project) { Throw-OrVip 'error.backupFailed' 'Migrations' @{} 'Docker is not available for the backup.' }
        $compose = Get-OrVipComposeDatabase
        $backupEnv.ORVIP_BACKUP_DOCKER = $DockerCli
        $backupEnv.ORVIP_BACKUP_COMPOSE_PROJECT = $Project
        $backupEnv.ORVIP_BACKUP_DB_USER = $compose.User
        $backupEnv.ORVIP_BACKUP_DB_NAME = $compose.Database
    } else {
        $pgDump = Find-OrVipTool 'pg_dump.exe'
        $pgRestore = Find-OrVipTool 'pg_restore.exe'
        if (-not $pgDump -or -not $pgRestore) { Throw-OrVip 'error.backupToolMissing' 'Migrations' }
        $backupEnv.ORVIP_BACKUP_PG_DUMP = $pgDump
        $backupEnv.ORVIP_BACKUP_PG_RESTORE = $pgRestore
        $backupEnv.ORVIP_BACKUP_DB_URL = $Database.Url
    }
    Initialize-OrVipBackupDir
    $tsx = Join-Path $script:Root 'node_modules\tsx\dist\cli.mjs'
    $r = Invoke-OrVipCommand -FilePath $Node.Node -Arguments @($tsx, 'scripts/backup.ts', 'run') -LogName 'backup' -TimeoutSec 7200 -Environment $backupEnv
    $ok = [regex]::Match($r.Output, 'BACKUP=ok id=(\S+)')
    if ($r.ExitCode -eq 0 -and $ok.Success) {
        foreach ($w in [regex]::Matches($r.Output, '(?m)^WARNING=(.+)$')) { Add-OrVipWarning ('Backup: ' + $w.Groups[1].Value.Trim()) }
        Write-OrVipLog 'INFO' ('backup generation complete: ' + $ok.Groups[1].Value)
        return $ok.Groups[1].Value
    }
    if ($r.Output -match 'BACKUP=busy') { Throw-OrVip 'error.backupBusy' 'Migrations' }
    Throw-OrVip 'error.backupFailed' 'Migrations' @{} (Get-OrVipLastLines $r.Output 6)
}

<# The safety backup before database updates (kept name). Returns the generation id. #>
function Backup-OrVipDatabase {
    param([string]$Mode, [string]$DockerCli, [string]$Project, [hashtable]$Db, [hashtable]$Node, [string]$MigrationUrl = '', [hashtable]$EnvValues = @{})
    return Invoke-OrVipBackup -Node $Node -Mode $Mode -DockerCli $DockerCli -Project $Project -Database $Db -Reason 'before-migrate' -MigrationUrl $MigrationUrl -EnvValues $EnvValues
}

<#
  The newest complete backup generation and the last result, read from disk without changing
  anything: @{ LatestId; LatestAt (DateTime or $null); LatestSequence; LastStatus; LastError; Unreadable }.
  "Newest" is the highest sequence number in the manifests (review finding H-1), then the latest
  completion time: never the folder name, which comes from a clock that can go back.
#>
function Get-OrVipBackupHealth {
    $h = @{ LatestId = $null; LatestAt = $null; LatestSequence = 0; LastStatus = 'none'; LastError = ''; Unreadable = 0 }
    $gens = Join-Path $script:BackupDir 'generations'
    if (Test-Path -LiteralPath $gens) {
        $dirs = @(Get-ChildItem -LiteralPath $gens -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -match '^\d{8}-\d{6}-(manual|scheduled|before-migrate)(-\d{1,3})?$' })
        foreach ($d in $dirs) {
            try {
                $m = [System.IO.File]::ReadAllText((Join-Path $d.FullName 'manifest.json')) | ConvertFrom-Json
                if ($m.status -eq 'complete' -and $m.id -eq $d.Name) {
                    $at = [DateTime]::Parse([string]$m.completedAt, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind)
                    [long]$seq = 0
                    if ($m.PSObject.Properties['sequence']) { [void][long]::TryParse([string]$m.sequence, [ref]$seq) }
                    if (-not $h.LatestId -or $seq -gt $h.LatestSequence -or ($seq -eq $h.LatestSequence -and $at -gt $h.LatestAt)) {
                        $h.LatestId = $d.Name; $h.LatestAt = $at; $h.LatestSequence = $seq
                    }
                    continue
                }
            } catch { }
            $h.Unreadable++
        }
    }
    $last = Join-Path $script:BackupDir 'last-result.json'
    if (Test-Path -LiteralPath $last) {
        try {
            $r = [System.IO.File]::ReadAllText($last) | ConvertFrom-Json
            $h.LastStatus = [string]$r.status
            if ($r.PSObject.Properties['error']) { $h.LastError = Protect-OrVipSecret ([string]$r.error) }
        } catch { $h.LastStatus = 'unreadable' }
    }
    return $h
}

<# Adds a warning when the last backup failed or the newest good one is older than $MaxAgeHours. #>
function Test-OrVipBackupFreshness {
    param([int]$MaxAgeHours = 48, [DateTime]$Now = (Get-Date))
    $h = Get-OrVipBackupHealth
    if ($h.LastStatus -eq 'failed') { Add-OrVipWarning ('The last backup failed: ' + $h.LastError + ' Run "Backup OR VIP" or check scripts\windows\backup-or-vip.ps1 -Status.') }
    if (-not $h.LatestAt) { Add-OrVipWarning 'No backup of the database and uploaded files exists yet.'; return $h }
    if (($h.LatestAt.ToUniversalTime() - $Now.ToUniversalTime()).TotalHours -gt 1) {
        Add-OrVipWarning ('The computer clock is behind the newest backup ({0}). Check the date and time of this computer.' -f $h.LatestId)
    }
    if (($Now.ToUniversalTime() - $h.LatestAt.ToUniversalTime()).TotalHours -gt $MaxAgeHours) {
        Add-OrVipWarning ('The newest backup is more than {0} hours old ({1}).' -f $MaxAgeHours, $h.LatestId)
    }
    return $h
}

<# One scheduled task per installation folder, named after it, so re-running setup never adds a second one. #>
function Get-OrVipBackupTaskName {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    $hash = [BitConverter]::ToString($sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($script:Root.ToLowerInvariant()))).Replace('-', '').Substring(0, 12)
    return ('OR VIP daily backup ' + $hash)
}

<#
  Registers (or replaces in place) the daily backup task for the current Windows user and checks
  that Windows really has it, with this folder's backup script. Throws error.backupSchedule.
#>
function Register-OrVipBackupTask {
    param([string]$At = '02:30')
    $name = Get-OrVipBackupTaskName
    $scriptPath = Join-Path $PSScriptRoot 'backup-or-vip.ps1'
    $powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" -Scheduled' -f $scriptPath
    try {
        $action = New-ScheduledTaskAction -Execute $powershell -Argument $arguments -WorkingDirectory $script:Root
        $trigger = New-ScheduledTaskTrigger -Daily -At $At
        $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Hours 3) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
        $principal = New-ScheduledTaskPrincipal -UserId ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
        Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description ('Daily backup of OR VIP in ' + $script:Root) -Force | Out-Null
    } catch {
        Throw-OrVip 'error.backupSchedule' 'Environment' @{} ([string]$_.Exception.Message)
    }
    $task = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
    if (-not $task -or @($task).Count -ne 1 -or -not (@($task.Actions) | Where-Object { $_.Arguments -eq $arguments })) {
        Throw-OrVip 'error.backupSchedule' 'Environment' @{} 'the task could not be found after it was registered'
    }
    Write-OrVipLog 'INFO' ('backup task registered: ' + $name + ' daily at ' + $At)
    return $name
}

<# @{ Name; Registered; State; LastRunTime; LastResult; NextRunTime } of this folder's backup task. #>
function Get-OrVipBackupTask {
    $name = Get-OrVipBackupTaskName
    $r = @{ Name = $name; Registered = $false; State = ''; LastRunTime = $null; LastResult = $null; NextRunTime = $null }
    $task = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
    if (-not $task) { return $r }
    $r.Registered = $true
    $r.State = [string]$task.State
    $info = Get-ScheduledTaskInfo -TaskName $name -ErrorAction SilentlyContinue
    if ($info) { $r.LastRunTime = $info.LastRunTime; $r.LastResult = $info.LastTaskResult; $r.NextRunTime = $info.NextRunTime }
    return $r
}

<#
  Returns 'current' or 'migrated'. Never resets, never seeds. With the bundled database, migrations
  run as the bootstrap role (its connection string goes to Prisma's process only) and the
  application's restricted role is (re)applied afterwards; an external database keeps using the
  DATABASE_URL in .env for everything, as before.
#>
function Update-OrVipDatabase {
    param([hashtable]$Node, [string]$Mode, [string]$DockerCli, [string]$Project, [hashtable]$Db, [scriptblock]$Status = {})
    $access = $null
    $prismaEnv = @{}
    if ($Mode -eq 'docker') {
        $access = Initialize-OrVipBundledDatabaseAccess $Node $DockerCli $Project $Db
        $prismaEnv = @{ DATABASE_URL = $access.MigrationUrl }
    }
    $statusRun = Invoke-OrVipPrisma $Node @('migrate', 'status') 'migrations' 180 $prismaEnv
    $state = Get-OrVipMigrationState $statusRun.Output $statusRun.ExitCode
    Write-OrVipLog 'INFO' ('migration state: ' + $state)
    $result = 'current'
    switch ($state) {
        'UpToDate' { }
        'Auth' { Throw-OrVip 'error.databaseAuth' 'Database' }
        'Missing' { Throw-OrVip 'error.databaseMissing' 'Database' }
        'Unreachable' { Throw-OrVip 'error.databaseTimeout' 'Database' @{ seconds = 30; target = ('{0}:{1}' -f $Db.Host, $Db.Port) } (Get-OrVipLastLines $statusRun.Output 4) }
        'NeedsAttention' { Throw-OrVip 'error.migrationNeedsAttention' 'Migrations' @{} (Get-OrVipLastLines $statusRun.Output 10) }
        'Unknown' { Throw-OrVip 'error.migrationFailed' 'Migrations' @{} (Get-OrVipLastLines $statusRun.Output 10) }
        default {
            & $Status 'status.backup'
            $migrationUrl = if ($access) { $access.MigrationUrl } else { $Db.Url }
            $envValues = @{}
            try { $envValues = Read-OrVipEnvFile } catch { $envValues = @{} }
            try {
                Backup-OrVipDatabase $Mode $DockerCli $Project $Db $Node $migrationUrl $envValues | Out-Null
            } catch {
                # Only a deliberate, exact opt-in lets an update run without a verified backup:
                # -cne, because -ne ignores case and would also accept a lower-case phrase.
                if ([string]$env:ORVIP_ALLOW_UPDATE_WITHOUT_BACKUP -cne $script:BackupBypassPhrase) { throw }
                Add-OrVipWarning ('The database is being updated WITHOUT a backup (ORVIP_ALLOW_UPDATE_WITHOUT_BACKUP is set). The backup failed: ' + (Resolve-OrVipFailure $_).Text.en)
                Write-OrVipLog 'WARN' 'database update without a backup: explicitly allowed by ORVIP_ALLOW_UPDATE_WITHOUT_BACKUP'
            }
            & $Status 'status.migrating'
            $deploy = Invoke-OrVipPrisma $Node @('migrate', 'deploy') 'migrations' 900 $prismaEnv
            if ($deploy.ExitCode -ne 0) { Throw-OrVip 'error.migrationFailed' 'Migrations' @{} (Get-OrVipLastLines $deploy.Output 10) }
            $result = 'migrated'
        }
    }
    if ($access) { Complete-OrVipBundledDatabaseAccess $Node $Db $access | Out-Null }
    return $result
}

# --------------------------------------------------------------------------------------------
# Step E - production build and the application server
# --------------------------------------------------------------------------------------------

function Get-OrVipBuildFingerprint {
    $parts = New-Object System.Collections.ArrayList
    [void]$parts.Add((Get-FileHash -LiteralPath (Join-Path $script:Root 'package-lock.json') -Algorithm SHA256).Hash)
    $newest = 0L
    foreach ($dir in @('src', 'prisma', 'public')) {
        $path = Join-Path $script:Root $dir
        if (Test-Path -LiteralPath $path) {
            foreach ($f in Get-ChildItem -LiteralPath $path -Recurse -File -ErrorAction SilentlyContinue) {
                if ($f.LastWriteTimeUtc.Ticks -gt $newest) { $newest = $f.LastWriteTimeUtc.Ticks }
            }
        }
    }
    foreach ($name in @('package.json', 'next.config.ts', 'postcss.config.mjs', 'tsconfig.json')) {
        $f = Join-Path $script:Root $name
        if (Test-Path -LiteralPath $f) { $t = (Get-Item -LiteralPath $f).LastWriteTimeUtc.Ticks; if ($t -gt $newest) { $newest = $t } }
    }
    [void]$parts.Add([string]$newest)
    $head = Join-Path $script:Root '.git\HEAD'
    if (Test-Path -LiteralPath $head) { [void]$parts.Add([System.IO.File]::ReadAllText($head).Trim()) }
    return ($parts -join '|')
}

<# Builds the production app only when it is missing or the code changed. Returns 'current' or 'built'. #>
function Update-OrVipBuild {
    param([hashtable]$Node, [hashtable]$Config, [scriptblock]$Status = {})
    $stampFile = Join-Path $script:StateDir 'build.stamp'
    $want = Get-OrVipBuildFingerprint
    $have = if (Test-Path -LiteralPath $stampFile) { [System.IO.File]::ReadAllText($stampFile).Trim() } else { '' }
    if ($have -eq $want -and (Test-Path -LiteralPath (Join-Path $script:Root '.next\BUILD_ID'))) {
        Write-OrVipLog 'INFO' 'production build is current (skipped next build)'
        return 'current'
    }
    & $Status 'status.building'
    $next = Join-Path $script:Root 'node_modules\next\dist\bin\next'
    $attempt = 0
    while ($true) {
        $attempt++
        $build = Invoke-OrVipCommand -FilePath $Node.Node -Arguments @($next, 'build') -LogName 'build' -TimeoutSec ([int]$Config.buildTimeoutSec) -Environment @{ NEXT_TELEMETRY_DISABLED = '1' }
        if ($build.ExitCode -eq 0) { break }
        # Next.js stops the first build after it finds a security advisory for its own version and
        # asks for the same command again; the advisory is recorded as a warning for the admin.
        if ($attempt -eq 1 -and $build.Output -match 'SecurityFatalError') {
            Add-OrVipWarning 'Next.js reported a known security vulnerability in the installed version and recommends upgrading. See .orvip\logs\build.log.'
            continue
        }
        Throw-OrVip 'error.buildFailed' 'Build' @{} (Get-OrVipLastLines $build.Output 12)
    }
    [System.IO.File]::WriteAllText($stampFile, $want)
    return 'built'
}

function Get-OrVipProcess {
    param([int]$ProcessId)
    try { return Get-CimInstance Win32_Process -Filter ('ProcessId={0}' -f $ProcessId) -ErrorAction Stop } catch { return $null }
}

function Get-OrVipCreationTicks {
    param($Process)
    if (-not $Process -or -not $Process.CreationDate) { return '' }
    return [string]$Process.CreationDate.ToUniversalTime().Ticks
}

function Read-OrVipServerState {
    if (-not (Test-Path -LiteralPath $script:ServerStateFile)) { return $null }
    try { $s = [System.IO.File]::ReadAllText($script:ServerStateFile) | ConvertFrom-Json } catch { return $null }
    $h = @{}
    foreach ($p in $s.PSObject.Properties) { $h[$p.Name] = $p.Value }
    return $h
}

function Remove-OrVipServerState { Remove-Item -LiteralPath $script:ServerStateFile -Force -ErrorAction SilentlyContinue }

<#
  The server this launcher started, if it is still running. A process id is only trusted when the
  process with that id also has the same creation time (after a Windows restart ids are re-used).
  Returns @{ State; Pids = @(alive tracked ids) } or $null (and forgets a stale record).
#>
function Get-OrVipTrackedServer {
    $state = Read-OrVipServerState
    if (-not $state) { return $null }
    $alive = @()
    foreach ($pair in @(@($state.pid, $state.created), @($state.childPid, $state.childCreated))) {
        if (-not $pair[0]) { continue }
        $p = Get-OrVipProcess ([int]$pair[0])
        if ($p -and (Get-OrVipCreationTicks $p) -eq [string]$pair[1]) { $alive += [int]$pair[0] }
    }
    if ($alive.Count -eq 0) {
        Write-OrVipLog 'INFO' 'forgetting a stale server record (process no longer running, e.g. after a Windows restart)'
        Remove-OrVipServerState
        return $null
    }
    return @{ State = $state; Pids = $alive }
}

<# The process listening on a TCP port: @{ Pid; Name } or $null. #>
function Get-OrVipPortOwner {
    param([int]$Port)
    $ownerPid = $null
    if (Get-Command Get-NetTCPConnection -ErrorAction SilentlyContinue) {
        $c = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($c) { $ownerPid = [int]$c.OwningProcess }
    } else {
        $line = netstat -ano -p tcp | Select-String -Pattern (':{0}\s+\S+\s+LISTENING\s+(\d+)' -f $Port) | Select-Object -First 1
        if ($line) { $ownerPid = [int]$line.Matches[0].Groups[1].Value }
    }
    if (-not $ownerPid) { return $null }
    $name = 'unknown'
    $proc = Get-Process -Id $ownerPid -ErrorAction SilentlyContinue
    if ($proc) { $name = $proc.ProcessName + '.exe' }
    return @{ Pid = $ownerPid; Name = $name }
}

<# Whether a process id belongs to the tracked server tree (itself or one of its ancestors). #>
function Test-OrVipInTree {
    param([int]$ProcessId, [int[]]$TreeRoots)
    $current = $ProcessId
    for ($i = 0; $i -lt 6 -and $current; $i++) {
        if ($TreeRoots -contains $current) { return $true }
        $p = Get-OrVipProcess $current
        if (-not $p) { return $false }
        $current = [int]$p.ParentProcessId
    }
    return $false
}

<# GET /api/health: @{ Reachable; IsOrVip; DatabaseOk }. #>
function Get-OrVipHealth {
    param([int]$Port)
    $r = @{ Reachable = $false; IsOrVip = $false; DatabaseOk = $false }
    try {
        $req = [System.Net.HttpWebRequest]::Create(('http://127.0.0.1:{0}/api/health' -f $Port))
        $req.Proxy = $null
        $req.Timeout = 4000
        $req.ReadWriteTimeout = 4000
        try { $resp = $req.GetResponse() } catch [System.Net.WebException] { $resp = $_.Exception.Response }
        if (-not $resp) { return $r }
        $r.Reachable = $true
        $reader = New-Object System.IO.StreamReader ($resp.GetResponseStream())
        $body = $reader.ReadToEnd()
        $reader.Close(); $resp.Close()
        $json = $body | ConvertFrom-Json -ErrorAction Stop
        if ($json.app -eq 'or-vip-erp') { $r.IsOrVip = $true; $r.DatabaseOk = ($json.database -eq 'ok') }
    } catch { }
    return $r
}

function Get-OrVipUrl {
    param([hashtable]$Config)
    return ('http://localhost:{0}' -f $Config.appPort)
}

<#
  What is on the app port right now: 'ours' (tracked, healthy), 'ours-starting', 'foreign-orvip'
  (an OR VIP server started some other way), 'busy' (another program), or 'free'.
#>
function Get-OrVipServerSituation {
    param([hashtable]$Config)
    $tracked = Get-OrVipTrackedServer
    $owner = Get-OrVipPortOwner $Config.appPort
    $health = Get-OrVipHealth $Config.appPort
    $situation = 'free'
    if ($owner -or $health.Reachable) {
        if ($tracked -and $owner -and (Test-OrVipInTree $owner.Pid $tracked.Pids)) {
            $situation = if ($health.IsOrVip) { 'ours' } else { 'ours-starting' }
        } elseif ($health.IsOrVip) {
            $situation = 'foreign-orvip'
        } else {
            $situation = 'busy'
        }
    } elseif ($tracked) {
        $situation = 'ours-starting'
    }
    return @{ Situation = $situation; Tracked = $tracked; Owner = $owner; Health = $health }
}

function Start-OrVipServer {
    param([hashtable]$Node, [hashtable]$Config, [scriptblock]$Status = {})
    $entry = Join-Path $script:Root 'node_modules\next\dist\bin\next'
    # Diagnostics and automated tests can replace the server entry point (for example with a
    # script that fails on purpose); normal use never sets this.
    if ($env:ORVIP_SERVER_ENTRY) { $entry = $env:ORVIP_SERVER_ENTRY }
    $listen = if ($Config.listenOnNetwork) { '0.0.0.0' } else { '127.0.0.1' }
    $log = Join-Path $script:LogDir 'server.log'
    $line = '==== {0} starting the application server on port {1}{2}' -f (Get-Date -Format 's'), $Config.appPort, [Environment]::NewLine
    [System.IO.File]::AppendAllText($log, $line, (New-Object System.Text.UTF8Encoding $false))
    $inner = '"{0}" "{1}" start -p {2} -H {3} 1>>"{4}" 2>&1' -f $Node.Node, $entry, $Config.appPort, $listen, $log

    # Started through the Windows shell (Start-Process) on purpose: unlike Process.Start with
    # UseShellExecute=false, it does not hand the launcher's own handles (console, pipes) to the
    # long-running server, so the server is fully independent of the launcher window and of any
    # program that is reading the launcher's output. The server inherits these two variables.
    $saved = @{ NODE_ENV = $env:NODE_ENV; NEXT_TELEMETRY_DISABLED = $env:NEXT_TELEMETRY_DISABLED }
    $env:NODE_ENV = 'production'
    $env:NEXT_TELEMETRY_DISABLED = '1'
    try {
        $p = Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\cmd.exe') -ArgumentList ('/d /s /c "' + $inner + '"') -WorkingDirectory $script:Root -WindowStyle Hidden -PassThru
    } finally {
        $env:NODE_ENV = $saved.NODE_ENV
        $env:NEXT_TELEMETRY_DISABLED = $saved.NEXT_TELEMETRY_DISABLED
    }
    $null = $p.Handle   # keep a handle so HasExited and ExitCode stay readable
    $self = Get-OrVipProcess $p.Id
    $state = @{ pid = $p.Id; created = (Get-OrVipCreationTicks $self); childPid = $null; childCreated = $null; port = $Config.appPort; startedAt = (Get-Date -Format 's') }

    # Remember the node.exe child too, in case the cmd.exe wrapper is ever closed on its own.
    for ($i = 0; $i -lt 20 -and -not $state.childPid; $i++) {
        $child = Get-CimInstance Win32_Process -Filter ('ParentProcessId={0}' -f $p.Id) -ErrorAction SilentlyContinue | Where-Object { $_.Name -ieq 'node.exe' } | Select-Object -First 1
        if ($child) { $state.childPid = [int]$child.ProcessId; $state.childCreated = Get-OrVipCreationTicks $child } else { Wait-OrVip 250 }
    }
    [System.IO.File]::WriteAllText($script:ServerStateFile, ($state | ConvertTo-Json), (New-Object System.Text.UTF8Encoding $false))
    Write-OrVipLog 'INFO' ('application server started: cmd pid {0}, node pid {1}' -f $state.pid, $state.childPid)

    & $Status 'status.waitingServer'
    $deadline = (Get-Date).AddSeconds([int]$Config.serverTimeoutSec)
    $databaseDownSince = $null
    while ($true) {
        if ($p.HasExited) {
            Remove-OrVipServerState
            $tail = Get-OrVipLastLines ([System.IO.File]::ReadAllText($log)) 15
            Throw-OrVip 'error.serverExited' 'ServerExited' @{} $tail
        }
        $health = Get-OrVipHealth $Config.appPort
        if ($health.IsOrVip -and $health.DatabaseOk) { break }
        if ($health.IsOrVip -and -not $health.DatabaseOk) {
            if (-not $databaseDownSince) { $databaseDownSince = Get-Date }
            if (((Get-Date) - $databaseDownSince).TotalSeconds -gt 20) { Throw-OrVip 'error.serverDatabase' 'ServerDatabase' }
        }
        if ((Get-Date) -gt $deadline) { Throw-OrVip 'error.serverTimeout' 'ServerTimeout' @{ seconds = $Config.serverTimeoutSec } }
        Wait-OrVip 1000
    }
    Write-OrVipLog 'INFO' 'application server is healthy'
    return $state
}

<#
  Stops only the server tree this launcher started. Returns 'stopped', 'not-running' or
  'not-ours' (an OR VIP server started some other way, which is left alone). Never touches the
  database.
#>
function Stop-OrVipServer {
    param([hashtable]$Config, [int]$TimeoutSec = 30)
    $tracked = Get-OrVipTrackedServer
    if (-not $tracked) {
        $health = Get-OrVipHealth $Config.appPort
        if ($health.IsOrVip) { Write-OrVipLog 'INFO' 'an OR VIP server not started by the launcher is running; left alone'; return 'not-ours' }
        return 'not-running'
    }
    foreach ($id in $tracked.Pids) {
        if (Get-Process -Id $id -ErrorAction SilentlyContinue) { Write-OrVipLog 'INFO' ('stopping process tree ' + $id); Stop-OrVipProcessTree $id }
    }
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    while ($true) {
        $still = @($tracked.Pids | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue })
        $owner = Get-OrVipPortOwner $Config.appPort
        $portOurs = $owner -and (Test-OrVipInTree $owner.Pid $tracked.Pids)
        if ($still.Count -eq 0 -and -not $portOurs) { break }
        if ((Get-Date) -gt $deadline) { Throw-OrVip 'error.stopFailed' 'Unexpected' @{ seconds = $TimeoutSec } }
        Wait-OrVip 500
    }
    Remove-OrVipServerState
    Write-OrVipLog 'INFO' 'application server stopped'
    return 'stopped'
}

# --------------------------------------------------------------------------------------------
# One launcher at a time
# --------------------------------------------------------------------------------------------

function Enter-OrVipLock {
    param([int]$TimeoutSec = 1800, [scriptblock]$OnWait = {})
    $sha = [System.Security.Cryptography.SHA256]::Create()
    $hash = [BitConverter]::ToString($sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($script:Root.ToLowerInvariant()))).Replace('-', '').Substring(0, 16)
    $script:Mutex = New-Object System.Threading.Mutex($false, ('Local\ORVIP-Launcher-' + $hash))
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    $notified = $false
    while ($true) {
        try {
            if ($script:Mutex.WaitOne(300)) { return $true }
        } catch {
            # A launcher that was closed abruptly leaves an "abandoned" lock, which we now own.
            $inner = $_.Exception
            while ($inner -and -not ($inner -is [System.Threading.AbandonedMutexException])) { $inner = $inner.InnerException }
            if ($inner) { return $true }
            throw
        }
        if (-not $notified) { & $OnWait; $notified = $true; Write-OrVipLog 'INFO' 'another launcher is running; waiting for it' }
        if ((Get-Date) -gt $deadline) { return $false }
        Invoke-OrVipPump
    }
}

function Exit-OrVipLock {
    if ($script:Mutex) {
        try { $script:Mutex.ReleaseMutex() } catch { }
        $script:Mutex.Dispose()
        $script:Mutex = $null
    }
}

# --------------------------------------------------------------------------------------------
# The whole start sequence
# --------------------------------------------------------------------------------------------

$script:Steps = @('requirements', 'docker', 'database', 'dependencies', 'migrations', 'server', 'running')
function Get-OrVipSteps { $script:Steps }

<#
  Runs steps A-E. $Report is called as & $Report <step> <state> [<messageKey>] [<params>] with
  state = running | done | skipped | failed | info. Returns @{ Url; AlreadyRunning; Mode }.
#>
function Start-OrVipSystem {
    param([scriptblock]$Report = {}, [switch]$NoBrowser)
    $step = 'requirements'
    $status = { param($key) & $Report $step 'info' $key @{} }
    if (-not (Enter-OrVipLock -OnWait { & $Report 'requirements' 'info' 'status.anotherLauncher' @{} })) {
        Throw-OrVip 'status.anotherLauncher' 'Busy'
    }
    try {
        & $Report $step 'running'
        # Only here, under the launcher lock: remove temporary files of an interrupted write.
        [void](Clear-OrVipInterruptedWrites)
        $req = Test-OrVipRequirements
        try { [void](Test-OrVipBackupFreshness) } catch { Write-OrVipLog 'WARN' ('backup status could not be read: ' + $_.Exception.Message) }
        $config = $req.Config
        $url = Get-OrVipUrl $config

        # Already running? Then this is a fast, safe no-op (repeated double-clicks).
        $now = Get-OrVipServerSituation $config
        Write-OrVipLog 'INFO' ('port {0}: {1}' -f $config.appPort, $now.Situation)
        if ($now.Situation -eq 'ours' -or $now.Situation -eq 'foreign-orvip') {
            if ($now.Situation -eq 'foreign-orvip') { Add-OrVipWarning ((Get-OrVipText 'error.notStartedByLauncher').en) }
            foreach ($s in $script:Steps) { if ($s -ne 'running') { & $Report $s 'skipped' } }
            & $Report 'running' 'done' 'status.alreadyRunning' @{ url = $url }
            if (-not $NoBrowser) { Start-Process $url | Out-Null }
            return @{ Url = $url; AlreadyRunning = $true; Mode = $req.Mode }
        }
        if ($now.Situation -eq 'busy') {
            Throw-OrVip 'error.portBusy' 'PortBusy' @{ port = $config.appPort; process = $now.Owner.Name }
        }
        if ($now.Situation -eq 'ours-starting') {
            # A server we started earlier that is not answering: stop it and start cleanly.
            Stop-OrVipServer $config | Out-Null
        }
        & $Report $step 'done'

        $step = 'docker'
        $dockerCli = $null
        if ($req.Mode -eq 'docker') {
            & $Report $step 'running'
            $dockerCli = Start-OrVipDocker $config $status
            & $Report $step 'done'
        } else {
            & $Report $step 'skipped'
        }

        $step = 'database'
        & $Report $step 'running'
        $project = $null
        if ($req.Mode -eq 'docker') { $project = Start-OrVipDatabaseContainer $dockerCli $config $req.Db $status }
        else { Wait-OrVipExternalDatabase $config $req.Db $status }
        & $Report $step 'done'

        $step = 'dependencies'
        & $Report $step 'running'
        Update-OrVipDependencies $req.Node $config $status | Out-Null
        & $Report $step 'done'

        $step = 'migrations'
        & $Report $step 'running'
        Update-OrVipDatabase $req.Node $req.Mode $dockerCli $project $req.Db $status | Out-Null
        & $Report $step 'done'

        $step = 'server'
        & $Report $step 'running'
        Update-OrVipBuild $req.Node $config $status | Out-Null
        Start-OrVipServer $req.Node $config $status | Out-Null
        & $Report $step 'done'

        & $Report 'running' 'done' 'status.running' @{ url = $url }
        if (-not $NoBrowser) { Start-Process $url | Out-Null }
        return @{ Url = $url; AlreadyRunning = $false; Mode = $req.Mode }
    } catch {
        & $Report $step 'failed'
        throw
    } finally {
        Exit-OrVipLock
    }
}

<# Plain text progress for -NoGui, setup and automation. #>
function New-OrVipConsoleReporter {
    return {
        param($Step, $State, $Key = '', $Params = @{})
        if ($State -eq 'info' -or $Key) {
            if ($Key) { $t = Get-OrVipText $Key $Params; Write-Host ('       ' + $t.en) }
            if ($State -eq 'info') { return }
        }
        $title = Get-OrVipText ('step.' + $Step)
        $tag = @{ running = '[....]'; done = '[ OK ]'; skipped = '[skip]'; failed = '[FAIL]' }[$State]
        if ($tag) { Write-Host ('{0} {1}' -f $tag, $title.en) }
    }
}

<# Prints a failure in both languages and returns its exit code. #>
function Write-OrVipFailure {
    param($ErrorRecord)
    $f = Resolve-OrVipFailure $ErrorRecord
    Write-Host ''
    Write-Host $f.Text.en -ForegroundColor Red
    Write-Host $f.Text.ar -ForegroundColor Red
    if ($f.Detail) { Write-Host $f.Detail }
    Write-Host ('Log: ' + $script:LogFile)
    return $f.ExitCode
}

function Stop-OrVipSystem {
    param([switch]$StopDatabase)
    $config = Get-OrVipConfig
    $result = Stop-OrVipServer $config
    if ($StopDatabase) {
        $cli = Get-OrVipDockerCli
        if ($cli -and $config.composeProject) {
            # "stop" keeps the container and its data volume; "down -v" is never used.
            Invoke-OrVipCommand -FilePath $cli -Arguments @('compose', '-p', [string]$config.composeProject, 'stop', 'db') -LogName 'docker' -TimeoutSec 120 | Out-Null
        }
    }
    return $result
}

Export-ModuleMember -Function *-OrVip*, Throw-OrVip, Resolve-OrVipFailure, Initialize-OrVip, Protect-OrVipSecret
