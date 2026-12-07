#Requires -Version 5.1
# Unit tests for the OR VIP Windows launcher module (Pester 5). Run on Windows:
#   Invoke-Pester scripts\windows\tests\OrVip.Tests.ps1 -Output Detailed

BeforeAll {
    Import-Module (Join-Path $PSScriptRoot '..\OrVip.psm1') -Force -DisableNameChecking
    Initialize-OrVip -LogName 'pester'
}

Describe 'Protect-OrVipSecret' {
    It 'masks the password of a connection string' {
        Protect-OrVipSecret 'x postgresql://ims:S3cret!@localhost:5433/db y' | Should -Be 'x postgresql://ims:****@localhost:5433/db y'
    }
    It 'masks KEY=value secrets' {
        Protect-OrVipSecret 'ADMIN_PASSWORD=abc123 PGPASSWORD="x y" CRON_SECRET: zzz' | Should -Be 'ADMIN_PASSWORD=**** PGPASSWORD=**** CRON_SECRET: ****'
    }
    It 'leaves normal text alone' { Protect-OrVipSecret 'Database schema is up to date' | Should -Be 'Database schema is up to date' }
}

Describe 'ConvertFrom-OrVipDatabaseUrl' {
    It 'parses a full connection string and masks the password' {
        $r = ConvertFrom-OrVipDatabaseUrl 'postgresql://ims:p%40ss@localhost:5433/installation_manager?schema=public'
        $r.Valid | Should -BeTrue
        $r.User | Should -Be 'ims'
        $r.Password | Should -Be 'p@ss'
        $r.Port | Should -Be 5433
        $r.Database | Should -Be 'installation_manager'
        $r.IsLocal | Should -BeTrue
        $r.Masked | Should -Be 'postgresql://ims:****@localhost:5433/installation_manager'
    }
    It 'defaults the port to 5432 and detects remote hosts' {
        $r = ConvertFrom-OrVipDatabaseUrl 'postgres://u:p@db.example.com/erp'
        $r.Port | Should -Be 5432
        $r.IsLocal | Should -BeFalse
    }
    It 'rejects <case>' -TestCases @(
        @{ case = 'an empty value'; url = '' }
        @{ case = 'another database type'; url = 'mysql://u:p@localhost/db' }
        @{ case = 'a bad port'; url = 'postgresql://u:p@localhost:99999/db' }
        @{ case = 'no database name'; url = 'postgresql://u:p@localhost:5432/' }
        @{ case = 'no user'; url = 'postgresql://localhost:5432/db' }
    ) {
        param($case, $url)
        (ConvertFrom-OrVipDatabaseUrl $url).Valid | Should -BeFalse
    }
}

Describe 'Read-OrVipEnvFile' {
    It 'reads quoted, unquoted and commented values' {
        $f = Join-Path $TestDrive '.env'
        Set-Content -LiteralPath $f -Value @('# comment', 'A="one two"', "B='x'", 'C=plain # note', 'export D=4', '', 'BAD LINE') -Encoding ASCII
        $v = Read-OrVipEnvFile $f
        $v['A'] | Should -Be 'one two'
        $v['B'] | Should -Be 'x'
        $v['C'] | Should -Be 'plain'
        $v['D'] | Should -Be '4'
        $v.ContainsKey('BAD LINE') | Should -BeFalse
    }
}

Describe 'Get-OrVipMigrationState' {
    It 'classifies <expected>' -TestCases @(
        @{ expected = 'UpToDate'; code = 0; text = "3 migrations found in prisma/migrations`nDatabase schema is up to date!" }
        @{ expected = 'Pending'; code = 1; text = "Following migration have not yet been applied:`n20261118090100_work_hours_reschedule" }
        @{ expected = 'Auth'; code = 1; text = 'Error: P1000: Authentication failed against database server' }
        @{ expected = 'Missing'; code = 1; text = 'Error: P1003: Database installation_manager does not exist' }
        @{ expected = 'Unreachable'; code = 1; text = "Error: P1001: Can't reach database server at localhost:5433" }
        @{ expected = 'NeedsAttention'; code = 1; text = 'Following migration have failed: 20261118090000_visit_type_removal' }
        @{ expected = 'NeedsAttention'; code = 1; text = 'The migration 2026 was modified after it was applied.' }
        @{ expected = 'Unknown'; code = 1; text = 'something else entirely' }
    ) {
        param($expected, $code, $text)
        Get-OrVipMigrationState $text $code | Should -Be $expected
    }
}

Describe 'Get-OrVipComposeDatabase' {
    It 'reads the bundled database settings from docker-compose.yml' {
        $c = Get-OrVipComposeDatabase
        $c.Exists | Should -BeTrue
        $c.User | Should -Be 'ims'
        $c.Database | Should -Be 'installation_manager'
        $c.Port | Should -Be 5433
        $c.BindAddress | Should -Be '127.0.0.1'
        $c.ContainsKey('Password') | Should -BeFalse
    }
    It 'finds no fixed password in docker-compose.yml' {
        $text = [System.IO.File]::ReadAllText((Join-Path (Get-OrVipRoot) 'docker-compose.yml'))
        $text | Should -Match 'POSTGRES_PASSWORD: \$\{IMS_DB_ADMIN_PASSWORD:-\}'
        $text | Should -Match '"127\.0\.0\.1:\$\{IMS_DB_PORT:-5433\}:5432"'
        $text | Should -Not -Match 'ims_dev_password'
    }
}

Describe 'New-OrVipSecret' {
    It 'returns 40 letters and digits by default' {
        New-OrVipSecret | Should -Match '^[A-Za-z0-9]{40}$'
    }
    It 'never repeats itself' {
        $all = 1..200 | ForEach-Object { New-OrVipSecret }
        ($all | Select-Object -Unique).Count | Should -Be 200
    }
    It 'uses the whole alphabet (no bias towards a few characters)' {
        $chars = (1..100 | ForEach-Object { New-OrVipSecret }) -join ''
        ($chars.ToCharArray() | Select-Object -Unique).Count | Should -Be 62
    }
    It 'refuses lengths that would be too weak' {
        { New-OrVipSecret -Length 16 } | Should -Throw
    }
}

