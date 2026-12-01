[CmdletBinding()]
param(
    [string]$Version,
    [switch]$Check,
    [switch]$BuildOnly,
    [switch]$Push,
    [switch]$NoPush
)

$ErrorActionPreference = 'Stop'

if ($Push -and $NoPush) {
    throw 'Use either -Push or -NoPush, not both.'
}

$repoRoot = $PSScriptRoot
$clientRoot = Join-Path $repoRoot 'client'
$builtApk = Join-Path $clientRoot 'android\app\build\outputs\apk\debug\app-debug.apk'
$publishedApk = Join-Path $repoRoot 'downloads\nextspace-android.apk'

function Invoke-Checked {
    param(
        [Parameter(Mandatory)] [string]$Command,
        [string[]]$CommandArguments = @()
    )

    & $Command @CommandArguments
    if ($LASTEXITCODE -ne 0) {
        throw "$Command failed with exit code $LASTEXITCODE."
    }
}

Push-Location $repoRoot
try {
    if ($Check) {
        Invoke-Checked -Command 'npm.cmd' -CommandArguments @('run', 'release:android', '--', '--check')
        exit 0
    }

    if ($BuildOnly) {
        Push-Location $clientRoot
        try {
            Invoke-Checked -Command 'npm.cmd' -CommandArguments @('run', 'app:apk')
        } finally {
            Pop-Location
        }

        Write-Host "`nTest APK ready:" -ForegroundColor Green
        Write-Host "  $builtApk"
        exit 0
    }

    $releaseArguments = @('run', 'release:android')
    if ($Version) {
        $releaseArguments += @('--', '--version', $Version)
    }
    Invoke-Checked -Command 'npm.cmd' -CommandArguments $releaseArguments

    if (-not (Test-Path -LiteralPath $publishedApk)) {
        throw "Release completed but $publishedApk was not found."
    }

    $shouldPush = $Push
    if (-not $Push -and -not $NoPush) {
        $answer = Read-Host 'Commit and push this Android update to origin/main? [y/N]'
        $shouldPush = $answer -match '^(?i:y|yes)$'
    }

    if ($shouldPush) {
        # Stage app source and release artifacts only; server files and unrelated root files stay untouched.
        Invoke-Checked -Command 'git' -CommandArguments @('add', '--', 'client/src', 'client/android/app/build.gradle', 'downloads/nextspace-android.apk')

        & git diff --cached --quiet
        if ($LASTEXITCODE -eq 0) {
            Write-Host 'No staged changes to commit.' -ForegroundColor Yellow
        } elseif ($LASTEXITCODE -eq 1) {
            $releasedVersion = if ($Version) { $Version } else { 'auto-bumped' }
            Invoke-Checked -Command 'git' -CommandArguments @('commit', '-m', "Release Nextspace Android $releasedVersion")
            Invoke-Checked -Command 'git' -CommandArguments @('push', 'origin', 'main')
        } else {
            throw "git diff failed with exit code $LASTEXITCODE."
        }
    } else {
        Write-Host "`nRelease built locally and was not pushed." -ForegroundColor Yellow
    }

    Write-Host "`nAndroid update complete:" -ForegroundColor Green
    Write-Host "  $publishedApk"
} finally {
    Pop-Location
}
