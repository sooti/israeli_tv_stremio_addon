const express = require("express");
const crypto = require("crypto");
const { createAddonInterface, channels, manifest, parseStreamSource, resolveRedirects, DEFAULT_UA, getArutz24MasterUrl } = require("./addon");

// Internal SDK router used by serveHTTP; we mount it so we can add custom routes too.
// eslint-disable-next-line import/no-unresolved
const getRouter = require("stremio-addon-sdk/src/getRouter");
const landingTemplate = require("stremio-addon-sdk/src/landingTemplate");

function nowMs() {
    return Date.now();
}

function logLine(parts) {
    console.log(parts.filter(Boolean).join(" "));
}

function summarizeHeaders(h) {
    if (!h) return "";
    const keys = Object.keys(h);
    const has = (k) => keys.some((x) => x.toLowerCase() === k.toLowerCase());
    const out = [];
    if (has("referer")) out.push("referer");
    if (has("origin")) out.push("origin");
    if (has("user-agent")) out.push("ua");
    if (has("cookie")) out.push("cookie");
    return out.length ? `headers=${out.join(",")}` : "headers=none";
}

function getProxySecret(options) {
    if (options && options.proxySecret) return String(options.proxySecret);
    if (process.env.PROXY_SECRET) return String(process.env.PROXY_SECRET);
    // Random per-process secret prevents the /proxy endpoint from being a generic open proxy.
    return crypto.randomBytes(32).toString("hex");
}

function signProxy(secret, sid, upstreamUrl) {
    return crypto
        .createHmac("sha256", secret)
        .update(`${sid}\n${upstreamUrl}`, "utf8")
        .digest("hex");
}

function safeEqualHex(a, b) {
    try {
        const ba = Buffer.from(String(a || ""), "hex");
        const bb = Buffer.from(String(b || ""), "hex");
        if (ba.length !== bb.length) return false;
        return crypto.timingSafeEqual(ba, bb);
    } catch {
        return false;
    }
}

function createCookieJar(ttlMs) {
    const ttl = Number.isFinite(ttlMs) ? ttlMs : 30 * 60 * 1000;
    const store = new Map(); // key: `${sid}\n${origin}` -> { cookies: Map(name->value), exp }

    function cleanup() {
        const now = Date.now();
        for (const [k, v] of store.entries()) {
            if (!v || v.exp <= now) store.delete(k);
        }
    }

    function key(sid, origin) {
        return `${sid}\n${origin}`;
    }

    function getCookieHeader(sid, origin) {
        cleanup();
        const entry = store.get(key(sid, origin));
        if (!entry) return "";
        const parts = [];
        for (const [name, value] of entry.cookies.entries()) parts.push(`${name}=${value}`);
        return parts.join("; ");
    }

    function updateFromSetCookie(sid, origin, setCookie) {
        if (!setCookie) return;
        cleanup();
        const k = key(sid, origin);
        const now = Date.now();
        const entry = store.get(k) || { cookies: new Map(), exp: now + ttl };
        entry.exp = now + ttl;

        const arr = Array.isArray(setCookie) ? setCookie : [setCookie];
        for (const raw of arr) {
            if (!raw || typeof raw !== "string") continue;
            const first = raw.split(";", 1)[0];
            const idx = first.indexOf("=");
            if (idx <= 0) continue;
            const name = first.slice(0, idx).trim();
            const value = first.slice(idx + 1).trim();
            if (!name) continue;
            entry.cookies.set(name, value);
        }
        store.set(k, entry);
    }

    return { getCookieHeader, updateFromSetCookie };
}

function createSessionStore(ttlMs) {
    const ttl = Number.isFinite(ttlMs) ? ttlMs : 30 * 60 * 1000;
    const store = new Map(); // key: `${sid}\n${channelId}` -> { headers, chosenSource, exp }

    function cleanup() {
        const now = Date.now();
        for (const [k, v] of store.entries()) {
            if (!v || v.exp <= now) store.delete(k);
        }
    }

    function key(sid, channelId) {
        return `${sid}\n${channelId}`;
    }

    function set(sid, channelId, value) {
        cleanup();
        store.set(key(sid, channelId), { ...value, exp: Date.now() + ttl });
    }

    function get(sid, channelId) {
        cleanup();
        const v = store.get(key(sid, channelId));
        return v || null;
    }

    return { get, set };
}

function readBodyAsText(res) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
        res.on("error", reject);
    });
}

