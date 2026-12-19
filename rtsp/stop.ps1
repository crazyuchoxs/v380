<#
.SYNOPSIS
Hentikan semua proses jembatan V380 -> RTSP/ONVIF.
Hanya proses yang jelas-jelas bagian dari jembatan yang dibunuh.
#>
$ErrorActionPreference = 'SilentlyContinue'

# Pusher loop
Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" |
	Where-Object { $_.CommandLine -match 'push-loop\.ps1' } |
	ForEach-Object { Stop-Process -Id $_.ProcessId -Force }

# ffmpeg pusher ke mediamtx (jangan bunuh ffmpeg internal milik Node)
Get-CimInstance Win32_Process -Filter "Name='ffmpeg.exe'" |
	Where-Object { $_.CommandLine -match '8554' } |
	ForEach-Object { Stop-Process -Id $_.ProcessId -Force }

# Gateway ONVIF
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
	Where-Object { $_.CommandLine -match 'onvif-server\.js' } |
	ForEach-Object { Stop-Process -Id $_.ProcessId -Force }

# Server FLV
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
	Where-Object { $_.CommandLine -match 'ts-node' } |
	ForEach-Object { Stop-Process -Id $_.ProcessId -Force }

# mediamtx
Stop-Process -Name mediamtx -Force

Write-Host 'Jembatan V380 -> RTSP/ONVIF dihentikan.'
