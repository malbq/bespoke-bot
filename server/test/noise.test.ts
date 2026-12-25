import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as fc from "fast-check";
import {
	generateKeyPair,
	Initiator,
	keyPairFromPrivate,
	MAX_MESSAGE,
	NoiseError,
	PROTOCOL_NAME,
	Responder,
	seal,
	unseal,
} from "../src/noise.ts";

// Vector from cacophony (vectors/cacophony.txt), filtered to this protocol.
const { vectors } = JSON.parse(readFileSync(new URL("./fixtures/cacophony-ik-sha256.json", import.meta.url), "utf8"));
const hex = (s: string) => Buffer.from(s, "hex");

test("cacophony vector: Noise_IK_25519_ChaChaPoly_SHA256", () => {
	const v = vectors.find((x: { protocol_name: string }) => x.protocol_name === PROTOCOL_NAME);
	assert.ok(v, "vector present");
	const initiator = new Initiator(keyPairFromPrivate(hex(v.init_static)), hex(v.init_remote_static), {
		prologue: hex(v.init_prologue),
		ephemeral: keyPairFromPrivate(hex(v.init_ephemeral)),
	});
	const responder = new Responder(keyPairFromPrivate(hex(v.resp_static)), {
		prologue: hex(v.resp_prologue),
		ephemeral: keyPairFromPrivate(hex(v.resp_ephemeral)),
	});
	const [m1, m2, ...rest] = v.messages;
	const c1 = initiator.writeMessage1(hex(m1.payload));
	assert.equal(c1.toString("hex"), m1.ciphertext);
	const r1 = responder.readMessage1(c1);
	assert.equal(r1.payload.toString("hex"), m1.payload);
	assert.deepEqual(r1.remoteStatic, keyPairFromPrivate(hex(v.init_static)).publicKey);
	const w2 = responder.writeMessage2(hex(m2.payload));
	assert.equal(w2.message.toString("hex"), m2.ciphertext);
	const r2 = initiator.readMessage2(w2.message);
	assert.equal(r2.payload.toString("hex"), m2.payload);
	assert.equal(r2.transport.handshakeHash.toString("hex"), v.handshake_hash);
	assert.equal(w2.transport.handshakeHash.toString("hex"), v.handshake_hash);
	// Transport messages alternate, initiator first.
	rest.forEach((m: { payload: string; ciphertext: string }, i: number) => {
		const [from, to] = i % 2 === 0 ? [r2.transport, w2.transport] : [w2.transport, r2.transport];
		const c = from.send.encrypt(Buffer.alloc(0), hex(m.payload));
		assert.equal(c.toString("hex"), m.ciphertext, `transport message ${i}`);
		assert.equal(to.receive.decrypt(Buffer.alloc(0), c).toString("hex"), m.payload);
	});
});

test("cacophony vector: Noise_K_25519_ChaChaPoly_SHA256, the one message of a push", () => {
	const [v] = JSON.parse(readFileSync(new URL("./fixtures/cacophony-k-sha256.json", import.meta.url), "utf8")).vectors;
	const from = keyPairFromPrivate(hex(v.init_static));
	const to = keyPairFromPrivate(hex(v.resp_static));
	const [{ payload, ciphertext }] = v.messages;
	const prologue = hex(v.init_prologue);
	const sealed = seal(from, to.publicKey, hex(payload), { prologue, ephemeral: keyPairFromPrivate(hex(v.init_ephemeral)) });
	assert.equal(sealed.toString("hex"), ciphertext);
	assert.equal(unseal(from.publicKey, to, sealed, { prologue }).toString("hex"), payload);
	// Someone else cannot read it, nor write one that seems to come from us.
	assert.throws(() => unseal(from.publicKey, generateKeyPair(), sealed, { prologue }), NoiseError);
	assert.throws(() => unseal(from.publicKey, to, seal(generateKeyPair(), to.publicKey, hex(payload))), NoiseError);
});

const none = Buffer.alloc(0);
function connected() {
	const [client, server] = [generateKeyPair(), generateKeyPair()];
	const initiator = new Initiator(client, server.publicKey);
	const responder = new Responder(server);
	const m1 = initiator.writeMessage1(Buffer.from("oi"));
	responder.readMessage1(m1);
	const { message: m2, transport: vm } = responder.writeMessage2(Buffer.from("ok"));
	return { client, server, m1, m2, app: initiator.readMessage2(m2).transport, vm };
}