function fetchUpstream(url, opts) {
    const { headers = {}, timeoutMs = 15000, range } = opts || {};
    const lib = url.startsWith("https:") ? require("https") : require("http");
    return new Promise((resolve, reject) => {
        const req = lib.get(
            url,
            {
                timeout: timeoutMs,
                headers: {
                    "User-Agent": DEFAULT_UA,
                    Accept: "*/*",
                    ...(range ? { Range: range } : {}),
                    ...headers,
                },
            },
            (res) => resolve(res)
        );
        req.on("error", reject);
        req.on("timeout", () => {
            req.destroy();
            reject(new Error("Upstream request timed out"));
        });
    });
}

function rewriteM3U8(originalText, baseUrl, makeProxyUrl) {
    const lines = originalText.split(/\r?\n/);
    const out = [];

    for (const line of lines) {
        if (!line) {
            out.push(line);
            continue;
        }

        if (line.startsWith("#")) {
            // Rewrite URI="..." occurrences in tags like EXT-X-KEY / EXT-X-MAP.
            const rewritten = line.replace(/URI=\"([^\"]+)\"/g, (_m, uri) => {
                const abs = new URL(uri, baseUrl).toString();
                return `URI="${makeProxyUrl(abs)}"`;
            });
            out.push(rewritten);
            continue;
        }

        // Segment / variant playlist line.
        const abs = new URL(line.trim(), baseUrl).toString();
        out.push(makeProxyUrl(abs));
    }

    return out.join("\n");
}

function pickChannel(channelId, channelsOverride) {
    const list = channelsOverride || channels;
    return list.find((c) => c.id === channelId);
}

function baseUrlFromReq(req) {
    // If behind a proxy, allow forwarding headers.
    const proto = (req.headers["x-forwarded-proto"] || req.protocol || "http").toString();
    const host = (req.headers["x-forwarded-host"] || req.headers.host || "").toString();
    return `${proto}://${host}`.replace(/\/+$/, "");
}

