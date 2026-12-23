// Noise_IK_25519_ChaChaPoly_SHA256 for the connection and Noise_K_25519_ChaChaPoly_SHA256 for a push (Noise rev. 34),
// with node:crypto only. The app uses noise-java with the same protocol names; test/noise.test.ts checks this file
// against cacophony vectors.
import {
	createCipheriv,
	createDecipheriv,
	createHash,
	createHmac,
	createPrivateKey,
	createPublicKey,
	diffieHellman,
	generateKeyPairSync,
} from "node:crypto";

export const PROTOCOL_NAME = "Noise_IK_25519_ChaChaPoly_SHA256";
const SEAL_NAME = "Noise_K_25519_ChaChaPoly_SHA256";
const DHLEN = 32;
const HASHLEN = 32;
const TAGLEN = 16;
export const MAX_MESSAGE = 65535;

export type KeyPair = { publicKey: Buffer; privateKey: Buffer };

const PKCS8_X25519 = Buffer.from("302e020100300506032b656e04220420", "hex");
const SPKI_X25519 = Buffer.from("302a300506032b656e032100", "hex");

export function generateKeyPair(): KeyPair {
	const { publicKey, privateKey } = generateKeyPairSync("x25519");
	return {
		publicKey: publicKey.export({ type: "spki", format: "der" }).subarray(SPKI_X25519.length),
		privateKey: privateKey.export({ type: "pkcs8", format: "der" }).subarray(PKCS8_X25519.length),
	};
}

export function keyPairFromPrivate(privateKey: Buffer): KeyPair {
	if (privateKey.length !== 32) throw new Error("X25519 private key must be 32 bytes");
	const key = createPrivateKey({ key: Buffer.concat([PKCS8_X25519, privateKey]), format: "der", type: "pkcs8" });
	const publicKey = createPublicKey(key).export({ type: "spki", format: "der" }).subarray(SPKI_X25519.length);
	return { publicKey, privateKey: Buffer.from(privateKey) };
}

function dh(keyPair: KeyPair, publicKey: Buffer): Buffer {
	const shared = diffieHellman({
		privateKey: createPrivateKey({ key: Buffer.concat([PKCS8_X25519, keyPair.privateKey]), format: "der", type: "pkcs8" }),
		publicKey: createPublicKey({ key: Buffer.concat([SPKI_X25519, publicKey]), format: "der", type: "spki" }),
	});
	// A low-order public key gives an all-zero secret; refuse it rather than continue with a known key.
	if (shared.every((byte) => byte === 0)) throw new NoiseError("invalid public key");
	return shared;
}

const sha256 = (...parts: Buffer[]) => createHash("sha256").update(Buffer.concat(parts)).digest();
const hmac = (key: Buffer, ...parts: Buffer[]) => createHmac("sha256", key).update(Buffer.concat(parts)).digest();

function hkdf(chainingKey: Buffer, input: Buffer): [Buffer, Buffer] {
	const temp = hmac(chainingKey, input);
	const out1 = hmac(temp, Buffer.from([1]));
	const out2 = hmac(temp, out1, Buffer.from([2]));
	return [out1, out2];
}

export class NoiseError extends Error {}

function nonceBytes(n: bigint): Buffer {
	const nonce = Buffer.alloc(12);
	nonce.writeBigUInt64LE(n, 4);
	return nonce;
}

