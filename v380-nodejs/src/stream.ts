// import beamcoder = require('beamcoder');
import * as ffmpeg from 'fluent-ffmpeg';
import * as express from 'express';
import { Socket } from 'net';
import * as t from 'typebase';
import * as stream from 'stream';
import * as crypto from 'crypto';

interface IStreamInfo {
	id: number;
	stream: stream.PassThrough;
	hasIframe: boolean;
	_coll: IStreamInfo[];
}

const streamStruct = t.Struct.define([
	['type', t.ui8],
	['index', t.ui8],
	['totalFrame', t.ui16],
	['curFrame', t.ui16],
	['len', t.ui16],
]);

let curId = 0;
let width = 0;
let height = 0;
let fps = 0;
let serverPort = 0;
let audioBits = 8;
// AES-128-ECB untuk media terenkripsi (deviceVersion > 30), null = tanpa dekripsi
let aesDec: crypto.Decipher | null = null;
const app = express();

// Workaround, need to rewrite to start stream when first client connected
const TOTAL_PFRAME: number = 20;
let pFrame: Buffer[] = [];
let iFrame: Buffer;

export function init(listenPort: number, packet: any, mediaKey?: Buffer | null) {
	width = packet.width;
	height = packet.height;
	fps = packet.maybeFps;
	audioBits = packet.audioBits || 8;
	serverPort = listenPort;

	if (mediaKey) {
		aesDec = crypto.createDecipheriv('aes-128-ecb', mediaKey, null);
		aesDec.setAutoPadding(false);
	}

	console.log(`${width}x${height} @ ${fps} fps, decrypt=${!!mediaKey}, audioBits=${audioBits}`);

	app.listen(listenPort);
	console.log(`Server started at port ${serverPort}`);
}

// Baca TEPAT `size` byte dari socket.
// Penting: socket.read(n) bisa mengembalikan data parsial (terutama n >= 16KB),
// jadi harus diakumulasi sampai lengkap — kalau tidak, stream mendesinkronisasi.
export function readExact(sock: Socket, size: number): Promise<Buffer | null> {
	return new Promise((resolve) => {
		const chunks: Buffer[] = [];
		let got = 0;
		let settled = false;

		const cleanup = () => {
			sock.removeListener('end', onEnd);
			sock.removeListener('error', onErr);
		};
		const onEnd = () => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve(got > 0 ? Buffer.concat(chunks, got) : null);
		};
		const onErr = () => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve(null);
		};

		const attempt = () => {
			if (settled) return;
			if (sock.destroyed || sock.readableEnded) {
				settled = true;
				cleanup();
				resolve(null);
				return;
			}
			let data: Buffer | null;
			while (got < size) {
				data = sock.read(size - got);
				if (data === null) {
					break;
				}
				chunks.push(data);
				got += data.length;
			}
			if (got >= size) {
				settled = true;
				cleanup();
				resolve(Buffer.concat(chunks, size));
				return;
			}
			setTimeout(attempt, 0);
		};

		sock.on('end', onEnd);
		sock.on('error', onErr);
		attempt();
	});
}

function streamChunk(sock: Socket, size: number): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		readExact(sock, size).then((buf) => {
			if (buf === null) {
				reject(new Error('socket closed while reading stream chunk'));
				return;
			}
			resolve(buf);
		});
	});
}

const vidStreams: IStreamInfo[] = [];
const audStreams: IStreamInfo[] = [];
function createStream(collections: IStreamInfo[]) {
	const id = ++curId;
	const strm = new stream.PassThrough();
	(strm as any)._id = id;

	const info: IStreamInfo = {
		hasIframe: false,
		id,
		stream: strm,
		_coll: collections,
	};

	collections.push(info);
	return info;
}

function removeStream(strm: IStreamInfo) {
	const i = strm._coll.findIndex((v: IStreamInfo) => v.id === strm.id);
	if (i >= 0) {
		strm._coll.splice(i, 1);
	}
}

let videoPacketQueue: Buffer[] = [];
let audioPacketQueue: Buffer[] = [];

// Dekripsi AES-128-ECB: 64 dari setiap 80 byte pertama (sisa 16 byte tidak terenkripsi)
function decryptVideoPayload(payload: Buffer): Buffer {
	if (!aesDec) {
		return payload;
	}
	const dec = aesDec;
	const out = Buffer.from(payload);
	for (let off = 0; off + 64 <= out.length; off += 80) {
		for (let i = 0; i < 4; i++) {
			const s = off + i * 16;
			dec.update(out.slice(s, s + 16)).copy(out, s);
		}
	}
	return out;
}

// Dekripsi audio: seluruh byte yang kelipatan 16
function decryptAudioPayload(payload: Buffer): Buffer {
	if (!aesDec) {
		return payload;
	}
	const dec = aesDec;
	const out = Buffer.from(payload);
	const aligned = out.length - (out.length % 16);
	for (let off = 0; off < aligned; off += 16) {
		dec.update(out.slice(off, off + 16)).copy(out, off);
	}
	return out;
}

