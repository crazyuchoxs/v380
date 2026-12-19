/*
 * ONVIF minimal gateway untuk kamera V380 yang di-bridge lewat mediamtx.
 *
 * Tidak memakai dependency Tambahan: Node.js standar saja.
 * - HTTP SOAP  : http://<LAN-IP>:8080/onvif/device_service
 * - WS-Discovery: UDP 3702, multicast 239.255.255.250 (biar Shinobi menemukan otomatis)
 * - GetStreamUri mengembalikan rtsp://<LAN-IP>:8554/live
 *
 * Config dibaca dari v380-nodejs/config.json (serverPort, id, rtspPort opsional).
 */
'use strict';

const http = require('http');
const dgram = require('dgram');
const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const CONFIG_PATH = path.join(ROOT, 'v380-nodejs', 'config.json');

function loadConfig() {
	try {
		return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
	} catch (err) {
		console.error('[onvif] gagal baca config.json:', err.message);
		return {};
	}
}

function lanIP() {
	if (process.env.LAN_IP) {
		return process.env.LAN_IP;
	}
	const ifaces = os.networkInterfaces();
	const candidates = [];
	for (const name of Object.keys(ifaces)) {
		for (const a of ifaces[name] || []) {
			if (a.family !== 'IPv4' || a.internal) {
				continue;
			}
			// Utamakan alamat private/RFC1918, APIPA (169.254.x.x) hanya fallback
			if (a.address.startsWith('192.168.') || a.address.startsWith('10.') ||
				(/^172\.(1[6-9]|2\d|3[01])\./.test(a.address))) {
				return a.address;
			}
			candidates.push(a.address);
		}
	}
	return candidates[0] || '127.0.0.1';
}

const cfg = loadConfig();
const IP = lanIP();
const HTTP_PORT = parseInt(process.env.ONVIF_PORT || cfg.onvifPort || '8081', 10);
const RTSP_PORT = parseInt(cfg.rtspPort || '8554', 10);
const DEVICE_ID = String(cfg.id || 'V380');
const RTSP_URL = `rtsp://${IP}:${RTSP_PORT}/live`;
const XADDR = `http://${IP}:${HTTP_PORT}/onvif/device_service`;
const UUID = 'urn:uuid:' + crypto.createHash('md5').update(`v380-${DEVICE_ID}`).digest('hex')
	.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, '$1-$2-$3-$4-$5');

const NS = {
	env: 'http://www.w3.org/2003/05/soap-envelope',
	env11: 'http://schemas.xmlsoap.org/soap/envelope/',
	tds: 'http://www.onvif.org/ver10/device/wsdl',
	tmt: 'http://www.onvif.org/ver10/media/wsdl',
	tt: 'http://www.onvif.org/ver10/schema',
	wsa: 'http://www.w3.org/2005/08/addressing',
	d: 'http://schemas.xmlsoap.org/ws/2005/04/discovery',
	dn: 'http://www.onvif.org/ver10/network/wsdl',
};

function envelope(bodyXml) {
	return '<?xml version="1.0" encoding="UTF-8"?>' +
		`<env:Envelope xmlns:env="${NS.env}" xmlns:tds="${NS.tds}" xmlns:tmt="${NS.tmt}" ` +
		`xmlns:tt="${NS.tt}" xmlns:wsa="${NS.wsa}">` +
		'<env:Header><wsa:To>http://www.w3.org/2005/08/addressing/anonymous</wsa:To></env:Header>' +
		`<env:Body>${bodyXml}</env:Body></env:Envelope>`;
}

