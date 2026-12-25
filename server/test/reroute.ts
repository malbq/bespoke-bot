// Loaded before a program of the end-to-end tests (`node --import`): what it asks the internet goes to the test's own
// server, with the host as the first part of the path. So the real code runs, and nothing leaves this machine.
const real = globalThis.fetch;
globalThis.fetch = (input, init) => {
	const url = new URL(String(input));
	return real(url.hostname === "127.0.0.1" ? url : `${process.env.TEST_INTERNET}/${url.host}${url.pathname}${url.search}`, init);
};

// It never outlives the test that started it, even one that was killed.
process.on("disconnect", () => process.exit());
process.channel?.unref();