function createResolveHandler(deps) {
    const channelsOverride = deps.channelsOverride;
    const _resolveRedirects = deps.resolveRedirects || resolveRedirects;
    const _fetchUpstream = deps.fetchUpstream || fetchUpstream;
    const proxySecret = deps.proxySecret || getProxySecret(deps);
    const cookieJar = deps.cookieJar || createCookieJar();
    const sessionStore = deps.sessionStore || createSessionStore();

    return async (req, res) => {
        const start = nowMs();
        const channelId = req.params.encodedId;
        const sid = (req.query.sid || crypto.randomUUID()).toString();

        const channel = pickChannel(channelId, channelsOverride);
        if (!channel) {
            logLine([`[RESOLVE]`, `sid=${sid}`, `id=${channelId}`, `NOT_FOUND`]);
            res.status(404).send("channel not found");
            return;
        }

        try {
            const sources = Array.isArray(channel.sources) && channel.sources.length
                ? channel.sources
                : [channel.stream];

            let chosen = null;
            let chosenFinalUrl = null;
            let chosenHeaders = null;
            let chosenText = null;

            for (const source of sources) {
                const { url: upstreamUrl, headers: upstreamHeaders } = parseStreamSource(source);
                if (!upstreamUrl) continue;
                logLine([
                    `[RESOLVE]`,
                    `sid=${sid}`,
                    `id=${channelId}`,
                    `try`,
                    upstreamUrl,
                    summarizeHeaders(upstreamHeaders),
                ]);

                const redirectInfo = await _resolveRedirects(upstreamUrl, { headers: upstreamHeaders });
                const finalUrl = redirectInfo.finalUrl || upstreamUrl;

                const origin = new URL(finalUrl).origin;
                const cookieHeader = cookieJar.getCookieHeader(sid, origin);
                const upstreamRes = await _fetchUpstream(finalUrl, {
                    headers: {
                        ...upstreamHeaders,
                        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
                    },
                });

                const status = upstreamRes.statusCode || 0;
                const contentType =
                    (upstreamRes.headers && (upstreamRes.headers["content-type"] || upstreamRes.headers["Content-Type"])) ||
                    "";
                if (status < 200 || status >= 300) {
                    logLine([
                        `[RESOLVE]`,
                        `sid=${sid}`,
                        `id=${channelId}`,
                        `skip_status=${status}`,
                        (contentType ? `ct=${String(contentType).split(";")[0]}` : ""),
                        finalUrl,
                    ]);
                    upstreamRes.resume();
                    continue;
                }

                cookieJar.updateFromSetCookie(
                    sid,
                    origin,
                    upstreamRes.headers && upstreamRes.headers["set-cookie"]
                );
                const text = await readBodyAsText(upstreamRes);
                if (!text.includes("#EXTM3U")) {
                    const snippet = text
                        .slice(0, 120)
                        .replace(/\s+/g, " ")
                        .trim();
                    logLine([
                        `[RESOLVE]`,
                        `sid=${sid}`,
                        `id=${channelId}`,
                        `skip_not_m3u8`,
                        (contentType ? `ct=${String(contentType).split(";")[0]}` : ""),
                        finalUrl,
                        (snippet ? `snippet="${snippet}"` : ""),
                    ]);
                    continue;
                }

                chosen = source;
                chosenFinalUrl = finalUrl;
                chosenHeaders = upstreamHeaders;
                chosenText = text;
                break;
            }

            if (!chosen || !chosenFinalUrl || !chosenText) {
                logLine([`[RESOLVE]`, `sid=${sid}`, `id=${channelId}`, `no_working_source`]);
                res.status(502).send("no working source");
                return;
            }

            // Bind headers to this sid+channel so segments/keys use the same browser-like request profile.
            sessionStore.set(sid, channelId, { headers: chosenHeaders, chosenSource: chosen });
            logLine([
                `[RESOLVE]`,
                `sid=${sid}`,
                `id=${channelId}`,
                `chosen`,
                parseStreamSource(chosen).url,
                summarizeHeaders(chosenHeaders),
            ]);

            const base = baseUrlFromReq(req);
            const makeProxyUrl = (absUrl) =>
                `${base}/resolve/${encodeURIComponent(channelId)}/proxy?sid=${encodeURIComponent(
                    sid
                )}&u=${encodeURIComponent(absUrl)}`;

            const makeSignedProxyUrl = (absUrl) => {
                const sig = signProxy(proxySecret, sid, absUrl);
                return `${makeProxyUrl(absUrl)}&sig=${encodeURIComponent(sig)}`;
            };

            const rewritten = rewriteM3U8(chosenText, chosenFinalUrl, makeSignedProxyUrl);

            res.setHeader("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
            res.setHeader("Cache-Control", "no-store");
            res.status(200).send(rewritten);

            logLine([
                `[RESOLVE]`,
                `sid=${sid}`,
                `id=${channelId}`,
                `ok`,
                `ms=${nowMs() - start}`,
                `final=${chosenFinalUrl}`,
            ]);
        } catch (e) {
            logLine([`[RESOLVE]`, `sid=${sid}`, `id=${channelId}`, `err=${e.message}`]);
            res.status(502).send("resolve failed");
        }
    };
}

function createProxyHandler(deps) {
    const channelsOverride = deps.channelsOverride;
    const _fetchUpstream = deps.fetchUpstream || fetchUpstream;
    const proxySecret = deps.proxySecret || getProxySecret(deps);
    const cookieJar = deps.cookieJar || createCookieJar();
    const sessionStore = deps.sessionStore || createSessionStore();

    return async (req, res) => {
        const start = nowMs();
        const channelId = req.params.encodedId;
        const sid = (req.query.sid || "n/a").toString();
        const upstream = (req.query.u || "").toString();
        const sig = (req.query.sig || "").toString();

        if (!upstream || (!upstream.startsWith("http://") && !upstream.startsWith("https://"))) {
            logLine([`[PROXY]`, `sid=${sid}`, `id=${channelId}`, `bad_url`]);
            res.status(400).send("bad upstream url");
            return;
        }

        const expected = signProxy(proxySecret, sid, upstream);
        if (!safeEqualHex(sig, expected)) {
            logLine([`[PROXY]`, `sid=${sid}`, `id=${channelId}`, `bad_sig`, upstream]);
            res.status(403).send("forbidden");
            return;
        }

        const channel = pickChannel(channelId, channelsOverride);
        if (!channel) {
            logLine([`[PROXY]`, `sid=${sid}`, `id=${channelId}`, `NOT_FOUND`]);
            res.status(404).send("channel not found");
            return;
        }

        const bound = sessionStore.get(sid, channelId);
        const upstreamHeaders = (bound && bound.headers) ? bound.headers : parseStreamSource(channel.stream).headers;
        const range = req.headers.range ? req.headers.range.toString() : undefined;

        try {
            const origin = new URL(upstream).origin;
            const cookieHeader = cookieJar.getCookieHeader(sid, origin);
            const upstreamRes = await _fetchUpstream(upstream, {
                headers: {
                    ...upstreamHeaders,
                    ...(cookieHeader ? { Cookie: cookieHeader } : {}),
                },
                range,
            });
            const status = upstreamRes.statusCode || 0;

            res.status(status);
            const passHeaders = [
                "content-type",
                "content-length",
                "accept-ranges",
                "content-range",
                "cache-control",
                "expires",
                "etag",
                "last-modified",
            ];
            for (const h of passHeaders) {
                const v = upstreamRes.headers[h];
                if (v) res.setHeader(h, v);
            }
            res.setHeader("Cache-Control", "no-store");

            upstreamRes.pipe(res);
            upstreamRes.on("end", () => {
                cookieJar.updateFromSetCookie(
                    sid,
                    origin,
                    upstreamRes.headers && upstreamRes.headers["set-cookie"]
                );
                logLine([
                    `[PROXY]`,
                    `sid=${sid}`,
                    `id=${channelId}`,
                    `status=${status}`,
                    `ms=${nowMs() - start}`,
                    upstream,
                ]);
            });
        } catch (e) {
            logLine([`[PROXY]`, `sid=${sid}`, `id=${channelId}`, `err=${e.message}`, upstream]);
            res.status(502).send("proxy failed");
        }
    };
}

function createApp(options = {}) {
    const channelsOverride = options.channelsOverride;
    const proxySecret = getProxySecret(options);
    const cookieJar = createCookieJar();
    const sessionStore = createSessionStore();
    const app = express();

    app.use((req, _res, next) => {
        logLine([`[HTTP]`, req.method, req.url]);
        next();
    });

    app.get(
        "/resolve/:encodedId.m3u8",
        createResolveHandler({ ...options, proxySecret, cookieJar, sessionStore })
    );
    app.get(
        "/resolve/:encodedId/proxy",
        createProxyHandler({ ...options, proxySecret, cookieJar, sessionStore })
    );

    // Serve mini master playlists for per-resolution streams with separate audio tracks.
    app.get("/variant/:data.m3u8", (req, res) => {
        try {
            const playlist = Buffer.from(req.params.data, "base64url").toString("utf8");
            if (!playlist.includes("#EXTM3U")) {
                res.status(400).send("invalid variant data");
                return;
            }
            res.setHeader("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
            res.setHeader("Cache-Control", "no-store");
            res.status(200).send(playlist);
        } catch {
            res.status(400).send("invalid variant data");
        }
    });

    const port = Number(options.port || process.env.PORT || 7000);
    const baseUrl = (options.publicUrl || process.env.PUBLIC_URL || `http://127.0.0.1:${port}`).replace(
        /\/+$/,
        ""
    );
    const addonInterface = createAddonInterface({ baseUrl, channelsOverride });
    app.use(getRouter(addonInterface));

    // Landing / install page
    const landingHTML = landingTemplate(addonInterface.manifest);
    app.get("/", (_req, res) => {
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end(landingHTML);
    });

    return app;
}

function startServer(options = {}) {
    const port = Number(options.port || process.env.PORT || 7000);
    const host = (options.host || process.env.HOST || "0.0.0.0").toString();

    const app = createApp({ ...options, port });
    const server = app.listen(port, host);
    const baseUrl = (options.publicUrl || process.env.PUBLIC_URL || `http://127.0.0.1:${port}`).replace(
        /\/+$/,
        ""
    );

    return new Promise((resolve, reject) => {
        server.on("listening", () => resolve({ server, url: `${baseUrl}/manifest.json`, port }));
        server.on("error", reject);
    });
}

module.exports = { createApp, createProxyHandler, createResolveHandler, startServer };

if (require.main === module) {
    startServer()
        .then(({ url }) => {
            console.log(`Israeli TV addon running at ${url}`);
            // Warm the Arutz 24 master URL in the background so it's ready for first request
            getArutz24MasterUrl().then((url) => {
                if (url) {
                    console.log("[STARTUP] Arutz 24 master URL warmed successfully");
                } else {
                    console.warn("[STARTUP] Arutz 24 master URL fetch failed; will retry on first request");
                }
            });
        })
        .catch((e) => {
            console.error("Failed to start addon:", e && e.stack ? e.stack : e);
            process.exitCode = 1;
        });
}