function capabilities() {
	return '<tds:GetCapabilitiesResponse><tds:Capabilities>' +
		`<tt:Analytics><tt:XAddr>${XADDR}</tt:XAddr></tt:Analytics>` +
		`<tt:Device><tt:XAddr>${XADDR}</tt:XAddr><tt:Network><tt:IPFilter><tt:Mode>Off</tt:Mode></tt:IPFilter>` +
		'<tt:DefaultGateway><tt:IPv4Address></tt:IPv4Address></tt:DefaultGateway><tt:ZeroConf><tt:Enabled>false</tt:Enabled></tt:ZeroConf></tt:Network>' +
		'<tt:System><tt:FactoryDefault>false</tt:FactoryDefault></tt:System></tt:Device>' +
		`<tt:Events><tt:XAddr>${XADDR}</tt:XAddr><tt:WSSubscriptionPolicySupport>false</tt:WSSubscriptionPolicySupport>` +
		'<tt:WSPullPointSupport>false</tt:WSPullPointSupport><tt:WSPausableSubscriptionManagerInterfaceSupport>false</tt:WSPausableSubscriptionManagerInterfaceSupport></tt:Events>' +
		`<tt:Imaging XAddr="${XADDR}"/>` +
		`<tt:Media><tt:XAddr>${XADDR}</tt:XAddr><tt:StreamingCapabilities>` +
		'<tt:RTPMulticast>false</tt:RTPMulticast><tt:RTP_TCP>true</tt:RTP_TCP><tt:RTP_RTSP_TCP>true</tt:RTP_RTSP_TCP>' +
		'</tt:StreamingCapabilities></tt:Media>' +
		`<tt:PTZ XAddr="${XADDR}"/>` +
		'</tds:Capabilities></tds:GetCapabilitiesResponse>';
}

function profiles() {
	return '<tmt:GetProfilesResponse>' +
		'<tmt:Profiles token="Profile_1" fixed="true">' +
		'<tt:Name>Profile_1</tt:Name>' +
		'<tt:VideoEncoderConfiguration token="VideoEncoder_1">' +
		'<tt:Name>H264</tt:Name><tt:UseCount>1</tt:UseCount><tt:Encoding>H264</tt:Encoding>' +
		'<tt:Resolution><tt:Width>1280</tt:Width><tt:Height>720</tt:Height></tt:Resolution>' +
		'<tt:Quality>4</tt:Quality>' +
		'<tt:RateControl><tt:FrameRateLimit>20</tt:FrameRateLimit><tt:EncodingInterval>1</tt:EncodingInterval><tt:BitrateLimit>2048</tt:BitrateLimit></tt:RateControl>' +
		'<tt:H264><tt:GovLength>40</tt:GovLength><tt:H264Profile>Baseline</tt:H264Profile></tt:H264>' +
		'<tt:SessionTimeout>PT10S</tt:SessionTimeout>' +
		'</tt:VideoEncoderConfiguration>' +
		'</tmt:Profiles>' +
		'</tmt:GetProfilesResponse>';
}

function streamUri() {
	return '<tmt:GetStreamUriResponse><tmt:MediaUri>' +
		`<tt:Uri>${RTSP_URL}</tt:Uri>` +
		'<tt:InvalidAfterConnect>false</tt:InvalidAfterConnect>' +
		'<tt:InvalidAfterReboot>false</tt:InvalidAfterReboot>' +
		'<tt:Timeout>PT0S</tt:Timeout>' +
		'</tmt:MediaUri></tmt:GetStreamUriResponse>';
}

function deviceInfo() {
	return '<tds:GetDeviceInformationResponse>' +
		'<tds:Manufacturer>V380</tds:Manufacturer>' +
		'<tds:Model>RTSP Bridge</tds:Model>' +
		'<tds:FirmwareVersion>1.0</tds:FirmwareVersion>' +
		`<tds:SerialNumber>${DEVICE_ID.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</tds:SerialNumber>` +
		'<tds:HardwareId>1.0</tds:HardwareId>' +
		'</tds:GetDeviceInformationResponse>';
}

function dateTime() {
	const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
	return '<tds:GetSystemDateAndTimeResponse><tds:SystemDateAndTime>' +
		'<tt:DateTimeType>Manual</tt:DateTimeType><tt:DaylightSavings>false</tt:DaylightSavings>' +
		'<tt:TimeZone><tt:TZ>UTC0</tt:TZ></tt:TimeZone>' +
		`<tt:UTCDateTime><tt:Time><tt:Hour>${now.slice(11, 13)}</tt:Hour><tt:Minute>${now.slice(14, 16)}</tt:Minute><tt:Second>${now.slice(17, 19)}</tt:Second></tt:Time>` +
		`<tt:Date><tt:Year>${now.slice(0, 4)}</tt:Year><tt:Month>${now.slice(5, 7)}</tt:Month><tt:Day>${now.slice(8, 10)}</tt:Day></tt:Date></tt:UTCDateTime>` +
		'</tds:SystemDateAndTime></tds:GetSystemDateAndTimeResponse>';
}

