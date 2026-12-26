# Runs Postgres 16 and Redis 7 without Docker, for Windows machines that lack it.
# Everything lives in .local/ (gitignored); nothing is installed system-wide.
# Ports and credentials match docker-compose.yml, so the same .env works with both.
#
#   powershell -ExecutionPolicy Bypass -File scripts/local-infra.ps1 start|stop|status
param([ValidateSet('start', 'stop', 'status')][string]$Action = 'start')

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$PgPackage = '@embedded-postgres/windows-x64@16.16.0-beta.19'
$RedisUrl = 'https://github.com/redis-windows/redis-windows/releases/download/7.2.16/Redis-7.2.16-Windows-x64-msys2.zip'
$RedisSha256 = 'bcbfda1dda027beaea4d616f8992f9b6353613c1b1f4d0e4a6776940bb036347'

$Local = Join-Path (Split-Path $PSScriptRoot -Parent) '.local'
$PgHome = Join-Path $Local 'postgres'
$PgBin = Join-Path $PgHome 'package\native\bin'
$PgData = Join-Path $Local 'pgdata'
$RedisHome = Join-Path $Local 'redis'
$RedisData = Join-Path $Local 'redisdata'

function Test-Port([int]$Port) {
  $client = New-Object Net.Sockets.TcpClient
  try { $client.Connect('127.0.0.1', $Port); return $true } catch { return $false } finally { $client.Close() }
}

function Wait-Port([int]$Port, [string]$Name) {
  foreach ($i in 1..60) { if (Test-Port $Port) { return }; Start-Sleep -Milliseconds 500 }
  throw "$Name did not start listening on port $Port. See the logs in $Local."
}

function Invoke-Native([string]$Exe, [string[]]$Arguments) {
  & $Exe @Arguments | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "$Exe exited with code $LASTEXITCODE" }
}

function Get-RedisExe([string]$Name) {
  (Get-ChildItem $RedisHome -Recurse -Filter $Name -ErrorAction SilentlyContinue | Select-Object -First 1).FullName
}

function Install-Postgres {
  if (Test-Path (Join-Path $PgBin 'postgres.exe')) { return }
  Write-Host "Downloading $PgPackage from npm..."
  New-Item -ItemType Directory -Force $PgHome | Out-Null
  # npm verifies the tarball against the registry's integrity hash.
  Push-Location $PgHome
  try {
    $tarball = (npm pack $PgPackage --silent | Select-Object -Last 1)
    if ($LASTEXITCODE -ne 0) { throw 'npm pack failed' }
    Invoke-Native "$env:SystemRoot\System32\tar.exe" @('-xzf', $tarball)
    Remove-Item $tarball
  } finally { Pop-Location }
}

function Install-Redis {
  if (Get-RedisExe 'redis-server.exe') { return }
  Write-Host 'Downloading Redis 7.2 for Windows...'
  New-Item -ItemType Directory -Force $RedisHome | Out-Null
  $zip = Join-Path $Local 'redis.zip'
  Invoke-WebRequest $RedisUrl -OutFile $zip -UseBasicParsing
  $actual = (Get-FileHash $zip -Algorithm SHA256).Hash
  if ($actual -ne $RedisSha256) { Remove-Item $zip; throw "Redis checksum mismatch: $actual" }
  Expand-Archive $zip -DestinationPath $RedisHome -Force
  Remove-Item $zip
}

function Start-Infra {
  if (Test-Port 5432) { Write-Host 'Port 5432 is already in use; leaving Postgres alone.' }
  else {
    Install-Postgres
    if (-not (Test-Path (Join-Path $PgData 'PG_VERSION'))) {
      $pwFile = Join-Path $Local 'pw.tmp'
      [IO.File]::WriteAllText($pwFile, 'tomato')
      try {
        Invoke-Native (Join-Path $PgBin 'initdb.exe') @('-D', "`"$PgData`"", '-U', 'tomato', '-A', 'scram-sha-256', "--pwfile=`"$pwFile`"", '-E', 'UTF8', '--locale=C')
      } finally { Remove-Item $pwFile }
    }
    $log = Join-Path $Local 'postgres.log'
    # Start-Process, not &: a pipeline would wait on the server's inherited handles.
    Start-Process (Join-Path $PgBin 'pg_ctl.exe') -WindowStyle Hidden -ArgumentList @('-D', "`"$PgData`"", '-l', "`"$log`"", '-o', '"-c listen_addresses=127.0.0.1 -p 5432"', 'start')
    Wait-Port 5432 'Postgres'
  }

  if (Test-Port 6379) { Write-Host 'Port 6379 is already in use; leaving Redis alone.' }
  else {
    Install-Redis
    New-Item -ItemType Directory -Force $RedisData | Out-Null
    # The working directory is the data directory, which avoids passing msys-style paths.
    Start-Process (Get-RedisExe 'redis-server.exe') -WindowStyle Hidden -WorkingDirectory $RedisData -ArgumentList @('--bind', '127.0.0.1', '--port', '6379', '--appendonly', 'yes', '--maxmemory-policy', 'noeviction', '--logfile', 'redis.log')
    Wait-Port 6379 'Redis'
  }
  Show-Status
}

function Stop-Infra {
  if (Test-Path (Join-Path $PgData 'postmaster.pid')) {
    Invoke-Native (Join-Path $PgBin 'pg_ctl.exe') @('-D', $PgData, '-m', 'fast', 'stop')
  }
  $cli = Get-RedisExe 'redis-cli.exe'
  if ($cli -and (Test-Port 6379)) { & $cli -h 127.0.0.1 shutdown | Out-Null }
  Show-Status
}

function Show-Status {
  foreach ($s in @(@('Postgres', 5432), @('Redis', 6379))) {
    $state = if (Test-Port $s[1]) { 'up' } else { 'down' }
    Write-Host ("{0,-9} 127.0.0.1:{1}  {2}" -f $s[0], $s[1], $state)
  }
}

switch ($Action) {
  'start' { Start-Infra }
  'stop' { Stop-Infra }
  'status' { Show-Status }
}
