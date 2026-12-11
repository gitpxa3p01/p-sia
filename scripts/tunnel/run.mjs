import { spawn } from "node:child_process";
import { Redis } from "@upstash/redis";
// start-with-tunnel.ts
const PORT = process.env.PORT || "7860";
const TUNNEL_KEY = process.env.TUNNEL_KEY || "gh:temp-server:url";
const TTL_SECONDS = Number(process.env.TUNNEL_TTL || 4200);
const TTL_MILLISECONDS = TTL_SECONDS * 1e3;
const TUNNEL_URL_RE = /https:\/\/(?!api\.)[-a-z0-9]+\.trycloudflare\.com/;
let tunnel;
let app;
let redis;
let shuttingDown = false;
function waitForTunnelUrl(proc, timeoutMs = 3e4) {
	return new Promise((resolve, reject) => {
		let buffer = "";
		let settled = false;
		const finish = (fn) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			fn();
		};
		const onData = (chunk) => {
			const text = chunk.toString();
			process.stdout.write(text);
			if (settled) return;
			buffer += text;
			const match = buffer.match(TUNNEL_URL_RE);
			if (match) finish(() => resolve(match[0]));
		};
		proc.stdout?.on("data", onData);
		proc.stderr?.on("data", onData);
		proc.on("exit", (code) => {
			finish(() => reject(/* @__PURE__ */ new Error(`cloudflared exited early with code ${code}`)));
		});
		const timer = setTimeout(() => {
			finish(() => reject(/* @__PURE__ */ new Error("Timed out waiting for cloudflared URL")));
		}, timeoutMs);
	});
}
async function waitForApp(proc, timeoutMs = 6e4) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (proc.exitCode !== null || proc.signalCode !== null) throw new Error(`App exited early (code ${proc.exitCode}, signal ${proc.signalCode})`);
		try {
			await fetch(`http://127.0.0.1:${PORT}/`, { signal: AbortSignal.timeout(2e3) });
			return;
		} catch {}
		await new Promise((r) => setTimeout(r, 500));
	}
	throw new Error(`App did not respond on port ${PORT} within ${timeoutMs / 1e3}s`);
}
async function shutdown(code = 0) {
	if (shuttingDown) return;
	shuttingDown = true;
	try {
		tunnel?.kill();
		app?.kill();
	} catch {}
	if (redis) try {
		await Promise.race([redis.del(TUNNEL_KEY), new Promise((r) => setTimeout(r, 3e3))]);
	} catch {}
	process.exit(code);
}
async function main() {
	process.on("SIGINT", () => void shutdown(0));
	process.on("SIGTERM", () => void shutdown(0));
	console.log("Starting cloudflared tunnel...");
	tunnel = spawn("cloudflared", [
		"tunnel",
		"--url",
		`http://127.0.0.1:${PORT}`
	], { stdio: [
		"ignore",
		"pipe",
		"pipe"
	] });
	tunnel.on("exit", (code) => {
		console.error("cloudflared exited");
		shutdown(code ?? 1);
	});
	const publicUrl = await waitForTunnelUrl(tunnel);
	console.log("\n==============================================");
	console.log("PUBLIC URL:", publicUrl);
	console.log("==============================================\n");
	console.log("Starting Elysia app...");
	app = spawn("bun", ["run", "start:server"], {
		stdio: "inherit",
		env: {
			...process.env,
			NODE_ENV: "production",
			IS_GH: "1",
			PORT,
			PUBLIC_TUNNEL_URL: publicUrl,
			PUBLIC_URL: publicUrl,
			TUNNEL_KEY,
			...TTL_SECONDS ? { TTL_SECONDS: `${TTL_SECONDS}` } : {},
			...TTL_MILLISECONDS ? { TTL_MILLISECONDS: `${TTL_MILLISECONDS}` } : {}
		}
	});
	app.on("exit", (code) => {
		console.error("Elysia app exited");
		shutdown(code ?? 0);
	});
	await waitForApp(app);
	if (process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN) try {
		redis = new Redis({
			url: process.env.UPSTASH_REDIS_REST_URL,
			token: process.env.UPSTASH_REDIS_REST_TOKEN
		});
		await redis.set(TUNNEL_KEY, publicUrl, { ex: TTL_SECONDS });
		console.log(`Saved URL to Redis key "${TUNNEL_KEY}" (TTL ${TTL_SECONDS}s)`);
	} catch {}
	console.log("SERVER READY");
}
main().catch(async (err) => {
	console.error(err);
	await shutdown(1);
});
export {};