// Siapkan satu frame video utuh:
// buang header luar 16 byte (frameId:4, frameType:2, frameRate:2, timestamp:8),
// dekripsi bila perlu, lalu selaraskan ke start code Annex-B 00 00 00 01.
function prepareVideoFrame(raw: Buffer): Buffer {
	if (raw.length <= 16) {
		return Buffer.alloc(0);
	}

	let payload = raw.slice(16);
	if (aesDec) {
		payload = decryptVideoPayload(payload);
	}

	for (let i = 0; i + 2 < payload.length; i++) {
		if (payload[i] === 0 && payload[i + 1] === 0 && payload[i + 2] === 1) {
			// 00 00 01 -> 00 00 00 01 (prepend 0 juga menangani kasus 00 00 00 01)
			return Buffer.concat([Buffer.from([0]), payload.slice(i)]);
		}
	}

	return payload;
}

export async function handleStream(packet: Buffer, sock: Socket) {
	const streamPacket = streamStruct.unpack(new t.Pointer(packet, 1));

	if (streamPacket.len > 20000 || !streamPacket.totalFrame || streamPacket.curFrame >= streamPacket.totalFrame) {
		console.error(`Sanity check failed (total=${streamPacket.totalFrame} cur=${streamPacket.curFrame} len=${streamPacket.len}), bailing out`);
		return;
	}
	const streamData = await streamChunk(sock, streamPacket.len);

	switch (streamPacket.type) {
		case 0x00: // Probably I-frame
			videoPacketQueue.push(streamData);
			if (streamPacket.curFrame === streamPacket.totalFrame - 1) {
				// console.log('i frame');
				const concatBuff = prepareVideoFrame(Buffer.concat(videoPacketQueue));
				videoPacketQueue = [];
				iFrame = concatBuff;
				pFrame = [];
				for (const s of vidStreams) {
					s.stream.write(concatBuff);
				}
			}
			break;
		case 0x01: // Probably P-frame
			// Video
			videoPacketQueue.push(streamData);
			if (streamPacket.curFrame === streamPacket.totalFrame - 1) {
				// console.log('p frame');
				const concatBuff = prepareVideoFrame(Buffer.concat(videoPacketQueue));
				videoPacketQueue = [];
				if (pFrame.length <= TOTAL_PFRAME) {
					pFrame.push(concatBuff);
				}

				for (const s of vidStreams) {
					if (s.hasIframe) {
						s.stream.write(concatBuff);
					}
				}
			}
			break;

		case 0x16:
		case 0x1a:
			// Audio. 0x16 = firmware lama (header 20 byte / 16 byte),
			// 0x1a = firmware baru: header luar 16 byte + payload terenkripsi
			audioPacketQueue.push(streamData);
			if (streamPacket.curFrame === streamPacket.totalFrame - 1) {
				const concatBuff = Buffer.concat(audioPacketQueue);
				audioPacketQueue = [];
				// header luar 16 byte (0x1a / audioBits=16) atau 20 byte (firmware lama)
				const headerLen = streamPacket.type === 0x16 && audioBits !== 16 ? 20 : 16;
				let payload = concatBuff.length > headerLen ? concatBuff.slice(headerLen) : concatBuff;
				if (aesDec) {
					payload = decryptAudioPayload(payload);
				}
				for (const s of audStreams) {
					s.stream.write(payload);
				}
			}
			break;

		default:
			console.log('unknown type', streamPacket.type);
	}
}

app.get('/audio/:filename', (req, res) => {
	const newStream = createStream(audStreams);

	res.contentType('flv');
	const f = ffmpeg()
		.format('flv')
		.input(newStream.stream)
		.withInputOption(['-f s16le', '-ar 8000', '-acodec adpcm_ima_ws', '-ac 1'])
		.noVideo()
		.audioBitrate('32k')
		.audioCodec('aac')
		.audioFrequency(8000)
		.audioChannels(1)

	f
		.on('end', () => {
			removeStream(newStream);
		})
		.on('error', (err) => {
			console.log(err.message);
			removeStream(newStream);
		})
		.pipe(res, { end: true });

	console.log(f._getArguments());
});

app.get('/video/:filename', (req, res) => {
	const newStream = createStream(vidStreams);
	if (iFrame) {
		newStream.stream.write(iFrame);
		for (const frame of pFrame) {
			newStream.stream.write(frame);
		}
	}
	newStream.hasIframe = true;

	res.contentType('flv');
	const f = ffmpeg()
		// input
		.input(newStream.stream)
		.withInputOption(['-vcodec h264', '-probesize 32', '-formatprobesize 0', '-avioflags direct', '-flags low_delay'])
		.withInputFPS(fps)
		// Endpoint ini sengaja video-only: menggabungkan input audio HTTP di muxer
		// membuat FLV macet setelah burst (interleaving block). Audio gloss dari
		// /audio/stream.flv dipisah; RTSP saat ini juga video-only.
		// .input(`http://localhost:${serverPort}/audio/stream.flv`)
		// output
		.format('flv')
		.flvmeta()
		// .size(`${width}x${height}`)
		// .videoBitrate('512k')
		// .videoCodec('libx264')
		.videoCodec('copy')
		.fps(fps)
		.noAudio();

	f
		.on('end', () => {
			removeStream(newStream);
			console.log(`Stream ${newStream.id} stopped`);
		})
		.on('error', (err) => {
			console.log(err.message);
			removeStream(newStream);
			console.log(`Stream ${newStream.id} stopped with error`);
		})
		.pipe(res, { end: true });

	console.log(`Stream ${newStream.id} started`);
	console.log(f._getArguments());
});