class CipherState {
	#k: Buffer | undefined;
	#n = 0n;
	constructor(k?: Buffer) {
		this.#k = k;
	}
	hasKey() {
		return this.#k !== undefined;
	}
	encrypt(ad: Buffer, plaintext: Buffer): Buffer {
		if (this.#k === undefined) return Buffer.from(plaintext);
		if (this.#n >= 0xffffffffffffffffn) throw new NoiseError("nonce exhausted");
		const cipher = createCipheriv("chacha20-poly1305", this.#k, nonceBytes(this.#n), { authTagLength: TAGLEN });
		cipher.setAAD(ad, { plaintextLength: plaintext.length });
		const out = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
		this.#n++;
		return out;
	}
	decrypt(ad: Buffer, ciphertext: Buffer): Buffer {
		if (this.#k === undefined) return Buffer.from(ciphertext);
		if (ciphertext.length < TAGLEN) throw new NoiseError("ciphertext too short");
		const decipher = createDecipheriv("chacha20-poly1305", this.#k, nonceBytes(this.#n), { authTagLength: TAGLEN });
		decipher.setAAD(ad, { plaintextLength: ciphertext.length - TAGLEN });
		decipher.setAuthTag(ciphertext.subarray(ciphertext.length - TAGLEN));
		let out: Buffer;
		try {
			out = Buffer.concat([decipher.update(ciphertext.subarray(0, ciphertext.length - TAGLEN)), decipher.final()]);
		} catch {
			throw new NoiseError("decryption failed");
		}
		this.#n++; // only after a successful decrypt, as the spec asks
		return out;
	}
}

class SymmetricState {
	ck: Buffer;
	h: Buffer;
	cipher = new CipherState();
	constructor(protocol: string) {
		const name = Buffer.from(protocol);
		this.h = name.length <= HASHLEN ? Buffer.concat([name, Buffer.alloc(HASHLEN - name.length)]) : sha256(name);
		this.ck = Buffer.from(this.h);
	}
	mixKey(input: Buffer) {
		const [ck, k] = hkdf(this.ck, input);
		this.ck = ck;
		this.cipher = new CipherState(k);
	}
	mixHash(data: Buffer) {
		this.h = sha256(this.h, data);
	}
	encryptAndHash(plaintext: Buffer): Buffer {
		const ciphertext = this.cipher.encrypt(this.h, plaintext);
		this.mixHash(ciphertext);
		return ciphertext;
	}
	decryptAndHash(ciphertext: Buffer): Buffer {
		const plaintext = this.cipher.decrypt(this.h, ciphertext);
		this.mixHash(ciphertext);
		return plaintext;
	}
	split(): [CipherState, CipherState] {
		const [k1, k2] = hkdf(this.ck, Buffer.alloc(0));
		return [new CipherState(k1), new CipherState(k2)];
	}
}

export type Transport = {
	/** Encrypts for the peer. */
	send: CipherState;
	/** Decrypts from the peer. */
	receive: CipherState;
	/** The handshake hash, for channel binding. */
	handshakeHash: Buffer;
	/** The peer's static public key. */
	remoteStatic: Buffer;
};

type Options = { prologue?: Buffer; ephemeral?: KeyPair };

/** IK initiator (the app): knows the responder's static key in advance. */
export class Initiator {
	#ss = new SymmetricState(PROTOCOL_NAME);
	#s: KeyPair;
	#rs: Buffer;
	#e: KeyPair;
	#done = false;
	constructor(s: KeyPair, rs: Buffer, options: Options = {}) {
		this.#s = s;
		this.#rs = rs;
		this.#e = options.ephemeral ?? generateKeyPair();
		this.#ss.mixHash(options.prologue ?? Buffer.alloc(0));
		this.#ss.mixHash(rs);
	}
	/** -> e, es, s, ss */
	writeMessage1(payload: Buffer): Buffer {
		const ss = this.#ss;
		ss.mixHash(this.#e.publicKey);
		ss.mixKey(dh(this.#e, this.#rs));
		const encryptedStatic = ss.encryptAndHash(this.#s.publicKey);
		ss.mixKey(dh(this.#s, this.#rs));
		const out = Buffer.concat([this.#e.publicKey, encryptedStatic, ss.encryptAndHash(payload)]);
		if (out.length > MAX_MESSAGE) throw new NoiseError("message too long");
		return out;
	}
	/** <- e, ee, se */
	readMessage2(message: Buffer): { payload: Buffer; transport: Transport } {
		if (this.#done) throw new NoiseError("handshake already finished");
		if (message.length < DHLEN + TAGLEN) throw new NoiseError("message too short");
		const ss = this.#ss;
		const re = message.subarray(0, DHLEN);
		ss.mixHash(re);
		ss.mixKey(dh(this.#e, re));
		ss.mixKey(dh(this.#s, re));
		const payload = ss.decryptAndHash(message.subarray(DHLEN));
		const [c1, c2] = ss.split();
		this.#done = true;
		return { payload, transport: { send: c1, receive: c2, handshakeHash: ss.h, remoteStatic: this.#rs } };
	}
}

/** IK responder (the VM). */
export class Responder {
	#ss = new SymmetricState(PROTOCOL_NAME);
	#s: KeyPair;
	#e: KeyPair;
	#re: Buffer | undefined;
	#rs: Buffer | undefined;
	constructor(s: KeyPair, options: Options = {}) {
		this.#s = s;
		this.#e = options.ephemeral ?? generateKeyPair();
		this.#ss.mixHash(options.prologue ?? Buffer.alloc(0));
		this.#ss.mixHash(s.publicKey);
	}
	/** -> e, es, s, ss. Returns the initiator's static key, which the caller checks before answering. */
	readMessage1(message: Buffer): { payload: Buffer; remoteStatic: Buffer } {
		if (message.length < DHLEN + DHLEN + TAGLEN + TAGLEN) throw new NoiseError("message too short");
		if (message.length > MAX_MESSAGE) throw new NoiseError("message too long");
		const ss = this.#ss;
		this.#re = Buffer.from(message.subarray(0, DHLEN));
		ss.mixHash(this.#re);
		ss.mixKey(dh(this.#s, this.#re));
		this.#rs = ss.decryptAndHash(message.subarray(DHLEN, DHLEN * 2 + TAGLEN));
		ss.mixKey(dh(this.#s, this.#rs));
		const payload = ss.decryptAndHash(message.subarray(DHLEN * 2 + TAGLEN));
		return { payload, remoteStatic: this.#rs };
	}
	/** <- e, ee, se */
	writeMessage2(payload: Buffer): { message: Buffer; transport: Transport } {
		if (this.#re === undefined || this.#rs === undefined) throw new NoiseError("read message 1 first");
		const ss = this.#ss;
		ss.mixHash(this.#e.publicKey);
		ss.mixKey(dh(this.#e, this.#re));
		ss.mixKey(dh(this.#e, this.#rs));
		const message = Buffer.concat([this.#e.publicKey, ss.encryptAndHash(payload)]);
		if (message.length > MAX_MESSAGE) throw new NoiseError("message too long");
		const [c1, c2] = ss.split();
		return { message, transport: { send: c2, receive: c1, handshakeHash: ss.h, remoteStatic: this.#rs } };
	}
}

/** One message without a handshake, from `from` to the owner of `to`: only they read it, and they know who wrote it. */
export function seal(from: KeyPair, to: Buffer, payload: Buffer, options: Options = {}): Buffer {
	const ss = new SymmetricState(SEAL_NAME);
	const e = options.ephemeral ?? generateKeyPair();
	ss.mixHash(options.prologue ?? Buffer.alloc(0));
	ss.mixHash(from.publicKey);
	ss.mixHash(to);
	ss.mixHash(e.publicKey);
	ss.mixKey(dh(e, to));
	ss.mixKey(dh(from, to));
	return Buffer.concat([e.publicKey, ss.encryptAndHash(payload)]);
}

/** Opens what `from` sealed for `to`. */
export function unseal(from: Buffer, to: KeyPair, message: Buffer, options: Options = {}): Buffer {
	if (message.length < DHLEN + TAGLEN) throw new NoiseError("message too short");
	const ss = new SymmetricState(SEAL_NAME);
	const e = message.subarray(0, DHLEN);
	ss.mixHash(options.prologue ?? Buffer.alloc(0));
	ss.mixHash(from);
	ss.mixHash(to.publicKey);
	ss.mixHash(e);
	ss.mixKey(dh(to, e));
	ss.mixKey(dh(to, from));
	return ss.decryptAndHash(message.subarray(DHLEN));
}