function scope() {
	return '<tds:GetScopeResponse>' +
		'<tds:Scopes><tt:ScopeDef>Fixed</tt:ScopeDef><tt:ScopeItem>onvif://www.onvif.org/type/NetworkVideoTransmitter</tt:ScopeItem></tds:Scopes>' +
		'<tds:Scopes><tt:ScopeDef>Fixed</tt:ScopeDef><tt:ScopeItem>onvif://www.onvif.org/name/V380</tt:ScopeItem></tds:Scopes>' +
		'</tds:GetScopeResponse>';
}

function services() {
	const s = (ns, type, addr, ver) => `<tds:Service><tt:Namespace>${ns}</tt:Namespace><tt:Type>${type}</tt:Type><tt:XAddr>${addr}</tt:XAddr><tt:Version><tt:Major>${ver}</tt:Major><tt:Minor>0</tt:Minor></tt:Version></tds:Service>`;
	return '<tds:GetServicesResponse>' +
		s(NS.tds, 'Device', XADDR, 1) +
		s(NS.tmt, 'Media', XADDR, 1) +
		'</tds:GetServicesResponse>';
}

function networkInterfaces() {
	return '<tds:GetNetworkInterfacesResponse><tds:NetworkInterfaces token="eth0">' +
		'<tt:Enabled>true</tt:Enabled><tt:LinkSpeed>100</tt:LinkSpeed>' +
		`<tt:IPv4><tt:Enabled>true</tt:Enabled><tt:Address>${IP}</tt:Address><tt:PrefixLen>24</tt:PrefixLen><tt:DHCP>false</tt:DHCP></tt:IPv4>` +
		'</tds:NetworkInterfaces></tds:GetNetworkInterfacesResponse>';
}

function hostname() {
	return '<tds:GetHostnameResponse><tds:HostnameInformation><tt:FromDHCP>false</tt:FromDHCP><tt:Name>V380Bridge</tt:Name></tds:HostnameInformation></tds:GetHostnameResponse>';
}

function users() {
	return '<tds:GetUsersResponse><tds:User><tt:Username>admin</tt:Username><tt:UserLevel>Administrator</tt:UserLevel></tds:User></tds:GetUsersResponse>';
}

function discoveryMode() {
	return '<tds:GetDiscoveryModeResponse><tt:Mode>Discoverable</tt:Mode></tds:GetDiscoveryModeResponse>';
}

function emptyResponse(action) {
	const prefix = action.startsWith('GetStreamUri') || action.startsWith('GetProfiles') ||
		action.startsWith('GetMedia') || action.startsWith('GetVideo') ? 'tmt' : 'tds';
	const name = action + 'Response';
	return `<${prefix}:${name}/>`;
}

function handleSoapAction(action) {
	switch (action) {
		case 'GetCapabilities': return capabilities();
		case 'GetDeviceInformation': return deviceInfo();
		case 'GetSystemDateAndTime': return dateTime();
		case 'GetProfiles': return profiles();
		case 'GetProfile': return profiles();
		case 'GetStreamUri': return streamUri();
		case 'GetSnapshotUri': return '<tmt:GetSnapshotUriResponse><tmt:MediaUri><tt:Uri></tt:Uri></tmt:MediaUri></tmt:GetSnapshotUriResponse>';
		case 'GetScope': return scope();
		case 'GetServices': return services();
		case 'GetServiceCapabilities': return '<tds:GetServiceCapabilitiesResponse><tds:Capabilities></tds:Capabilities></tds:GetServiceCapabilitiesResponse>';
		case 'GetNetworkInterfaces': return networkInterfaces();
		case 'GetHostname': return hostname();
		case 'GetUsers': return users();
		case 'GetDiscoveryMode': return discoveryMode();
		case 'SetDiscoveryMode': return '<tds:SetDiscoveryModeResponse/>';
		case 'GetVideoEncoderConfigurations': return '<tmt:GetVideoEncoderConfigurationsResponse/>';
		case 'GetVideoEncoderConfigurationOptions': return '<tmt:GetVideoEncoderConfigurationOptionsResponse/>';
		case 'GetAudioEncoderConfigurations': return '<tmt:GetAudioEncoderConfigurationsResponse/>';
		case 'GetAnalyticsConfigurations': return '<tmt:GetAnalyticsConfigurationsResponse/>';
		case 'GetPTZConfigurations': return '<tmt:GetPTZConfigurationsResponse/>';
		default: return emptyResponse(action);
	}
}

