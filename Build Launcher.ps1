<#
.SYNOPSIS
Compiles the native Windows launcher "SCID Drills.exe" with the cropped Bishop icon embedded.

.DESCRIPTION
Uses Windows' built-in .NET Framework C# compiler (csc.exe) to build SCID Drills.exe
with assets\scid-drills.ico embedded directly in the executable so pinning it to the
Windows 11 Taskbar, Start Menu, or Desktop displays the Bishop icon and launches reliably.

Usage:
  .\Build Launcher.ps1              # Builds SCID Drills.exe in this folder
  .\Build Launcher.ps1 -Desktop     # Also creates a Desktop shortcut to SCID Drills.exe
  .\Build Launcher.ps1 -StartMenu   # Also creates a Start Menu shortcut to SCID Drills.exe
#>
param(
    [switch]$Desktop,
    [switch]$StartMenu
)

$ErrorActionPreference = "Stop"
$ProjectDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$SrcFile    = Join-Path $ProjectDir "src\launcher.cs"
$IconPath   = Join-Path $ProjectDir "assets\scid-drills.ico"
$OutExe     = Join-Path $ProjectDir "SCID Drills.exe"

$csc = @(
    "C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe",
    "C:\Windows\Microsoft.NET\Framework\v4.0.30319\csc.exe"
) | Where-Object { Test-Path $_ } | Select-Object -First 1

if (-not $csc) {
    throw "Could not find built-in Windows csc.exe (.NET Framework 4.x)."
}

& $csc /nologo /target:winexe /optimize+ /win32icon:"$IconPath" /r:System.Windows.Forms.dll /out:"$OutExe" "$SrcFile"
if ($LASTEXITCODE -ne 0 -or -not (Test-Path $OutExe)) {
    throw "Failed to compile SCID Drills.exe (exit code $LASTEXITCODE)."
}
Write-Output "Built launcher: $OutExe"

function New-ExeShortcut([string]$LnkPath) {
    $shell = New-Object -ComObject WScript.Shell
    $sc = $shell.CreateShortcut($LnkPath)
    $sc.TargetPath       = $OutExe
    $sc.WorkingDirectory = $ProjectDir
    $sc.Description      = "SCID Drills — Spaced-repetition chess exercise trainer"
    $sc.IconLocation     = "$OutExe,0"
    $sc.Save()
    Write-Output "Created shortcut: $LnkPath"
}

if ($Desktop) {
    New-ExeShortcut (Join-Path ([Environment]::GetFolderPath("Desktop")) "SCID Drills.lnk")
}
if ($StartMenu) {
    New-ExeShortcut (Join-Path ([Environment]::GetFolderPath("Programs")) "SCID Drills.lnk")
}
