import { argv } from 'process';
import * as crypto from 'crypto';
import * as discovery from './discovery';
import * as t from 'typebase';
import * as net from 'net';
import * as fs from 'fs';
import { promisify } from 'util';
import { handleStream, init, readExact } from './stream';

const readFileAsync = promisify(fs.readFile);
const statAsync = promisify(fs.stat);

const loginStruct = t.Struct.define([
	['command', t.i32],
	['unknown1', t.ui32], // 120 = login LAN (user@49, pw@81); 1022 = layout cloud (user@71, pw@103) -> 1011
	['unknown2', t.ui8], // versi protokol: firmware ini menerima >=31 (2 -> balasan -100)
	['unknown3', t.ui32],
	['deviceId', t.ui32], // 10 = LoginFromServerEX, 11 = LoginFromMRServerEX, 1=our
	['hostDateTime', t.List.define(t.ui8, 32)], // optional - maybe related to unk1/2, on v380 pc this is a domain name
	['username', t.List.define(t.ui8, 32)],
	['password', t.List.define(t.ui8, 32)], // consists of randomkey:password
]);

const streamLoginLanStruct = t.Struct.define([
	['command', t.i32],
	['deviceId', t.ui32],   // 4:  +292
	['unknown1', t.ui32],   // 8:  +284    = HSPI_V_StartPreview a4
	['maybeFps', t.ui16],   // 12: hardcoded to 20
	['authTicket', t.ui32], // 14: +304
	['unknown3', t.ui32],   // 18: unused
	['unknown4', t.ui32],   // 22: *(+344) == !0 + 4096 (v14 + 4096) "0x1001" audio related?
	['resolution', t.ui32], // 26: +288    = 0 = LowRes, 1 = HiRes
	['unknown6', t.ui32],   // 30: unused
]);

const streamLoginCloudStruct = t.Struct.define([
	['command', t.i32],
	['unknown1', t.ui32],   // 1022
	['domain', t.List.define(t.ui8, 32)],
	['unknown2', t.List.define(t.ui8, 18)],
	['camPort', t.ui16],    // 58: v15 + 180 = 0x60 0x22 0x31 0x37 "8800"
	['unknown3', t.ui16],   // 60: This is not used (corrupted overlapped with domain/padding)
	['deviceId', t.ui32],   // 62: v51
	['authTicket', t.ui32], // 66: v49
	['session', t.ui32],    // 70: v52
	['unknown4', t.ui32],   // 74: v57 = 0
	['unknown5', t.ui8],    // 78: = 20 hardcoded
	['unknown6', t.ui32],   // 79: v14 = 0x1001
	['unknown7', t.ui32],   // 83: v56 = 0
]);

const streamStartStruct = t.Struct.define([
	['command', t.i32],
	['unknown1', t.ui32],
]);

const loginRespStruct = t.Struct.define([
	['command', t.i32],
	['loginResult', t.i32],
	['resultValue', t.i32],
	['version', t.ui8],
	['authTicket', t.ui32],
	['session', t.ui32],
	['deviceType', t.ui8],
	['camType', t.ui8],
	['vendorId', t.ui16],
	['isDomainExists', t.ui16],
	['domain', t.List.define(t.ui8, 32)],
	['recDevId', t.i32],
	['nChannels', t.ui8],
	['nAudioPri', t.ui8],
	['nVideoPri', t.ui8],
	['nSpeaker', t.ui8],
	['nPtzPri', t.ui8],
	['nReversePri', t.ui8],
	['nPtzXPri', t.ui8],
	['nPtzXCount', t.ui8],
	['settings', t.List.define(t.ui8, 32)],
	['panoX', t.ui16],
	['panoY', t.ui16],
	['panoRad', t.ui16], // 107
	['unknown1', t.ui32],
	['canUpdateDevice', t.ui32], // 112 (canUpdateDevice = [112] == 2)
]);

// Respons stream login = tepat 32 byte (diukur dari firmware ini)
const streamLogin301RespStruct = t.Struct.define([
	['command', t.i32],
	['v21', t.i32],
	['maybeFps', t.ui16], // 8: communicationVersion (=20)
	['width', t.ui32],
	['height', t.ui32],
	['maxPackSize', t.ui32],
	['audioFreq', t.ui8],
	['audioBits', t.ui8], // 16 -> header audio 16 byte + blok IMA-ADPCM
	['audioChannels', t.ui8],
]);

interface IConfigFile {
	id: string;
	ip?: string;
	port?: number;
	username: string;
	password: string;
	serverPort: number;
}

