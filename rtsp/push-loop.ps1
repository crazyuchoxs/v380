param(
	[Parameter(Mandatory = $true)][string]$InputUrl,
	[Parameter(Mandatory = $true)][string]$RtspUrl,
	[string]$Ffmpeg = 'ffmpeg'
)

# Publish FLV dari v380-nodejs ke mediamtx. Opsi -f flv + batas probing WAJIB:
# tanpa itu ffmpeg hang di find_stream_info saat membaca FLV live/chunked.
while ($true) {
	& $Ffmpeg -hide_banner -loglevel warning `
		-f flv -probesize 65536 -analyzeduration 1000000 `
		-i $InputUrl -an -c copy -f rtsp -rtsp_transport tcp $RtspUrl
	Write-Host "[push-loop] ffmpeg exited, retry in 3s..."
	Start-Sleep -Seconds 3
}
