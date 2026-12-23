import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { generateKeyPair, Initiator, keyPairFromPrivate, NoiseError, PROTOCOL_NAME, Responder, seal, unseal } from "../src/noise.ts";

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

test("wrong responder key fails, tampering fails", () => {
	const server = generateKeyPair();
	const other = generateKeyPair();
	const client = generateKeyPair();
	const m1 = new Initiator(client, other.publicKey).writeMessage1(Buffer.from("hi"));
	assert.throws(() => new Responder(server).readMessage1(m1), NoiseError);

	const i = new Initiator(client, server.publicKey);
	const r = new Responder(server);
	r.readMessage1(i.writeMessage1(Buffer.alloc(0)));
	const { message, transport } = r.writeMessage2(Buffer.from("ok"));
	const { transport: t } = i.readMessage2(message);
	const c = t.send.encrypt(Buffer.alloc(0), Buffer.from("secret"));
	c[3] = (c[3] ?? 0) ^ 1;
	assert.throws(() => transport.receive.decrypt(Buffer.alloc(0), c), NoiseError);
});
