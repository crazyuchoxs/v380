<#
.SYNOPSIS
Nyalakan jembatan V380 -> RTSP + ONVIF untuk Shinobi / VMS lain.
#>
$ErrorActionPreference = 'Stop'

$Root = Split-Path -Parent $PSScriptRoot
$NodeDir = Join-Path $Root 'v380-nodejs'
$ConfigPath = Join-Path $NodeDir 'config.json'
$RtspDir = $PSScriptRoot

if (-not (Test-Path $ConfigPath)) {
	throw "config.json tidak ada. Salin v380-nodejs/config.example.json dulu."
}
$cfg = Get-Content $ConfigPath -Raw | ConvertFrom-Json
$serverPort = if ($cfg.serverPort) { [int]$cfg.serverPort } else { 4000 }
$rtspPort = if ($cfg.rtspPort) { [int]$cfg.rtspPort } else { 8554 }
$onvifPort = if ($env:ONVIF_PORT) { [int]$env:ONVIF_PORT } else { 8081 }

function Get-LanIp {
	if ($env:LAN_IP) { return $env:LAN_IP }
	$fallback = @()
	foreach ($iface in (Get-NetIPConfiguration | Where-Object { $_.IPv4Address -and $_.IPv4Address.IPAddress -ne '127.0.0.1' })) {
		$ip = $iface.IPv4Address.IPAddress
		if ($ip -like '169.254.*') { $fallback += $ip; continue }
		if ($ip -like '192.168.*' -or $ip -like '10.*' -or $ip -match '^172\.(1[6-9]|2\d|3[01])\.') { return $ip }
		$fallback += $ip
	}
	if ($fallback.Count) { return $fallback[0] }
	return '127.0.0.1'
}

function Test-Port([int]$Port) {
	$c = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
	return [bool]$c
}

$ip = Get-LanIp
$ffmpeg = (Get-Command ffmpeg -ErrorAction SilentlyContinue).Source
if (-not $ffmpeg) { throw 'ffmpeg tidak ditemukan di PATH.' }

# 1. mediamtx
if (-not (Test-Port $rtspPort)) {
	Start-Process -FilePath (Join-Path $RtspDir 'bin\mediamtx.exe') `
		-ArgumentList "'$(Join-Path $RtspDir 'mediamtx.yml')'" `
		-WorkingDirectory $RtspDir -WindowStyle Hidden
	Write-Host "[start] mediamtx dijalankan (: $rtspPort)"
} else {
	Write-Host "[start] mediamtx sudah aktif (: $rtspPort)"
}

# 2. Server FLV (Node). Login kamera gagal bila kamera offline; loop pusher tetap retry.
if (-not (Test-Port $serverPort)) {
	Start-Process -FilePath 'npm.cmd' -ArgumentList 'run','start' `
		-WorkingDirectory $NodeDir -WindowStyle Hidden `
		-RedirectStandardOutput (Join-Path $RtspDir 'node.log') `
		-RedirectStandardError (Join-Path $RtspDir 'node.err.log')
	Write-Host "[start] v380-nodejs dijalankan (: $serverPort)"
} else {
	Write-Host "[start] v380-nodejs sudah aktif (: $serverPort)"
}

# 3. Gateway ONVIF (SOAP + WS-Discovery)
if (-not (Test-Port $onvifPort)) {
	Start-Process -FilePath 'node' -ArgumentList "'$(Join-Path $RtspDir 'onvif-server.js')'" `
		-WorkingDirectory $RtspDir -WindowStyle Hidden `
		-RedirectStandardOutput (Join-Path $RtspDir 'onvif.log') `
		-RedirectStandardError (Join-Path $RtspDir 'onvif.err.log')
	Write-Host "[start] ONVIF dijalankan (: $onvifPort)"
} else {
	Write-Host "[start] ONVIF sudah aktif (: $onvifPort)"
}

# 4. Pusher FLV -> RTSP dengan auto-restart
$existing = Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" |
	Where-Object { $_.CommandLine -match 'push-loop\.ps1' }
if (-not $existing) {
	Start-Process -FilePath 'powershell.exe' -ArgumentList @(
		'-NoProfile','-ExecutionPolicy','Bypass','-File',
		"'" + (Join-Path $RtspDir 'push-loop.ps1') + "'",
		'-InputUrl', "'http://127.0.0.1:$serverPort/video/stream.flv'",
		'-RtspUrl', "'rtsp://127.0.0.1:$rtspPort/live'",
		'-Ffmpeg', "'$ffmpeg'"
	) -WorkingDirectory $RtspDir -WindowStyle Hidden `
		-RedirectStandardOutput (Join-Path $RtspDir 'push.log') `
		-RedirectStandardError (Join-Path $RtspDir 'push.err.log')
	Write-Host "[start] pusher FLV -> RTSP dijalankan"
} else {
	Write-Host "[start] pusher sudah aktif"
}

Write-Host ''
Write-Host "RTSP   : rtsp://$ip`:$rtspPort/live"
Write-Host "ONVIF  : http://$ip`:$onvifPort/onvif/device_service"
Write-Host 'Di Shinobi: tambah kameraRTSP, URL di atas, format H264. ONVIF discovery juga aktif.'
Write-Host 'Log: node.log, push.log, onvif.log (di folder rtsp)'