if (0) {
	console.log(loginStruct, loginRespStruct, streamLoginCloudStruct, streamLoginLanStruct, streamLogin301RespStruct);
}

function generatePassword(password: string) {
	const generateRandomPrintable = (length: number) => {
		const set = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz1234567890!@#$%^&*()_+-=';
		let s = '';

		for (let i = 0; i < length; i++) {
			s += set[Math.floor(Math.random() * set.length)];
		}

		return s;
	}

	const nBlockLen = 16;
	const randomKey = generateRandomPrintable(nBlockLen);
	const staticKey = 'macrovideo+*#!^@';
	const pad = Buffer.alloc(nBlockLen - (password.length % nBlockLen), 0);

	const cipher1 = crypto.createCipheriv('aes-128-ecb', staticKey, null);
	const cipher2 = crypto.createCipheriv('aes-128-ecb', randomKey, null);

	cipher1.setAutoPadding(true);
	const catBuff = Buffer.concat([Buffer.from(password), pad]);

	const res1 = cipher1.update(catBuff);
	const res2 = cipher2.update(res1);

	return Buffer.concat([Buffer.from(randomKey), res2]);
}

// aesKey media = ticket(u32 LE) + 0x618123462c14795c(u64 LE) + 0x82800df0(u32 LE)
// dipakai saat deviceVersion > 30 (media terenkripsi AES-128-ECB)
function generateMediaKey(ticket: number): Buffer {
	const key = Buffer.alloc(16);
	key.writeUInt32LE(ticket, 0); // authTicket sudah ui32 (unsigned)
	key.writeUInt32LE(0x2c14795c, 4); // low  dword 0x618123462c14795c
	key.writeUInt32LE(0x61812346, 8); // high dword
	key.writeUInt32LE(0x82800df0, 12);
	return key;
}

async function entry() {
	if (argv.indexOf('discover') >= 0) {
		console.log('Discovering...');
		const res = discovery.discover();
		console.log(res);
		return;
	}

	try {
		await statAsync('./config.json');
	} catch (err) {
		console.error('Please create config.json file, see config.example.json');
		return;
	}

	try {
		const confRaw = await readFileAsync('./config.json');
		const conf: IConfigFile = JSON.parse(confRaw.toString());

		if (!conf.ip) {
			const discRes = await discovery.discover();
			console.log(discRes);
			// TODO: assign IP address after discovery
		}

		const host = conf.ip;
		const port = conf.port || 8800;
		const socketAuth = net.connect({
			host,
			port,
		});

		socketAuth.setTimeout(5000);
		socketAuth.on('timeout', () => {
			console.error('Login timeout');
			socketAuth.destroy();
		});
		socketAuth.on('error', (err) => {
			console.error('Login socket error:', err.message);
		});

		socketAuth.on('connect', () => {
			const buff = Buffer.alloc(256);
			const loginReq = new t.Pointer(buff, 0);

			const loginReqData = {
				command: 1167,
				deviceId: Buffer.from(conf.id),
				unknown1: 120,
				unknown2: 31,
				unknown3: 1,
				hostDateTime: [],
				username: Buffer.from(conf.username),
				password: generatePassword(conf.password),
			}

			loginStruct.pack(loginReq, loginReqData);
			socketAuth.write(buff);
		});

		// Respons login = tepat 256 byte, tapi TCP bisa memecahnya jadi beberapa segmen
		let authResp = Buffer.alloc(0);
		socketAuth.on('data', (data) => {
			authResp = Buffer.concat([authResp, data]);
			if (authResp.length < 256) {
				return;
			}

			const loginResp = loginRespStruct.unpack(new t.Pointer(authResp.slice(0, 256)));

			if (loginResp.command !== 1168 || loginResp.loginResult !== 1001) {
				if (loginResp.loginResult === 1011) {
					console.error('Invalid username');
				} else if (loginResp.loginResult === 1012) {
					console.error('Invalid password');
				} else if (loginResp.loginResult === 1018) {
					console.error('Invalid device id');
				} else {
					console.error(`Login failed: cmd=${loginResp.command} result=${loginResp.loginResult}`);
				}
				socketAuth.destroy();
				return;
			}

			console.log(`Camera logged in (deviceVersion=${loginResp.version} ticket=${loginResp.authTicket})`);
			socketAuth.destroy();

			// deviceVersion > 30 -> stream media terenkripsi AES-128-ECB
			const mediaKey = loginResp.version > 30 ? generateMediaKey(loginResp.authTicket) : null;
			startStreaming(conf, loginResp, mediaKey);
		});
	} catch (err) {
		console.error(err);
	}
}

