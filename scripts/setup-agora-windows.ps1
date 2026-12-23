# Requires -Version 5.1
# Downloads the Agora Native SDK for Windows 4.4.0 and extracts only the
# headers + x64 runtime needed by Lume.
#
# Outputs (both git-ignored):
#   src-tauri/vendor/agora/win-x64/sdk/high_level_api/include/  (build-time headers)
#   src-tauri/vendor/agora/win-x64/sdk/x86_64/                  (import lib + all DLLs)
#   src-tauri/resources/agora/windows-x64/                      (runtime DLLs loaded on demand)
param(
    [switch]$Force
)

$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
$cacheRoot = Join-Path $repoRoot "src-tauri/vendor/agora"
$vendorRoot = Join-Path $cacheRoot "win-x64"
$sdkRoot = Join-Path $vendorRoot "sdk"
$includeDir = Join-Path $sdkRoot "high_level_api/include"
$binDir = Join-Path $sdkRoot "x86_64"
$zipPath = Join-Path $cacheRoot "Agora_Native_SDK_for_Windows_v4.4.0_FULL.zip"
$url = "https://download.agora.io/sdk/release/Agora_Native_SDK_for_Windows_v4.4.0_FULL.zip"
$runtimeDir = Join-Path $repoRoot "src-tauri/resources/agora/windows-x64"
# Runtime DLLs are loaded lazily by agora_rtc_sdk.dll. The screen-capture and
# video codec extensions are required for screen sharing: without them
# startScreenCapture* fails (and some retries crash inside the capture module).
$runtimeDlls = @(
    "agora_rtc_sdk.dll",
    "libaosl.dll",
    "libagora-ffmpeg.dll",
    "libagora-soundtouch.dll",
    "libagora-fdkaac.dll",
    "libagora-wgc.dll",
    "libagora_screen_capture_extension.dll",
    "libagora_video_decoder_extension.dll",
    "libagora_video_encoder_extension.dll",
    "video_dec.dll",
    "video_enc.dll"
)

if (-not $Force -and (Test-Path (Join-Path $includeDir "IAgoraRtcEngine.h")) -and (Test-Path (Join-Path $binDir "agora_rtc_sdk.dll"))) {
    Write-Host "Agora Windows SDK already present at $sdkRoot"
} else {
    New-Item -ItemType Directory -Force -Path $cacheRoot | Out-Null
    if (-not (Test-Path $zipPath)) {
        Write-Host "Downloading $url"
        $curl = Get-Command curl.exe -ErrorAction SilentlyContinue
        if ($curl) {
            & $curl.Source -L --fail --silent --show-error -o $zipPath $url
            if ($LASTEXITCODE -ne 0) { throw "curl failed with exit code $LASTEXITCODE" }
        } else {
            Invoke-WebRequest -Uri $url -OutFile $zipPath
        }
    } else {
        Write-Host "Using cached $zipPath"
    }

    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = [System.IO.Compression.ZipFile]::OpenRead($zipPath)
    try {
        foreach ($entry in $zip.Entries) {
            if (-not $entry.Name) { continue }
            if ($entry.FullName -match '/sdk/(high_level_api/include|x86_64)/') {
                $relative = $entry.FullName -replace '^[^/]+/', ''
                $dest = Join-Path $vendorRoot $relative
                New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dest) | Out-Null
                [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $dest, $true)
            }
        }
    } finally {
        $zip.Dispose()
    }
    Write-Host "Extracted headers and x64 binaries to $sdkRoot"
}

New-Item -ItemType Directory -Force -Path $runtimeDir | Out-Null
foreach ($dll in $runtimeDlls) {
    $source = Join-Path $binDir $dll
    if (-not (Test-Path $source)) { throw "Missing component: $source" }
    Copy-Item -Path $source -Destination (Join-Path $runtimeDir $dll) -Force
}
Write-Host "Runtime DLLs ready at $runtimeDir"