function extractAction(body, soapActionHeader) {
	if (soapActionHeader) {
		const raw = soapActionHeader.replace(/^["']|["']$/g, '');
		const parts = raw.split('/');
		const last = parts[parts.length - 1];
		if (last) {
			return last;
		}
	}
	const m = body.match(/<(?:\w+:)?Action[^>]*>\s*(?:[^<]*\/)?([A-Za-z]+)\s*<\/(?:\w+:)?Action>/i);
	return m ? m[1] : '';
}

const server = http.createServer((req, res) => {
	if (req.method === 'GET') {
		res.writeHead(200, { 'Content-Type': 'text/plain' });
		res.end(`V380 ONVIF bridge. XAddr: ${XADDR} | RTSP: ${RTSP_URL}\n`);
		return;
	}

	let body = '';
	req.on('data', (chunk) => {
		body += chunk.toString();
		if (body.length > 1024 * 512) {
			req.destroy();
		}
	});
	req.on('end', () => {
		const action = extractAction(body, req.headers.soapaction);
		if (!action) {
			res.writeHead(400, { 'Content-Type': 'text/plain' });
			res.end('No SOAP action');
			return;
		}
		const xml = envelope(handleSoapAction(action));
		res.writeHead(200, { 'Content-Type': 'application/soap+xml; charset=utf-8' });
		res.end(xml);
		if (process.env.ONVIF_DEBUG) {
			console.log('[onvif]', action);
		}
	});
});

server.on('error', (err) => {
	console.error('[onvif] HTTP server error:', err.message);
});
server.listen(HTTP_PORT, '0.0.0.0', () => {
	console.log(`[onvif] HTTP XAddr: ${XADDR}`);
	console.log(`[onvif] RTSP stream : ${RTSP_URL}`);
});

// ---- WS-Discovery (UDP 3702) ----
const DISCOVERY_ADDR = '239.255.255.250';
const DISCOVERY_PORT = 3702;
const udp = dgram.createSocket({ type: 'udp4', reuseAddr: true });

udp.on('message', (msg, rinfo) => {
	const text = msg.toString();
	if (!/Probe/i.test(text)) {
		return;
	}
	const idMatch = text.match(/<(?:\w+:)?MessageID[^>]*>([^<]+)<\/(?:\w+:)?MessageID>/i);
	const relates = idMatch ? idMatch[1].trim() : 'uuid:' + crypto.randomUUID();
	const seq = Date.now();
	const response = '<?xml version="1.0" encoding="UTF-8"?>' +
		`<env:Envelope xmlns:env="${NS.env}" xmlns:wsa="${NS.wsa}" xmlns:d="${NS.d}" xmlns:dn="${NS.dn}">` +
		'<env:Header>' +
		`<wsa:MessageID>uuid:${crypto.randomUUID()}</wsa:MessageID>` +
		`<wsa:RelatesTo>${relates.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</wsa:RelatesTo>` +
		'<wsa:To>http://schemas.xmlsoap.org/ws/2004/10/discovery/ws-discovery</wsa:To>' +
		`<d:AppSequence InstanceId="1" SequenceId="uuid:${crypto.randomUUID()}" MessageNumber="${seq}"/>` +
		'</env:Header><env:Body><d:ProbeMatches><d:ProbeMatch>' +
		`<wsa:EndpointReference><wsa:Address>${UUID}</wsa:Address></wsa:EndpointReference>` +
		'<d:Types>dn:NetworkVideoTransmitter</d:Types>' +
		'<d:Scopes>onvif://www.onvif.org/type/NetworkVideoTransmitter onvif://www.onvif.org/name/V380</d:Scopes>' +
		`<d:XAddrs>${XADDR}</d:XAddrs><d:MetadataVersion>1</d:MetadataVersion>` +
		'</d:ProbeMatch></d:ProbeMatches></env:Body></env:Envelope>';
	const buf = Buffer.from(response);
	udp.send(buf, 0, buf.length, rinfo.port, rinfo.address, () => {
		if (process.env.ONVIF_DEBUG) {
			console.log('[onvif] discovery reply ->', rinfo.address + ':' + rinfo.port, relates);
		}
	});
});

udp.on('error', (err) => {
	console.error('[onvif] UDP error:', err.message);
});

udp.bind(DISCOVERY_PORT, '0.0.0.0', () => {
	try {
		udp.addMembership(DISCOVERY_ADDR);
		console.log(`[onvif] WS-Discovery listening on UDP ${DISCOVERY_PORT}`);
	} catch (err) {
		console.error('[onvif] gagal join multicast:', err.message);
	}
});
