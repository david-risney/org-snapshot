#requires -Version 7.3

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$PSNativeCommandArgumentPassing = 'Standard'
$cliArguments = $args
$originalPath = $env:PATH
$exitCode = 1

function Find-SupportedNode {
    foreach ($command in (Get-Command node -CommandType Application -All -ErrorAction SilentlyContinue)) {
        $major = & $command.Source -p 'process.versions.node.split(".")[0]' 2>$null
        if ($LASTEXITCODE -eq 0 -and $major -match '^\d+$' -and [int]$major -ge 22) {
            return $command.Source
        }
    }
}

try {
    $node = Find-SupportedNode
    if (-not $node) {
        $winget = Get-Command winget -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if (-not $IsWindows -or -not $winget) {
            throw 'Node.js 22 or newer is required. Install Node.js LTS and ensure node is on PATH.'
        }
        [Console]::Error.WriteLine('Installing Node.js LTS with WinGet...')
        & $winget.Source install --exact --id OpenJS.NodeJS.LTS --source winget --disable-interactivity |
            ForEach-Object { [Console]::Error.WriteLine($_) }
        if ($LASTEXITCODE -ne 0) {
            throw "WinGet exited with code $LASTEXITCODE. Install or upgrade Node.js LTS and rerun."
        }
        $env:PATH = @(
            $originalPath
            [Environment]::GetEnvironmentVariable('Path', 'Machine')
            [Environment]::GetEnvironmentVariable('Path', 'User')
        ) -join [IO.Path]::PathSeparator
        $node = Find-SupportedNode
        if (-not $node) {
            throw 'WinGet finished but Node.js 22 or newer was not found. Reopen PowerShell and rerun.'
        }
    }
    & $node (Join-Path $PSScriptRoot 'cli.js') @cliArguments
    $exitCode = $LASTEXITCODE
}
catch {
    [Console]::Error.WriteLine($_.Exception.Message)
}
finally {
    $env:PATH = $originalPath
}
exit $exitCode