Describe 'Protect-OrVipSecret (database roles)' {
    It 'masks password verifiers and the new secret variables' {
        $t = Protect-OrVipSecret "psql -c `"ALTER ROLE ims PASSWORD 'SCRAM-SHA-256`$4096:abc=`$def=:ghi='`" IMS_DB_ADMIN_PASSWORD=x ORVIP_DB_APP_PASSWORD=y"
        $t | Should -Not -Match 'abc='
        $t | Should -Match 'SCRAM-SHA-256\$\*\*\*\*'
        $t | Should -Match 'IMS_DB_ADMIN_PASSWORD=\*\*\*\*'
        $t | Should -Match 'ORVIP_DB_APP_PASSWORD=\*\*\*\*'
    }
    It 'masks the arguments in the header of command logs' {
        Invoke-OrVipCommand -FilePath (Join-Path $env:SystemRoot 'System32\cmd.exe') -Arguments @('/d', '/c', 'echo', 'postgresql://ims:TopSecret1@localhost:5433/db') -LogName 'pester-mask' | Out-Null
        $log = [System.IO.File]::ReadAllText((Join-Path (Get-OrVipLogDir) 'pester-mask.log'))
        $log | Should -Not -Match 'TopSecret1'
    }
}

Describe 'Private files' {
    It 'are readable by the current Windows user only, without inherited permissions' {
        $f = Join-Path $TestDrive 'private.txt'
        Write-OrVipPrivateFile $f 'secret'
        [System.IO.File]::ReadAllText($f) | Should -Be 'secret'
        $acl = Get-Acl -LiteralPath $f
        $acl.AreAccessRulesProtected | Should -BeTrue
        $me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
        @($acl.Access).Count | Should -Be 1
        $acl.Access[0].IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]) | Should -Be $me
    }
}

Describe 'Get-OrVipDatabaseSecrets' {
    BeforeEach {
        $dir = Join-Path $TestDrive ('secrets-' + [guid]::NewGuid().ToString('N'))
        InModuleScope OrVip -Parameters @{ dir = $dir } {
            param($dir)
            $script:SecretsDir = $dir
            $script:DatabaseSecretsFile = Join-Path $dir 'database.json'
        }
        $file = Join-Path $dir 'database.json'
    }
    AfterAll {
        InModuleScope OrVip {
            $script:SecretsDir = Join-Path $script:StateDir 'secrets'
            $script:DatabaseSecretsFile = Join-Path $script:SecretsDir 'database.json'
        }
    }
    It 'generates a strong password once, saves it privately and reuses it on later starts' {
        $first = Get-OrVipDatabaseSecrets
        $first.Created | Should -BeTrue
        $first.AdminPassword | Should -Match '^[A-Za-z0-9]{40}$'
        (Get-Acl -LiteralPath $file).AreAccessRulesProtected | Should -BeTrue
        $again = Get-OrVipDatabaseSecrets
        $again.Created | Should -BeFalse
        $again.AdminPassword | Should -Be $first.AdminPassword
    }
    It 'gives separate installations different passwords' {
        $a = (Get-OrVipDatabaseSecrets).AdminPassword
        Remove-Item -LiteralPath $file -Force
        $b = (Get-OrVipDatabaseSecrets).AdminPassword
        $a | Should -Not -Be $b
    }
    It 'fails safely when no secure password can be generated (nothing saved, no fallback)' {
        { Get-OrVipDatabaseSecrets -NewSecret { throw 'generator unavailable' } } | Should -Throw
        Test-Path -LiteralPath $file | Should -BeFalse
        { Get-OrVipDatabaseSecrets -NewSecret { 'weak' } } | Should -Throw
        Test-Path -LiteralPath $file | Should -BeFalse
    }
    It 'sets an unreadable file aside and generates a new password' {
        $null = Get-OrVipDatabaseSecrets
        [System.IO.File]::WriteAllText($file, '{ not json')
        $r = Get-OrVipDatabaseSecrets
        $r.Created | Should -BeTrue
        @(Get-ChildItem -LiteralPath (Split-Path $file) -Filter 'database.json.unreadable-*').Count | Should -Be 1
    }
}

Describe 'Set-OrVipEnvDatabaseUrl' {
    It 'replaces DATABASE_URL only, drops a TEST_DATABASE_URL of the administrator role and keeps a private backup' {
        $f = Join-Path $TestDrive '.env'
        [System.IO.File]::WriteAllText($f, ("# app`r`nDATABASE_URL=`"postgresql://ims:old@localhost:5433/installation_manager?schema=public`"`r`nTEST_DATABASE_URL=`"postgresql://ims:old@localhost:5433/installation_manager_test`"`r`nAPP_URL=`"http://localhost:3000`"`r`n"))
        $url = New-OrVipDatabaseUrl 'ims_app' 'NewPassword1234567890123456789012' @{ Host = 'localhost'; Port = 5433; Database = 'installation_manager' }
        $backup = Set-OrVipEnvDatabaseUrl $url 'ims' $f
        $v = Read-OrVipEnvFile $f
        $v['DATABASE_URL'] | Should -Be $url
        $v.ContainsKey('TEST_DATABASE_URL') | Should -BeFalse
        $v['APP_URL'] | Should -Be 'http://localhost:3000'
        (Get-Content -LiteralPath $f -Raw) | Should -Match '# app'
        (Read-OrVipEnvFile $backup)['DATABASE_URL'] | Should -Match '^postgresql://ims:old@'
        (Get-Acl -LiteralPath $backup).AreAccessRulesProtected | Should -BeTrue
        (Get-Acl -LiteralPath $f).AreAccessRulesProtected | Should -BeTrue
    }
    It 'builds connection strings with encoded credentials' {
        New-OrVipDatabaseUrl 'ims_app' 'a@b' @{ Host = 'localhost'; Port = 5433; Database = 'installation_manager' } | Should -Be 'postgresql://ims_app:a%40b@localhost:5433/installation_manager?schema=public'
    }
}