entry().catch((err) => {
	console.error(err);
})

function startStreaming(conf: IConfigFile, resp: any, mediaKey: Buffer | null) {
	let stage = 0;
	let respBuff = Buffer.alloc(0);
	const buff = Buffer.alloc(256);
	const socketStream = net.connect({
		host: conf.ip,
		port: conf.port || 8800,
	});

	socketStream.setTimeout(5000);
	socketStream.setNoDelay(true); // Disable nagle algorithm

	socketStream.on('connect', () => {
		const streamLoginLanReq = new t.Pointer(buff, 0);

		const streamLoginLanData = {
			command: 301,
			deviceId: Buffer.from(conf.id),
			unknown1: 0,
			maybeFps: 20, // hardcoded in HSPC_PreviewDLL.dll, maybe fps?
			authTicket: resp.authTicket,
			unknown4: 4096 + 1, // not sure (maybe audio buffer)
			resolution: 1,
		}

		streamLoginLanStruct.pack(streamLoginLanReq, streamLoginLanData);
		socketStream.write(buff);
	});

	socketStream.on('readable', () => {
		if (stage === 0) {
			let data = null;

			data = socketStream.read(socketStream.readableLength);
			if (data === null) {
				return;
			}

			// Respons stream login = tepat 32 byte, akumulasi dulu jika terpecah
			respBuff = Buffer.concat([respBuff, data]);
			if (respBuff.length < 32) {
				return;
			}

			const streamLoginResp = streamLogin301RespStruct.unpack(new t.Pointer(respBuff))
			if (streamLoginResp.command !== 401) {
				throw new Error(`Login response: expected 401, got ${streamLoginResp.command}`);
			}

			if (streamLoginResp.v21 === -11 || streamLoginResp.v21 === -12) {
				console.error(`Login response: unsupported ${streamLoginResp.v21}, continuing`);
			} else if (streamLoginResp.v21 !== 402 && streamLoginResp.v21 !== 1001) {
				throw new Error(`Login response: unsupported ${streamLoginResp.v21}`);
			}

			// Sisa byte di luar 32 byte respons login bisa berisi paket stream pertama.
			// Simpan, jangan dibuang.
			if (respBuff.length > 32) {
				leftover = Buffer.concat([leftover, respBuff.slice(32)]);
				respBuff = respBuff.slice(0, 32);
			}

			const streamStartReq = new t.Pointer(buff, 0);
			const streamStartData = {
				command: 303,
				unknown1: streamLoginResp.v21,
			}

			streamStartStruct.pack(streamStartReq, streamStartData);
			socketStream.write(buff);

			stage++;
			init(conf.serverPort, streamLoginResp, mediaKey);
			readStreamPacket(socketStream);
		} else if (stage === 1) {
			// readStreamPacket(socketStream);
		}
	});

	socketStream.on('end', (hadErr) => {
		console.log('Stream socket closed', hadErr);
	})

	socketStream.on('error', (err) => {
		console.error(err);
	});
}

// Sisa byte yang sudah terbaca dari socket tapi belum diproses (bisa berisi
// paket stream pertama yang datang bersamaan dengan respons login).
let leftover = Buffer.alloc(0);

async function readStreamPacket(socketStream: net.Socket) {
	// Ambil sisa byte dari bacaan login dulu, lengkapi sampai 12 byte.
	let data: Buffer | null = leftover.length > 0 ? leftover : null;
	leftover = Buffer.alloc(0);

	if (data === null || data.length < 12) {
		const need = data === null ? 12 : 12 - data.length;
		const more = await readExact(socketStream, need);
		if (more === null) {
			// socket tertutup; simpan apa yang ada agar tidak hilang
			leftover = data !== null ? data : leftover;
			if (socketStream.destroyed || socketStream.readableEnded) {
				return;
			}
			setTimeout(() => {
				readStreamPacket(socketStream);
			}, 0);
			return;
		}
		data = data === null ? more : Buffer.concat([data, more]);
	}

	const packet = data.slice(0, 12);
	leftover = data.slice(12);

	if (packet[0] === 0x7f) {
		try {
			await handleStream(packet, socketStream);
		} catch (err) {
			console.error('Stream packet error:', (err as Error).message);
		}
	} else if (packet[0] === 0x1f) {
		console.error('Unparsed 0x1f data');
	} else if (packet[0] === 0x6f) {
		// Should sleep(20 ms)
	} else {
		console.error('Unknown data: ' + packet[0]);
	}

	setTimeout(() => {
		readStreamPacket(socketStream);
	}, 0);
}