test("a message for another key does not open", () => {
	const { m1 } = connected();
	assert.throws(() => new Responder(generateKeyPair()).readMessage1(m1), NoiseError);
	const { app } = connected();
	assert.throws(() => connected().vm.receive.decrypt(none, app.send.encrypt(none, Buffer.from("oi"))), NoiseError);
});

test("one bit changed anywhere, or a piece missing, and nothing opens", async () => {
	const { client, server, m1 } = connected();
	const vm = generateKeyPair();
	const sealed = seal(vm, client.publicKey, Buffer.from("aviso"));
	const opens: [Buffer, (m: Buffer) => unknown][] = [
		[m1, (m) => new Responder(server).readMessage1(m)],
		[sealed, (m) => unseal(vm.publicKey, client, m)],
	];
	for (const [good, open] of opens) {
		open(good);
		await fc.assert(
			fc.property(fc.nat(good.length * 8 - 1), (bit) => {
				// X25519 ignores the last bit of a key, but the handshake hash does not.
				const bad = Buffer.from(good);
				bad[bit >> 3]! ^= 1 << (bit & 7);
				assert.throws(() => open(bad), NoiseError);
			}),
		);
		for (let length = 0; length < good.length; length++) assert.throws(() => open(good.subarray(0, length)), NoiseError);
	}
});

test("the answer of the handshake opens once, whole, and only for who asked", () => {
	const [client, server] = [generateKeyPair(), generateKeyPair()];
	const initiator = new Initiator(client, server.publicKey);
	const responder = new Responder(server);
	assert.throws(() => responder.writeMessage2(none), NoiseError, "nothing to answer yet");
	responder.readMessage1(initiator.writeMessage1(none));
	const { message } = responder.writeMessage2(none);
	const other = new Initiator(client, server.publicKey);
	other.writeMessage1(none);
	assert.throws(() => other.readMessage2(message), NoiseError);
	assert.throws(() => initiator.readMessage2(message.subarray(0, 40)), NoiseError);
	initiator.readMessage2(message);
	assert.throws(() => initiator.readMessage2(message), NoiseError);
});

test("a message repeated, skipped or changed is refused, and the right one still opens after it", () => {
	const { app, vm } = connected();
	const [first, second] = ["um", "dois"].map((text) => app.send.encrypt(none, Buffer.from(text)));
	assert.throws(() => vm.receive.decrypt(none, second!), NoiseError, "out of order");
	const changed = Buffer.from(first!);
	changed[0]! ^= 1;
	assert.throws(() => vm.receive.decrypt(none, changed), NoiseError);
	assert.throws(() => vm.receive.decrypt(none, first!.subarray(0, 15)), NoiseError);
	assert.equal(vm.receive.decrypt(none, first!).toString(), "um");
	assert.throws(() => vm.receive.decrypt(none, first!), NoiseError, "a replay");
	assert.equal(vm.receive.decrypt(none, second!).toString(), "dois");
	// Each way has its own key: what one side sent is not taken back as the other's.
	assert.throws(() => app.receive.decrypt(none, app.send.encrypt(none, Buffer.from("eco"))), NoiseError);
});

test("a public key that gives a secret anyone knows is refused", () => {
	const low = [
		"0000000000000000000000000000000000000000000000000000000000000000",
		"0100000000000000000000000000000000000000000000000000000000000000",
		"ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
	];
	for (const key of low.map(hex)) {
		assert.throws(() => new Initiator(generateKeyPair(), key).writeMessage1(none), NoiseError);
		assert.throws(() => new Responder(generateKeyPair()).readMessage1(Buffer.concat([key, Buffer.alloc(64)])), NoiseError);
		assert.throws(() => seal(generateKeyPair(), key, none), NoiseError);
	}
});

test("a message holds what fits in 65535 bytes, and no more", () => {
	const { client, server } = connected();
	const room = MAX_MESSAGE - 32 - 48 - 16;
	const largest = new Initiator(client, server.publicKey).writeMessage1(Buffer.alloc(room));
	assert.equal(new Responder(server).readMessage1(largest).payload.length, room);
	assert.throws(() => new Initiator(client, server.publicKey).writeMessage1(Buffer.alloc(room + 1)), NoiseError);
});
