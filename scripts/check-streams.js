/* eslint-disable no-console */

const { channels } = require("../addon");

async function getJson(url) {
    const res = await fetch(url, { headers: { Accept: "application/json" } });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return res.json();
}

async function getText(url) {
    const res = await fetch(url, { headers: { Accept: "*/*" } });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return res.text();
}

async function getRange(url) {
    const res = await fetch(url, { headers: { Range: "bytes=0-0" } });
    if (![200, 206].includes(res.status)) throw new Error(`HTTP ${res.status} for ${url}`);
    return true;
}

function describeFetchError(e) {
    const parts = [];
    if (e && e.name) parts.push(e.name);
    if (e && e.message) parts.push(e.message);
    if (e && e.cause) {
        const c = e.cause;
        if (c.code) parts.push(`cause=${c.code}`);
        else if (c.message) parts.push(`cause=${c.message}`);
    }
    return parts.join(" ");
}

async function canReach(url) {
    try {
        const res = await fetch(url, { headers: { Accept: "*/*" } });
        return res.ok;
    } catch {
        return false;
    }
}

async function startEphemeralServer() {
    const { startServer } = require("../server");
    const host = "127.0.0.1";
    for (let i = 0; i < 30; i += 1) {
        const port = 17000 + Math.floor(Math.random() * 2000);
        const publicUrl = `http://${host}:${port}`;
        try {
            const { server } = await startServer({ host, port, publicUrl });
            return { baseUrl: publicUrl, close: () => new Promise((r) => server.close(r)) };
        } catch (e) {
            const msg = String(e && e.message ? e.message : e);
            if (msg.includes("EADDRINUSE")) continue;
            if (msg.includes("EPERM")) throw e;
            continue;
        }
    }
    throw new Error("failed to start ephemeral server (no free port found)");
}

async function main() {
    const configured = (process.env.ADDON_BASE_URL || process.env.PUBLIC_URL || "").replace(/\/+$/, "");
    const defaultUrl = "http://127.0.0.1:7000";
    let baseUrl = configured || defaultUrl;
    let close = null;

    const manifestUrl = `${baseUrl}/manifest.json`;
    if (!(await canReach(manifestUrl))) {
        console.log(`[INFO] Addon not reachable at ${manifestUrl}, starting a temporary server...`);
        try {
            const started = await startEphemeralServer();
            baseUrl = started.baseUrl;
            close = started.close;
            console.log(`[INFO] Temporary server started at ${baseUrl}`);
        } catch (e) {
            console.log(`[ERROR] Could not reach addon and could not start one: ${describeFetchError(e)}`);
            process.exitCode = 1;
            return;
        }
    }

    try {
        const results = [];
        for (const ch of channels) {
            const streamUrl = `${baseUrl}/stream/tv/${encodeURIComponent(ch.id)}.json`;
            try {
                const streamJson = await getJson(streamUrl);
                // Pick the last stream (direct URL) — skip proxy entries
                const allStreams = streamJson.streams || [];
                const stream = allStreams[allStreams.length - 1];
                const url = stream && stream.url;
                if (!url) throw new Error("no stream url returned");

                const playlist = await getText(url);
                if (!playlist.includes("#EXTM3U")) throw new Error("resolve did not return an m3u8");

                const firstSegLine = playlist
                    .split("\n")
                    .map((l) => l.trim())
                    .find((l) => l && !l.startsWith("#"));
                if (!firstSegLine) throw new Error("no segment/variant URL in playlist");

                // Resolve relative URLs against the playlist URL
                const segUrl = new URL(firstSegLine, url).toString();
                await getRange(segUrl);
                results.push({ id: ch.id, ok: true });
                console.log(`[OK] ${ch.id}`);
            } catch (e) {
                results.push({ id: ch.id, ok: false, err: e.message });
                console.log(`[FAIL] ${ch.id}: ${describeFetchError(e)}`);
            }
        }

        const failed = results.filter((r) => !r.ok);
        if (failed.length) process.exitCode = 1;
    } finally {
        if (close) await close();
    }
}

main().catch((e) => {
    console.error(e && e.stack ? e.stack : e);
    process.exitCode = 1;
});
