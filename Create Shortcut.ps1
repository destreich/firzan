<#
.SYNOPSIS
Creates a dedicated Windows shortcut ("SCID Drills.lnk") with the cropped Bishop icon.

.DESCRIPTION
Generates SCID Drills.lnk pointing to pythonw.exe + "SCID Drills.pyw" with assets\scid-drills.ico,
so you can pin it directly to the Windows Taskbar, Start Menu, or Desktop.

Run with:
  .\Create Shortcut.ps1              # Creates SCID Drills.lnk in this folder
  .\Create Shortcut.ps1 -Desktop     # Also copies shortcut to Desktop
  .\Create Shortcut.ps1 -StartMenu   # Also adds shortcut to Start Menu Programs
#>
param(
    [switch]$Desktop,
    [switch]$StartMenu
)

$ErrorActionPreference = "Stop"
$ProjectDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$PywScript  = Join-Path $ProjectDir "SCID Drills.pyw"
$IconPath   = Join-Path $ProjectDir "assets\scid-drills.ico"

$pythonw = (Get-Command pythonw.exe -ErrorAction SilentlyContinue).Source
if (-not $pythonw) {
    $python = (Get-Command python.exe -ErrorAction Stop).Source
    $candidate = Join-Path (Split-Path -Parent $python) "pythonw.exe"
    $pythonw = if (Test-Path $candidate) { $candidate } else { $python }
}

function New-ScidDrillsShortcut([string]$LnkPath) {
    $shell = New-Object -ComObject WScript.Shell
    $sc = $shell.CreateShortcut($LnkPath)
    $sc.TargetPath       = $pythonw
    $sc.Arguments        = "`"$PywScript`""
    $sc.WorkingDirectory = $ProjectDir
    $sc.Description      = "SCID Drills — Spaced-repetition chess exercise trainer"
    if (Test-Path $IconPath) {
        $sc.IconLocation = "$IconPath,0"
    }
    $sc.Save()
    Write-Output "Created shortcut: $LnkPath"
}

$localLnk = Join-Path $ProjectDir "SCID Drills.lnk"
New-ScidDrillsShortcut $localLnk

if ($Desktop) {
    $deskLnk = Join-Path ([Environment]::GetFolderPath("Desktop")) "SCID Drills.lnk"
    New-ScidDrillsShortcut $deskLnk
}

if ($StartMenu) {
    $smLnk = Join-Path ([Environment]::GetFolderPath("Programs")) "SCID Drills.lnk"
    New-ScidDrillsShortcut $smLnk
}
