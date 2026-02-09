const assert = require("assert");
const { Readable, PassThrough } = require("stream");
const { createAddonInterface } = require("../addon");
const { createResolveHandler, createProxyHandler } = require("../server");

function streamFromText(text, meta) {
    const r = Readable.from([Buffer.from(text, "utf8")]);
    r.statusCode = meta.statusCode;
    r.headers = meta.headers || {};
    return r;
}

function makeReq({ params, query, headers, protocol, url }) {
    return {
        params: params || {},
        query: query || {},
        headers: headers || {},
        protocol: protocol || "http",
        url: url || "/",
        get(name) {
            const key = name.toLowerCase();
            return this.headers[key];
        },
    };
}

function makeRes() {
    const res = new PassThrough();
    res.headers = {};
    res.statusCode = 200;
    res.status = (code) => {
        res.statusCode = code;
        return res;
    };
    res.setHeader = (k, v) => {
        res.headers[String(k).toLowerCase()] = v;
    };
    res.send = (body) => {
        res.end(body);
    };
    return res;
}

async function readAll(stream) {
    const chunks = [];
    for await (const c of stream) chunks.push(c);
    return Buffer.concat(chunks);
}

async function main() {
    const requiredHeaders = {
        Referer: "https://example.test/",
        Origin: "https://example.test",
        "User-Agent": "UA-Test/1.0",
    };

    const upstreamStart = "http://upstream.test/start.m3u8";
    const upstreamFinal = "http://upstream.test/final/playlist.m3u8";

    const channel = {
        id: "israeli-tv:test",
        name: "Test Channel",
        stream:
            `${upstreamStart}` +
            `|referer=${encodeURIComponent(requiredHeaders.Referer)}` +
            `&origin=${encodeURIComponent(requiredHeaders.Origin)}` +
            `&user-agent=${encodeURIComponent(requiredHeaders["User-Agent"])}`,
        logo: "",
        description: "",
        genre: ["Test"],
    };

    const baseUrl = "http://127.0.0.1:7000";
    const addonInterface = createAddonInterface({ baseUrl, channelsOverride: [channel] });

    // 1) Verify stream handler returns a unique /resolve URL.
    const streamResp = await addonInterface.get("stream", "tv", channel.id, {}, null);
    assert.ok(streamResp.streams && streamResp.streams.length === 1);
    const resolveUrl = streamResp.streams[0].url;
    assert.ok(resolveUrl.startsWith(`${baseUrl}/resolve/`));
    assert.ok(resolveUrl.includes(".m3u8?sid="));

    const sid = new URL(resolveUrl).searchParams.get("sid");
    assert.ok(sid && sid.length > 10);

    // 2) Resolve handler rewrites playlist to point to /proxy and preserves sid.
    const calls = [];
    const fakeResolveRedirects = async (url, opts) => {
        calls.push({ kind: "resolveRedirects", url, headers: opts.headers || {} });
        return { finalUrl: upstreamFinal, chain: [url, upstreamFinal], statusCode: 200 };
    };
    const fakeFetchUpstream = async (url, opts) => {
        calls.push({ kind: "fetchUpstream", url, headers: opts.headers || {}, range: opts.range });

        if (url === upstreamFinal) {
            return streamFromText(
                [
                    "#EXTM3U",
                    "#EXT-X-VERSION:3",
                    '#EXT-X-KEY:METHOD=AES-128,URI="key.key"',
                    "#EXTINF:2.0,",
                    "../seg/seg1.ts",
                    "#EXT-X-STREAM-INF:BANDWIDTH=800000",
                    "sub/variant.m3u8",
                    "",
                ].join("\n"),
                { statusCode: 200, headers: { "content-type": "application/vnd.apple.mpegurl" } }
            );
        }

        if (url.endsWith("/seg/seg1.ts")) {
            return streamFromText("SEG1", { statusCode: 200, headers: { "content-type": "video/mp2t" } });
        }

        throw new Error(`unexpected upstream url: ${url}`);
    };

    const resolveHandler = createResolveHandler({
        channelsOverride: [channel],
        resolveRedirects: fakeResolveRedirects,
        fetchUpstream: fakeFetchUpstream,
        proxySecret: "test-secret",
    });

    const reqResolve = makeReq({
        params: { encodedId: channel.id },
        query: { sid },
        headers: { host: "127.0.0.1:7000" },
        protocol: "http",
        url: `/resolve/${encodeURIComponent(channel.id)}.m3u8?sid=${encodeURIComponent(sid)}`,
    });
    const resResolve = makeRes();
    await resolveHandler(reqResolve, resResolve);
    const resolvedBody = (await readAll(resResolve)).toString("utf8");

    assert.strictEqual(resResolve.statusCode, 200);
    assert.ok(resolvedBody.includes("#EXTM3U"));
    assert.ok(resolvedBody.includes(`/resolve/${encodeURIComponent(channel.id)}/proxy?`));
    assert.ok(resolvedBody.includes(`sid=${encodeURIComponent(sid)}`));

    // Ensure headers from the IPTV-style URL were used for resolve/fetch.
    const resolveRedirectCall = calls.find((c) => c.kind === "resolveRedirects");
    assert.ok(resolveRedirectCall);
    assert.strictEqual(resolveRedirectCall.url, upstreamStart);
    assert.strictEqual(resolveRedirectCall.headers.Referer, requiredHeaders.Referer);
    assert.strictEqual(resolveRedirectCall.headers.Origin, requiredHeaders.Origin);
    assert.strictEqual(resolveRedirectCall.headers["User-Agent"], requiredHeaders["User-Agent"]);

    const fetchPlaylistCall = calls.find((c) => c.kind === "fetchUpstream" && c.url === upstreamFinal);
    assert.ok(fetchPlaylistCall);
    assert.strictEqual(fetchPlaylistCall.headers.Referer, requiredHeaders.Referer);
    assert.strictEqual(fetchPlaylistCall.headers.Origin, requiredHeaders.Origin);
    assert.strictEqual(fetchPlaylistCall.headers["User-Agent"], requiredHeaders["User-Agent"]);

    // 3) Proxy handler fetches with the same headers.
    const proxyHandler = createProxyHandler({
        channelsOverride: [channel],
        fetchUpstream: fakeFetchUpstream,
        proxySecret: "test-secret",
    });

    const proxyUrl = new URL(
        resolvedBody.split("\n").find((l) => l.includes("seg1.ts"))
    );
    const upstreamSeg = proxyUrl.searchParams.get("u");
    const sig = proxyUrl.searchParams.get("sig");
    assert.ok(upstreamSeg && upstreamSeg.endsWith("/seg/seg1.ts"));
    assert.ok(sig && sig.length > 10);

    const reqProxy = makeReq({
        params: { encodedId: channel.id },
        query: { sid, u: upstreamSeg, sig },
        headers: { host: "127.0.0.1:7000" },
        protocol: "http",
        url: `/resolve/${encodeURIComponent(channel.id)}/proxy?sid=${encodeURIComponent(
            sid
        )}&u=${encodeURIComponent(upstreamSeg)}&sig=${encodeURIComponent(sig)}`,
    });
    const resProxy = makeRes();
    await proxyHandler(reqProxy, resProxy);
    const segBody = (await readAll(resProxy)).toString("utf8");
    assert.strictEqual(resProxy.statusCode, 200);
    assert.strictEqual(segBody, "SEG1");

    const fetchSegCall = calls.find((c) => c.kind === "fetchUpstream" && c.url.endsWith("/seg/seg1.ts"));
    assert.ok(fetchSegCall);
    assert.strictEqual(fetchSegCall.headers.Referer, requiredHeaders.Referer);
    assert.strictEqual(fetchSegCall.headers.Origin, requiredHeaders.Origin);
    assert.strictEqual(fetchSegCall.headers["User-Agent"], requiredHeaders["User-Agent"]);
}

main()
    .then(() => process.stdout.write("e2e ok\n"))
    .catch((e) => {
        process.stderr.write((e && e.stack ? e.stack : String(e)) + "\n");
        process.exitCode = 1;
    });