Describe 'Atomic private writes (review finding R-2)' {
    BeforeAll {
        $script:temps = { @(Get-ChildItem -LiteralPath $script:dir -Filter '*.orvip-*.tmp' -Force) }
    }
    BeforeEach {
        $script:dir = Join-Path $TestDrive ([guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $script:dir | Out-Null
        $script:envFile = Join-Path $script:dir '.env'
        $script:oldText = "# app`r`nDATABASE_URL=`"postgresql://ims:old@localhost:5433/installation_manager?schema=public`"`r`n"
        [System.IO.File]::WriteAllText($script:envFile, $script:oldText)
        $script:url = New-OrVipDatabaseUrl 'ims_app' 'NewPassword1234567890123456789012' @{ Host = 'localhost'; Port = 5433; Database = 'installation_manager' }
    }

    It 'replaces the file in one rename, leaves no temporary file and keeps it private' {
        Write-OrVipPrivateFile $script:envFile 'NEW=1'
        [System.IO.File]::ReadAllText($script:envFile) | Should -Be 'NEW=1'
        (& $script:temps).Count | Should -Be 0
        (Get-Acl -LiteralPath $script:envFile).AreAccessRulesProtected | Should -BeTrue
    }
    It 'creates a missing file the same way' {
        $f = Join-Path $script:dir 'new.json'
        Write-OrVipPrivateFile $f '{}'
        [System.IO.File]::ReadAllText($f) | Should -Be '{}'
        (& $script:temps).Count | Should -Be 0
    }
    It 'keeps the existing file when validation fails, and removes the temporary file' {
        { Write-OrVipPrivateFile $script:envFile 'BROKEN' -Validate { param($p) $false } } | Should -Throw '*did not pass validation*'
        [System.IO.File]::ReadAllText($script:envFile) | Should -Be $script:oldText
        (& $script:temps).Count | Should -Be 0
    }
    It 'keeps the existing file when the rename fails (for example a read-only or locked .env)' {
        Mock -ModuleName OrVip Move-OrVipFileReplacing { throw (New-Object System.IO.IOException 'The process cannot access the file') }
        { Write-OrVipPrivateFile $script:envFile 'NEW=1' } | Should -Throw '*cannot access*'
        [System.IO.File]::ReadAllText($script:envFile) | Should -Be $script:oldText
        (& $script:temps).Count | Should -Be 0
    }
    It 'keeps the existing file when the permissions cannot be set, before any secret is written' {
        Mock -ModuleName OrVip Set-OrVipPrivateAccess { throw (New-Object System.UnauthorizedAccessException 'Attempted to perform an unauthorized operation.') }
        { Write-OrVipPrivateFile $script:envFile 'SECRET=abc' } | Should -Throw '*unauthorized*'
        [System.IO.File]::ReadAllText($script:envFile) | Should -Be $script:oldText
        (& $script:temps).Count | Should -Be 0
    }
    It 'never puts the content in an error message or the temporary file name' {
        Mock -ModuleName OrVip Move-OrVipFileReplacing { throw (New-Object System.IO.IOException ('rename failed: ' + $Source)) }
        $err = $null
        try { Write-OrVipPrivateFile $script:envFile 'PASSWORD=TopSecretValue123' } catch { $err = $_.Exception.Message }
        $err | Should -Not -BeNullOrEmpty
        $err | Should -Not -Match 'TopSecretValue123'
        $err | Should -Match '\.env\.orvip-[0-9a-f]{32}\.tmp'
    }
    It 'removes leftover temporary files of an interrupted write, but not a fresh one in use' {
        $old = Join-Path $script:dir ('.env.orvip-{0}.tmp' -f ([guid]::NewGuid().ToString('N')))
        $fresh = Join-Path $script:dir ('.env.orvip-{0}.tmp' -f ([guid]::NewGuid().ToString('N')))
        [System.IO.File]::WriteAllText($old, 'DATABASE_URL=leftover'); (Get-Item $old).LastWriteTime = (Get-Date).AddHours(-1)
        [System.IO.File]::WriteAllText($fresh, 'DATABASE_URL=inuse')
        Write-OrVipPrivateFile $script:envFile 'NEW=1'
        Test-Path -LiteralPath $old | Should -BeFalse
        Test-Path -LiteralPath $fresh | Should -BeTrue
    }
    It 'Set-OrVipEnvDatabaseUrl: keeps an exact private backup, also when a backup already exists' {
        $existing = Join-Path $script:dir '.env.backup-20200101-000000'
        [System.IO.File]::WriteAllText($existing, 'OLDER=1')
        $backup = Set-OrVipEnvDatabaseUrl $script:url 'ims' $script:envFile
        [System.IO.File]::ReadAllText($backup) | Should -Be $script:oldText
        [System.IO.File]::ReadAllText($existing) | Should -Be 'OLDER=1'
        (Get-Acl -LiteralPath $backup).AreAccessRulesProtected | Should -BeTrue
        (Read-OrVipEnvFile $script:envFile)['DATABASE_URL'] | Should -Be $script:url
    }
    It 'Set-OrVipEnvDatabaseUrl: a missing .env is reported, not created from nothing' {
        Remove-Item -LiteralPath $script:envFile
        { Set-OrVipEnvDatabaseUrl $script:url 'ims' $script:envFile } | Should -Throw
        Test-Path -LiteralPath $script:envFile | Should -BeFalse
    }
    It 'Set-OrVipEnvDatabaseUrl: a malformed .env (no DATABASE_URL, stray lines) keeps its lines and gets one' {
        [System.IO.File]::WriteAllText($script:envFile, "garbage line`r`n=nokey`r`nAPP_URL=http://localhost:3000`r`n")
        Set-OrVipEnvDatabaseUrl $script:url 'ims' $script:envFile | Out-Null
        $text = [System.IO.File]::ReadAllText($script:envFile)
        $text | Should -Match 'garbage line'
        $text | Should -Match '=nokey'
        (Read-OrVipEnvFile $script:envFile)['DATABASE_URL'] | Should -Be $script:url
    }
}

Describe 'Missing .env: reported, never restored (review blocker B1)' {
    BeforeAll {
        # A snapshot of a folder: every file's name and content hash.
        $script:snapshot = { param($d) @(Get-ChildItem -LiteralPath $d -Force -File | Sort-Object Name | ForEach-Object { $_.Name + '=' + (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash }) -join ';' }
        $script:bootstrapBackup = "DATABASE_URL=`"postgresql://ims:ims_dev_password@localhost:5433/installation_manager?schema=public`"`r`n"
    }
    BeforeEach {
        $script:root = Join-Path $TestDrive ('root-' + [guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $script:root | Out-Null
        InModuleScope OrVip -Parameters @{ root = $script:root } {
            param($root)
            $script:SavedRoot = $script:Root
            $script:SavedSecretsDir = $script:SecretsDir
            $script:Root = $root
            $script:SecretsDir = Join-Path $root '.orvip\secrets'
        }
        $script:envFile = Join-Path $script:root '.env'
        # Backups as setup and the upgrade leave them: the newest is the pre-upgrade file with the
        # bootstrap (administrator) role "ims".
        [System.IO.File]::WriteAllText((Join-Path $script:root '.env.backup-20250101-000000'), "DATABASE_URL=`"postgresql://ims_app:older@localhost:5433/installation_manager?schema=public`"`r`n")
        [System.IO.File]::WriteAllText((Join-Path $script:root '.env.backup-20260101-000000'), $script:bootstrapBackup)
    }
    AfterEach {
        InModuleScope OrVip {
            $script:Root = $script:SavedRoot
            $script:SecretsDir = $script:SavedSecretsDir
        }
    }

    It 'does not restore any backup, and fails with an actionable message naming the folder and the backups' {
        $before = & $script:snapshot $script:root
        $failure = $null
        try { Test-OrVipEnvironment | Out-Null } catch { $failure = Resolve-OrVipFailure $_ }
        $failure | Should -Not -BeNullOrEmpty
        $failure.Key | Should -Be 'error.envMissingBackups'
        $failure.Text.en | Should -Match "Run 'Setup OR VIP'"
        $failure.Text.en | Should -Match ([regex]::Escape($script:root))
        $failure.Text.en | Should -Match '\.env\.backup-20260101-000000, \.env\.backup-20250101-000000'
        $failure.Text.en | Should -Match 'not restored automatically'
        $failure.Text.ar | Should -Match '[\u0600-\u06FF]'
        $failure.Text.en | Should -Not -Match 'ims_dev_password'
        Test-Path -LiteralPath $script:envFile | Should -BeFalse
        & $script:snapshot $script:root | Should -Be $before
    }
    It 'never activates the backup that holds the bootstrap ims credentials: no start-up step brings it back' {
        { Test-OrVipEnvironment } | Should -Throw
        Clear-OrVipInterruptedWrites -EnvPath $script:envFile | Should -Be 0
        Test-Path -LiteralPath $script:envFile | Should -BeFalse
        [System.IO.File]::ReadAllText((Join-Path $script:root '.env.backup-20260101-000000')) | Should -Be $script:bootstrapBackup
    }
    It 'without any backup, asks for setup' {
        Get-ChildItem -LiteralPath $script:root -Filter '.env.backup-*' -Force | Remove-Item -Force
        $failure = $null
        try { Test-OrVipEnvironment | Out-Null } catch { $failure = Resolve-OrVipFailure $_ }
        $failure.Key | Should -Be 'error.envMissing'
        Test-Path -LiteralPath $script:envFile | Should -BeFalse
    }
    It 'the prerequisite check (Test-OrVipEnvironment) changes nothing, not even leftover temporary files' {
        [System.IO.File]::WriteAllText($script:envFile, "DATABASE_URL=`"postgresql://ims_app:current@localhost:5433/installation_manager?schema=public`"`r`n")
        $stale = Join-Path $script:root ('.env.orvip-{0}.tmp' -f ([guid]::NewGuid().ToString('N')))
        [System.IO.File]::WriteAllText($stale, 'DATABASE_URL=leftover'); (Get-Item -LiteralPath $stale).LastWriteTime = (Get-Date).AddHours(-1)
        $before = & $script:snapshot $script:root
        (Test-OrVipEnvironment).Db.User | Should -Be 'ims_app'
        & $script:snapshot $script:root | Should -Be $before
    }
    It 'Clear-OrVipInterruptedWrites (start, under the lock) only removes leftover temporary files' {
        [System.IO.File]::WriteAllText($script:envFile, 'DATABASE_URL=current')
        $stale = Join-Path $script:root ('.env.orvip-{0}.tmp' -f ([guid]::NewGuid().ToString('N')))
        [System.IO.File]::WriteAllText($stale, 'DATABASE_URL=leftover'); (Get-Item -LiteralPath $stale).LastWriteTime = (Get-Date).AddHours(-1)
        Clear-OrVipInterruptedWrites -EnvPath $script:envFile | Should -Be 1
        Test-Path -LiteralPath $stale | Should -BeFalse
        [System.IO.File]::ReadAllText($script:envFile) | Should -Be 'DATABASE_URL=current'
        @(Get-ChildItem -LiteralPath $script:root -Filter '.env.backup-*' -Force).Count | Should -Be 2
    }
    It 'cleans up temporary files at exactly two places: each start (under the lock) and each private write (its own file only)' {
        $module = Join-Path $PSScriptRoot '..\OrVip.psm1'
        $ast = [System.Management.Automation.Language.Parser]::ParseFile($module, [ref]$null, [ref]$null)
        $commands = @($ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.CommandAst] }, $true))
        $callsOf = { param($name) @($commands | Where-Object { $_.GetCommandName() -eq $name }) }
        $functionOf = { param($node) $f = $node.Parent; while ($f -and -not ($f -is [System.Management.Automation.Language.FunctionDefinitionAst])) { $f = $f.Parent }; $f }
        # The start-up sweep: only in Start-OrVipSystem, after it takes the launcher lock.
        $sweep = & $callsOf 'Clear-OrVipInterruptedWrites'
        $sweep.Count | Should -Be 1
        $start = & $functionOf $sweep[0]
        $start.Name | Should -Be 'Start-OrVipSystem'
        $lock = @($start.FindAll({ param($n) $n -is [System.Management.Automation.Language.CommandAst] -and $n.GetCommandName() -eq 'Enter-OrVipLock' }, $true))
        $lock.Count | Should -Be 1
        $lock[0].Extent.StartOffset | Should -BeLessThan $sweep[0].Extent.StartOffset
        # Every removal goes through Remove-OrVipStaleTempFiles, called from these two functions only.
        $removals = & $callsOf 'Remove-OrVipStaleTempFiles'
        (@($removals | ForEach-Object { (& $functionOf $_).Name } | Sort-Object -Unique) -join ',') | Should -Be 'Clear-OrVipInterruptedWrites,Write-OrVipPrivateFile'
        # The write path only sweeps the file it is writing (setup runs it outside the lock).
        $writeSweep = @($removals | Where-Object { (& $functionOf $_).Name -eq 'Write-OrVipPrivateFile' })
        $writeSweep.Count | Should -Be 1
        $writeSweep[0].Extent.Text | Should -Match '-Name \$leaf'
        foreach ($ps1 in Get-ChildItem -LiteralPath (Join-Path $PSScriptRoot '..') -Filter '*.ps1') {
            (Get-Content -LiteralPath $ps1.FullName -Raw) | Should -Not -Match 'Clear-OrVipInterruptedWrites' -Because $ps1.Name
        }
        (Get-Content -LiteralPath (Join-Path $PSScriptRoot '..\check-prerequisites.ps1') -Raw) | Should -Not -Match 'Write-OrVipPrivateFile|Copy-OrVipPrivateFile|Set-OrVipEnvDatabaseUrl|Remove-OrVipStaleTempFiles'
    }
}

Describe 'Backups (P0)' {
    BeforeEach {
        $script:root = Join-Path $TestDrive ('or vip ' + [guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $script:root | Out-Null
        InModuleScope OrVip -Parameters @{ root = $script:root } {
            param($root)
            $script:SavedRoot = $script:Root
            $script:SavedBackupDir = $script:BackupDir
            $script:Root = $root
            $script:BackupDir = Join-Path $root '.orvip\backups'
        }
        $script:backups = Join-Path $script:root '.orvip\backups'
        $script:node = @{ Node = 'C:\node\node.exe' }
        $script:okOutput = "BACKUP=ok id=20261130-023000-manual files=2 deleted=0`r`n"
    }
    AfterEach {
        InModuleScope OrVip {
            $script:Root = $script:SavedRoot
            $script:BackupDir = $script:SavedBackupDir
        }
        Remove-Item Env:ORVIP_ALLOW_UPDATE_WITHOUT_BACKUP -ErrorAction SilentlyContinue
    }

    It 'finds the uploads folder the application uses (default, relative, absolute, with spaces)' {
        Get-OrVipUploadDir @{} | Should -Be (Join-Path $script:root 'storage\uploads')
        Get-OrVipUploadDir @{ UPLOAD_DIR = 'data\my uploads' } | Should -Be (Join-Path $script:root 'data\my uploads')
        Get-OrVipUploadDir @{ UPLOAD_DIR = 'D:\OR VIP files' } | Should -Be 'D:\OR VIP files'
    }
    It 'reads the program commit from .git without git, and returns nothing when unknown' {
        Get-OrVipAppCommit | Should -Be ''
        New-Item -ItemType Directory -Path (Join-Path $script:root '.git\refs\heads') -Force | Out-Null
        [System.IO.File]::WriteAllText((Join-Path $script:root '.git\HEAD'), "ref: refs/heads/main`n")
        [System.IO.File]::WriteAllText((Join-Path $script:root '.git\refs\heads\main'), ('a' * 40) + "`n")
        Get-OrVipAppCommit | Should -Be ('a' * 40)
    }
    It 'makes the backup folder private (inheritance off, only the current user)' {
        Initialize-OrVipBackupDir
        $acl = Get-Acl -LiteralPath $script:backups
        $acl.AreAccessRulesProtected | Should -BeTrue
        $me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
        @($acl.Access | Where-Object { $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]) -ne $me }).Count | Should -Be 0
    }
    It 'Invoke-OrVipBackup can be called: no parameter collides with a common parameter or its alias (-Db is -Debug)' {
        $cmd = Get-Command -Module OrVip Invoke-OrVipBackup
        { $cmd.Parameters } | Should -Not -Throw
        $cmd.Parameters.Keys | Should -Contain 'Database'
        $cmd.Parameters.Keys | Should -Not -Contain 'Db'
        Mock -ModuleName OrVip Find-OrVipTool { 'C:\pg\bin\' + $Name }
        Mock -ModuleName OrVip Invoke-OrVipCommand { @{ ExitCode = 0; Output = "BACKUP=ok id=20261130-023000-manual files=0 deleted=0`r`n" } }
        Invoke-OrVipBackup -Node $script:node -Mode 'external' -Database @{ Url = 'postgresql://u:p@localhost/db' } | Should -Be '20261130-023000-manual'
        # The pre-update path passes the database positionally through Backup-OrVipDatabase.
        Backup-OrVipDatabase 'external' '' '' @{ Url = 'postgresql://u:p@localhost/db' } $script:node | Should -Be '20261130-023000-manual'
        Should -Invoke -ModuleName OrVip Invoke-OrVipCommand -Times 2 -ParameterFilter { $Environment.ORVIP_BACKUP_DB_URL -eq 'postgresql://u:p@localhost/db' }
    }
    It 'every function of the module can be bound (no parameter collides with a common parameter alias)' {
        $broken = @()
        foreach ($c in Get-Command -Module OrVip) {
            try { $null = $c.Parameters } catch { $broken += ('{0}: {1}' -f $c.Name, $_.Exception.Message) }
        }
        $broken | Should -BeNullOrEmpty
    }
    It 'refuses to back up when the folder cannot be made private' {
        Mock -ModuleName OrVip Set-OrVipPrivateAccess { throw (New-Object System.UnauthorizedAccessException 'Attempted to perform an unauthorized operation.') }
        Mock -ModuleName OrVip Invoke-OrVipCommand { throw 'must not run' }
        Mock -ModuleName OrVip Find-OrVipTool { 'C:\pg\bin\' + $Name }
        $f = $null
        try { Invoke-OrVipBackup -Node $script:node -Mode 'external' -Database @{ Url = 'postgresql://u:p@localhost/db' } } catch { $f = Resolve-OrVipFailure $_ }
        $f.Key | Should -Be 'error.backupPermissions'
        Should -Invoke -ModuleName OrVip Invoke-OrVipCommand -Times 0
    }
    It 'external database: refuses without pg_dump.exe / pg_restore.exe, never runs anything' {
        Mock -ModuleName OrVip Find-OrVipTool { if ($Name -eq 'pg_dump.exe') { 'C:\pg\bin\pg_dump.exe' } else { $null } }
        Mock -ModuleName OrVip Invoke-OrVipCommand { throw 'must not run' }
        $f = $null
        try { Invoke-OrVipBackup -Node $script:node -Mode 'external' -Database @{ Url = 'postgresql://u:p@localhost/db' } } catch { $f = Resolve-OrVipFailure $_ }
        $f.Key | Should -Be 'error.backupToolMissing'
        Should -Invoke -ModuleName OrVip Invoke-OrVipCommand -Times 0
    }
    It 'passes the configuration to scripts/backup.ts through the environment only, and returns the generation id' {
        $script:seen = $null
        Mock -ModuleName OrVip Invoke-OrVipCommand { $script:seen = @{ Args = $Arguments; Env = $Environment }; @{ ExitCode = 0; Output = "BACKUP=ok id=20261130-023000-before-migrate files=0 deleted=0`r`nWARNING=The uploads folder does not exist yet; no files were backed up.`r`n" } }
        $id = Invoke-OrVipBackup -Node $script:node -Mode 'docker' -DockerCli 'C:\Program Files\Docker\docker.exe' -Project 'or vip' -Reason 'before-migrate' -MigrationUrl 'postgresql://ims:Secret1234567890Secret1234567890@localhost:5433/installation_manager'
        $id | Should -Be '20261130-023000-before-migrate'
        ($script:seen.Args -join ' ') | Should -Not -Match 'Secret1234567890'
        $script:seen.Args[1] | Should -Be 'scripts/backup.ts'
        $script:seen.Args[2] | Should -Be 'run'
        $script:seen.Env.ORVIP_BACKUP_MODE | Should -Be 'docker'
        $script:seen.Env.ORVIP_BACKUP_COMPOSE_PROJECT | Should -Be 'or vip'
        $script:seen.Env.ORVIP_BACKUP_REASON | Should -Be 'before-migrate'
        $script:seen.Env.ORVIP_BACKUP_ROOT | Should -Be $script:backups
        (Get-OrVipWarnings) -join ' ' | Should -Match 'uploads folder does not exist'
    }
    It 'never treats a failed or unclear result as a backup' {
        Mock -ModuleName OrVip Find-OrVipTool { 'C:\pg\bin\' + $Name }
        foreach ($case in @(@{ ExitCode = 1; Output = 'BACKUP=failed' }, @{ ExitCode = 0; Output = '' }, @{ ExitCode = 1; Output = 'BACKUP=ok id=20261130-023000-manual' })) {
            $script:case = $case
            Mock -ModuleName OrVip Invoke-OrVipCommand { $script:case }
            $f = $null
            try { Invoke-OrVipBackup -Node $script:node -Mode 'external' -Database @{ Url = 'postgresql://u:p@localhost/db' } } catch { $f = Resolve-OrVipFailure $_ }
            $f.Key | Should -Be 'error.backupFailed'
        }
        Mock -ModuleName OrVip Invoke-OrVipCommand { @{ ExitCode = 3; Output = 'BACKUP=busy' } }
        $f = $null
        try { Invoke-OrVipBackup -Node $script:node -Mode 'external' -Database @{ Url = 'postgresql://u:p@localhost/db' } } catch { $f = Resolve-OrVipFailure $_ }
        $f.Key | Should -Be 'error.backupBusy'
    }
    It 'blocks the database update when the backup fails; only the exact opt-in lets it run, with a warning' {
        Mock -ModuleName OrVip Invoke-OrVipPrisma { if ($Arguments[1] -eq 'status') { @{ ExitCode = 1; Output = 'Following migration have not yet been applied: 20261127090000_x' } } else { @{ ExitCode = 0; Output = 'applied' } } }
        Mock -ModuleName OrVip Read-OrVipEnvFile { @{} }
        Mock -ModuleName OrVip Backup-OrVipDatabase { Throw-OrVip 'error.backupFailed' 'Migrations' }
        $db = @{ Url = 'postgresql://u:p@db.example.com/db'; Host = 'db.example.com'; Port = 5432 }
        foreach ($phrase in @($null, 'yes', 'i-accept-updating-without-a-backup')) {
            if ($phrase) { $env:ORVIP_ALLOW_UPDATE_WITHOUT_BACKUP = $phrase } else { Remove-Item Env:ORVIP_ALLOW_UPDATE_WITHOUT_BACKUP -ErrorAction SilentlyContinue }
            $f = $null
            try { Update-OrVipDatabase $script:node 'external' '' '' $db | Out-Null } catch { $f = Resolve-OrVipFailure $_ }
            $f.Key | Should -Be 'error.backupFailed'
        }
        Should -Invoke -ModuleName OrVip Invoke-OrVipPrisma -Times 0 -ParameterFilter { $Arguments[1] -eq 'deploy' }
        $env:ORVIP_ALLOW_UPDATE_WITHOUT_BACKUP = 'I-ACCEPT-UPDATING-WITHOUT-A-BACKUP'
        Update-OrVipDatabase $script:node 'external' '' '' $db | Should -Be 'migrated'
        Should -Invoke -ModuleName OrVip Invoke-OrVipPrisma -Times 1 -ParameterFilter { $Arguments[1] -eq 'deploy' }
        (Get-OrVipWarnings) -join ' ' | Should -Match 'WITHOUT a backup'
    }
    It 'no backup failure lets the update run: <Name>' -ForEach @(
        @{ Name = 'the backup command throws'; Kind = 'command'; Run = { throw 'node.exe crashed' }; Key = 'error.unexpected' }
        @{ Name = 'the backup reports failure'; Kind = 'command'; Run = { @{ ExitCode = 1; Output = "BACKUP=failed`r`nThe backup failed." } }; Key = 'error.backupFailed' }
        @{ Name = 'pg_dump exits non-zero'; Kind = 'command'; Run = { @{ ExitCode = 1; Output = "BACKUP=failed`r`npg_dump failed (exit code 1): connection refused" } }; Key = 'error.backupFailed' }
        @{ Name = 'the dump fails verification'; Kind = 'command'; Run = { @{ ExitCode = 1; Output = "BACKUP=failed`r`npg_restore could not read the whole dump" } }; Key = 'error.backupFailed' }
        @{ Name = 'exit code 0 without a result'; Kind = 'command'; Run = { @{ ExitCode = 0; Output = '' } }; Key = 'error.backupFailed' }
        @{ Name = 'the backup timed out'; Kind = 'command'; Run = { @{ ExitCode = -1; Output = 'BACKUP=ok id=20261130-023000-before-migrate'; TimedOut = $true } }; Key = 'error.backupFailed' }
        @{ Name = 'another backup is running'; Kind = 'command'; Run = { @{ ExitCode = 3; Output = 'BACKUP=busy' } }; Key = 'error.backupBusy' }
        @{ Name = 'the backup folder cannot be written'; Kind = 'folder'; Key = 'error.backupPermissions' }
        @{ Name = 'pg_dump.exe is missing'; Kind = 'tools'; Key = 'error.backupToolMissing' }
    ) {
        # The real Update-OrVipDatabase -> Backup-OrVipDatabase -> Invoke-OrVipBackup path; only the
        # outside world (Prisma, the backup process, tools, permissions) is replaced.
        InModuleScope OrVip { $script:Warnings.Clear() }
        $script:kind = $Kind
        Mock -ModuleName OrVip Invoke-OrVipPrisma { if ($Arguments[1] -eq 'status') { @{ ExitCode = 1; Output = 'Following migration have not yet been applied: 20261127090000_x' } } else { @{ ExitCode = 0; Output = 'applied' } } }
        Mock -ModuleName OrVip Read-OrVipEnvFile { @{} }
        Mock -ModuleName OrVip Find-OrVipTool { if ($script:kind -eq 'tools') { $null } else { 'C:\pg\bin\' + $Name } }
        if ($Kind -eq 'folder') {
            Mock -ModuleName OrVip Set-OrVipPrivateAccess { throw (New-Object System.UnauthorizedAccessException 'Access to the path is denied.') }
            Mock -ModuleName OrVip Invoke-OrVipCommand { throw 'must not run' }
        } elseif ($Kind -eq 'tools') {
            Mock -ModuleName OrVip Invoke-OrVipCommand { throw 'must not run' }
        } else {
            Mock -ModuleName OrVip Invoke-OrVipCommand $Run
        }
        $db = @{ Url = 'postgresql://u:p@db.example.com/db'; Host = 'db.example.com'; Port = 5432 }
        # None of these values is the exact opt-in, including stale or slightly different ones.
        foreach ($phrase in @($null, '', 'yes', 'true', '1', 'i-accept-updating-without-a-backup', 'I-Accept-Updating-Without-A-Backup', ' I-ACCEPT-UPDATING-WITHOUT-A-BACKUP', 'I-ACCEPT-UPDATING-WITHOUT-A-BACKUP ', 'I-ACCEPT-UPDATING-WITHOUT-A-BACKUP-2')) {
            if ($null -eq $phrase) { Remove-Item Env:ORVIP_ALLOW_UPDATE_WITHOUT_BACKUP -ErrorAction SilentlyContinue } else { $env:ORVIP_ALLOW_UPDATE_WITHOUT_BACKUP = $phrase }
            $f = $null
            $result = $null
            try { $result = Update-OrVipDatabase $script:node 'external' '' '' $db } catch { $f = Resolve-OrVipFailure $_ }
            $result | Should -BeNullOrEmpty -Because "the update must not report success (opt-in value: '$phrase')"
            $f | Should -Not -BeNullOrEmpty -Because "a failed backup must stop the update (opt-in value: '$phrase')"
            $f.Key | Should -Be $Key -Because "the error must say why (opt-in value: '$phrase')"
        }
        Should -Invoke -ModuleName OrVip Invoke-OrVipPrisma -Times 0 -ParameterFilter { $Arguments[1] -eq 'deploy' }
        (Get-OrVipWarnings) -join ' ' | Should -Not -Match 'WITHOUT a backup'
    }
    It 'schedules one task per folder, replaces it in place when run again, and checks that Windows has it' {
        $name = InModuleScope OrVip { Get-OrVipBackupTaskName }
        $name | Should -Match '^OR VIP daily backup [0-9A-F]{12}$'
        $script:registered = @()
        # New-ScheduledTaskAction / -Trigger / -SettingsSet / -Principal are NOT mocked: they only build
        # objects (nothing is registered), and their real CIM objects are what Register-ScheduledTask's
        # typed parameters accept on Windows PowerShell 5.1. Mocks returning strings or PSCustomObjects
        # failed parameter binding on the Windows runner. Only the calls that change Windows are mocked.
        Mock -ModuleName OrVip Register-ScheduledTask { $script:registered += [pscustomobject]@{ Name = $TaskName; Force = [bool]$Force; Action = $Action } }
        Mock -ModuleName OrVip Get-ScheduledTask { [pscustomobject]@{ TaskName = $TaskName; Actions = @($script:registered[-1].Action) } }
        Register-OrVipBackupTask | Should -Be $name
        Register-OrVipBackupTask -At '01:15' | Should -Be $name
        $script:registered.Count | Should -Be 2
        @($script:registered | Where-Object { -not $_.Force }).Count | Should -Be 0
        @($script:registered.Name | Sort-Object -Unique).Count | Should -Be 1
        $script:registered[0].Action.Arguments | Should -Match '-File ".+\\backup-or-vip\.ps1" -Scheduled$'
        $script:registered[0].Action.WorkingDirectory | Should -Be $script:root
        # A task that cannot be found afterwards is an error, not a success.
        Mock -ModuleName OrVip Get-ScheduledTask { $null }
        $f = $null
        try { Register-OrVipBackupTask | Out-Null } catch { $f = Resolve-OrVipFailure $_ }
        $f.Key | Should -Be 'error.backupSchedule'
        Mock -ModuleName OrVip Register-ScheduledTask { throw 'Access is denied.' }
        $f = $null
        try { Register-OrVipBackupTask | Out-Null } catch { $f = Resolve-OrVipFailure $_ }
        $f.Key | Should -Be 'error.backupSchedule'
    }
    It 'registers a real task in Windows Task Scheduler, replaces it in place, and it reads back as configured' -Skip:($env:ORVIP_TEST_REAL_TASK_SCHEDULER -ne '1') {
        # Only where the CI workflow asks for it (ORVIP_TEST_REAL_TASK_SCHEDULER=1): this registers a
        # real task for the current user, named after this test's temporary folder, and removes it.
        $name = InModuleScope OrVip { Get-OrVipBackupTaskName }
        try {
            Register-OrVipBackupTask -At '03:17' | Should -Be $name
            Register-OrVipBackupTask -At '03:18' | Should -Be $name
            $t = @(Get-ScheduledTask -TaskName $name)
            $t.Count | Should -Be 1
            @($t[0].Actions).Count | Should -Be 1
            $t[0].Actions[0].Execute | Should -Match 'WindowsPowerShell\\v1\.0\\powershell\.exe$'
            $t[0].Actions[0].Arguments | Should -Match '-File ".+\\backup-or-vip\.ps1" -Scheduled$'
            $t[0].Actions[0].WorkingDirectory | Should -Be $script:root
            [string]$t[0].Settings.MultipleInstances | Should -Be 'IgnoreNew'
            $t[0].Settings.StartWhenAvailable | Should -BeTrue
            $t[0].Settings.ExecutionTimeLimit | Should -Be 'PT3H'
            [string]$t[0].Principal.LogonType | Should -Be 'Interactive'
            [string]$t[0].Principal.RunLevel | Should -Be 'Limited'
            @($t[0].Triggers).Count | Should -Be 1
            ([datetime]$t[0].Triggers[0].StartBoundary).ToString('HH:mm') | Should -Be '03:18'
            $status = Get-OrVipBackupTask
            $status.Registered | Should -BeTrue
            $status.Name | Should -Be $name
        } finally {
            Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction SilentlyContinue
        }
        @(Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue).Count | Should -Be 0
    }
    It 'the task name differs between installation folders' {
        $a = InModuleScope OrVip { Get-OrVipBackupTaskName }
        InModuleScope OrVip { $script:Root = 'D:\Another OR VIP' }
        $b = InModuleScope OrVip { Get-OrVipBackupTaskName }
        $a | Should -Not -Be $b
    }
    It 'reports the newest good backup, an unreadable one, a failed last run and a stale backup' {
        $gens = Join-Path $script:backups 'generations'
        foreach ($id in @('20261128-023000-scheduled', '20261129-023000-scheduled')) {
            New-Item -ItemType Directory -Path (Join-Path $gens $id) -Force | Out-Null
            [System.IO.File]::WriteAllText((Join-Path $gens "$id\manifest.json"), ('{"format":1,"id":"' + $id + '","status":"complete","completedAt":"' + $id.Substring(0, 4) + '-11-' + $id.Substring(6, 2) + 'T02:31:00.000Z"}'))
        }
        New-Item -ItemType Directory -Path (Join-Path $gens '20261130-023000-scheduled') -Force | Out-Null
        [System.IO.File]::WriteAllText((Join-Path $gens '20261130-023000-scheduled\manifest.json'), '{ broken')
        [System.IO.File]::WriteAllText((Join-Path $script:backups 'last-result.json'), '{"status":"failed","error":"pg_dump failed: postgresql://ims:Leak12345@db"}')
        $h = Get-OrVipBackupHealth
        $h.LatestId | Should -Be '20261129-023000-scheduled'
        $h.Unreadable | Should -Be 1
        $h.LastStatus | Should -Be 'failed'
        $h.LastError | Should -Not -Match 'Leak12345'
        Test-OrVipBackupFreshness -Now ([DateTime]'2026-12-05T00:00:00Z') | Out-Null
        $w = (Get-OrVipWarnings) -join ' '
        $w | Should -Match 'last backup failed'
        $w | Should -Match 'more than 48 hours old'
    }
    It 'the newest backup is the highest sequence number, not the newest name, and a clock behind it is reported' {
        $gens = Join-Path $script:backups 'generations'
        # 20261129 was made first (sequence 7); 20190101 was made later with the clock reset to 2019 (sequence 8).
        $made = @(@('20261129-023000-scheduled', 7, '2026-11-29T02:31:00.000Z'), @('20190101-000000-manual', 8, '2019-01-01T00:01:00.000Z'))
        foreach ($g in $made) {
            New-Item -ItemType Directory -Path (Join-Path $gens $g[0]) -Force | Out-Null
            [System.IO.File]::WriteAllText((Join-Path $gens ($g[0] + '\manifest.json')), ('{"format":1,"id":"' + $g[0] + '","sequence":' + $g[1] + ',"status":"complete","completedAt":"' + $g[2] + '"}'))
        }
        $h = Get-OrVipBackupHealth
        $h.LatestId | Should -Be '20190101-000000-manual'
        $h.LatestSequence | Should -Be 8
        # Now the clock is right again (2026): the newest backup is old, and that is reported.
        Test-OrVipBackupFreshness -Now ([DateTime]'2026-11-30T00:00:00Z') | Out-Null
        (Get-OrVipWarnings) -join ' ' | Should -Match 'more than 48 hours old \(20190101-000000-manual\)'
        # A clock that is behind the newest backup is reported.
        New-Item -ItemType Directory -Path (Join-Path $gens '20261130-023000-scheduled') -Force | Out-Null
        [System.IO.File]::WriteAllText((Join-Path $gens '20261130-023000-scheduled\manifest.json'), '{"format":1,"id":"20261130-023000-scheduled","sequence":9,"status":"complete","completedAt":"2026-11-30T02:31:00.000Z"}')
        Test-OrVipBackupFreshness -Now ([DateTime]'2025-01-01T00:00:00Z') | Out-Null
        (Get-OrVipWarnings) -join ' ' | Should -Match 'computer clock is behind the newest backup \(20261130-023000-scheduled\)'
    }
}

Describe 'Resolve-OrVipDatabaseMode' {
    It 'uses docker for a local database when docker-compose.yml exists' {
        Resolve-OrVipDatabaseMode @{ databaseMode = 'auto' } @{ IsLocal = $true } | Should -Be 'docker'
    }
    It 'uses external for a remote database' {
        Resolve-OrVipDatabaseMode @{ databaseMode = 'auto' } @{ IsLocal = $false } | Should -Be 'external'
    }
    It 'respects an explicit choice' {
        Resolve-OrVipDatabaseMode @{ databaseMode = 'external' } @{ IsLocal = $true } | Should -Be 'external'
    }
}

Describe 'Messages' {
    It 'has English and Arabic text for every key' {
        $json = [System.IO.File]::ReadAllText((Join-Path $PSScriptRoot '..\messages.json'), [System.Text.Encoding]::UTF8) | ConvertFrom-Json
        foreach ($p in $json.PSObject.Properties) {
            $p.Value.en | Should -Not -BeNullOrEmpty -Because $p.Name
            $p.Value.ar | Should -Not -BeNullOrEmpty -Because $p.Name
        }
        (Get-OrVipText 'step.database').ar | Should -Match '[\u0600-\u06FF]'
    }
    It 'fills placeholders and never shows a password in them' {
        $t = Get-OrVipText 'error.databaseTimeout' @{ seconds = 15; target = 'postgresql://u:pw@h:1/d' }
        $t.en | Should -Match '15 seconds'
        $t.en | Should -Not -Match 'pw@'
    }
    It 'turns failures into an exit code and both languages' {
        $f = $null
        try { Throw-OrVip 'error.portBusy' 'PortBusy' @{ port = 3000; process = 'x.exe' } } catch { $f = Resolve-OrVipFailure $_ }
        $f.ExitCode | Should -Be 70
        $f.Text.en | Should -Match '3000'
        $f.Text.ar | Should -Match '3000'
    }
}

Describe 'Invoke-OrVipCommand' {
    It 'returns the exit code and output and logs it' {
        $r = Invoke-OrVipCommand -FilePath (Join-Path $env:SystemRoot 'System32\cmd.exe') -Arguments @('/d', '/c', 'echo hello & exit 3') -LogName 'pester'
        $r.ExitCode | Should -Be 3
        $r.Output | Should -Match 'hello'
    }
    It 'passes extra environment variables to the program only, without logging them' {
        $r = Invoke-OrVipCommand -FilePath (Join-Path $env:SystemRoot 'System32\cmd.exe') -Arguments @('/d', '/c', 'echo value=%ORVIP_PESTER_SECRET%') -LogName 'pester' -Environment @{ ORVIP_PESTER_SECRET = 'abc' }
        $r.Output | Should -Match 'value=abc'
        $env:ORVIP_PESTER_SECRET | Should -BeNullOrEmpty
    }
    It 'stops a program that runs longer than its timeout' {
        $start = Get-Date
        $r = Invoke-OrVipCommand -FilePath (Join-Path $env:SystemRoot 'System32\PING.EXE') -Arguments @('-n', '30', '127.0.0.1') -LogName 'pester' -TimeoutSec 2
        $r.TimedOut | Should -BeTrue
        ((Get-Date) - $start).TotalSeconds | Should -BeLessThan 15
    }
    It 'writes standard output to a file byte for byte when asked' {
        $file = Join-Path $TestDrive 'out.txt'
        $r = Invoke-OrVipCommand -FilePath (Join-Path $env:SystemRoot 'System32\cmd.exe') -Arguments @('/d', '/c', 'echo data') -LogName 'pester' -StdoutFile $file
        $r.ExitCode | Should -Be 0
        (Get-Content -LiteralPath $file -Raw).Trim() | Should -Be 'data'
    }
}

Describe 'Tracked server records' {
    It 'never trusts a record whose process id now belongs to another process' {
        $other = Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\PING.EXE') -ArgumentList '-n', '60', '127.0.0.1' -WindowStyle Hidden -PassThru
        try {
            $state = @{ pid = $other.Id; created = '1'; childPid = $null; childCreated = $null; port = 3999 }
            [System.IO.File]::WriteAllText((Join-Path (Get-OrVipRoot) '.orvip\server.json'), ($state | ConvertTo-Json))
            Get-OrVipTrackedServer | Should -BeNullOrEmpty
            Test-Path (Join-Path (Get-OrVipRoot) '.orvip\server.json') | Should -BeFalse
            Stop-OrVipServer @{ appPort = 3999 } | Should -Be 'not-running'
            $other.HasExited | Should -BeFalse
        } finally { Stop-Process -Id $other.Id -Force -ErrorAction SilentlyContinue }
    }
    It 'reports a free port and finds a listening one' {
        Get-OrVipPortOwner 3998 | Should -BeNullOrEmpty
        $listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, 3998)
        $listener.Start()
        try { (Get-OrVipPortOwner 3998).Pid | Should -Be $PID } finally { $listener.Stop() }
    }
}
