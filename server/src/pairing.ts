// What the QR Code of `bot pair` carries: everything the app needs for its first connection. The format is in the
// app-protocol skill.

/** `bot://pair?v=1&url=…&key=…&code=…`: the service's public WebSocket address, the VM's Noise public key
 * (base64url, no padding) and the one-time code (8 digits). */
export function pairingLink(url: string, publicKey: Uint8Array, code: string) {
	const params = new URLSearchParams({ v: "1", url, key: Buffer.from(publicKey).toString("base64url"), code: code.replace(/\D/g, "") });
	return `bot://pair?${params}`;
}
