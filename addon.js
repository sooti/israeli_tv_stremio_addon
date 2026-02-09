const { addonBuilder } = require("stremio-addon-sdk");
const https = require("https");
const http = require("http");
const crypto = require("crypto");
const { getArutz24MasterUrl } = require("./lib/mako-token");

const DEFAULT_UA =
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36";

function requestOnce(url, timeoutMs, headers) {
    return new Promise((resolve, reject) => {
        const client = url.startsWith("https") ? https : http;
        const req = client.get(
            url,
            {
                timeout: timeoutMs,
                headers: {
                    "User-Agent": DEFAULT_UA,
                    Accept: "*/*",
                    ...headers,
                },
            },
            (res) => {
                res.resume();
                resolve({
                    statusCode: res.statusCode,
                    headers: res.headers,
                });
            }
        );
        req.on("error", reject);
        req.on("timeout", () => {
            req.destroy();
            reject(new Error("Request timed out"));
        });
    });
}

// Resolve redirect chains and return the final URL plus chain details
async function resolveRedirects(url, options = {}) {
    const maxDepth = options.maxDepth ?? 8;
    const timeoutMs = options.timeoutMs ?? 5000;
    const headers = options.headers ?? {};
    const seen = new Set();
    const chain = [];
    let current = url;
    let lastStatus = null;

    for (let i = 0; i < maxDepth; i += 1) {
        if (seen.has(current)) break;
        seen.add(current);
        chain.push(current);

        const res = await requestOnce(current, timeoutMs, headers);
        lastStatus = res.statusCode ?? null;
        const location = res.headers?.location;

        if (lastStatus >= 300 && lastStatus < 400 && location) {
            const next = new URL(location, current).toString();
            current = next;
            continue;
        }
        break;
    }

    return { finalUrl: current, chain, statusCode: lastStatus };
}

// Fetch a URL and return the body text, following redirects.
function fetchText(url, timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
        const client = url.startsWith("https") ? https : http;
        const req = client.get(
            url,
            {
                timeout: timeoutMs,
                headers: { "User-Agent": DEFAULT_UA, Accept: "*/*" },
            },
            (res) => {
                if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                    fetchText(new URL(res.headers.location, url).toString(), timeoutMs)
                        .then(resolve)
                        .catch(reject);
                    res.resume();
                    return;
                }
                const chunks = [];
                res.on("data", (c) => chunks.push(c));
                res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
                res.on("error", reject);
            }
        );
        req.on("error", reject);
        req.on("timeout", () => { req.destroy(); reject(new Error("timeout")); });
    });
}

// Parse an HLS master playlist and return variant streams with resolution/bandwidth info.
// Also collects header lines (EXT-X-MEDIA etc.) so per-variant master playlists can be built.
function parseMasterPlaylist(text, baseUrl) {
    const lines = text.split(/\r?\n/);

    // Collect header lines (everything before the first EXT-X-STREAM-INF).
    // These include #EXTM3U, #EXT-X-VERSION, #EXT-X-INDEPENDENT-SEGMENTS, #EXT-X-MEDIA, etc.
    const headerLines = [];
    for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.startsWith("#EXT-X-STREAM-INF:")) break;
        if (trimmed) headerLines.push(trimmed);
    }

    const variants = [];
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line.startsWith("#EXT-X-STREAM-INF:")) continue;
        const attrs = line.slice("#EXT-X-STREAM-INF:".length);
        const bwMatch = attrs.match(/BANDWIDTH=(\d+)/);
        const resMatch = attrs.match(/RESOLUTION=(\d+x\d+)/);
        const codecMatch = attrs.match(/CODECS="([^"]+)"/);
        // Next non-empty, non-comment line is the URL
        let variantUrl = null;
        for (let j = i + 1; j < lines.length; j++) {
            const next = lines[j].trim();
            if (!next || next.startsWith("#")) continue;
            variantUrl = next;
            break;
        }
        if (!variantUrl) continue;
        const fullUrl = new URL(variantUrl, baseUrl).toString();
        const bandwidth = bwMatch ? parseInt(bwMatch[1], 10) : 0;
        const resolution = resMatch ? resMatch[1] : null;
        const codecs = codecMatch ? codecMatch[1] : null;
        const height = resolution ? parseInt(resolution.split("x")[1], 10) : 0;
        let label = resolution || `${Math.round(bandwidth / 1000)}k`;
        if (height >= 1080) label += " (1080p)";
        else if (height >= 720) label += " (720p)";
        else if (height >= 540) label += " (540p)";
        else if (height >= 480) label += " (480p)";
        else if (height >= 360) label += " (360p)";
        else if (height >= 240) label += " (240p)";
        // streamInf is the full original #EXT-X-STREAM-INF line
        variants.push({ url: fullUrl, streamInf: line, bandwidth, resolution, height, codecs, label });
    }
    // Sort by bandwidth descending (highest quality first)
    variants.sort((a, b) => b.bandwidth - a.bandwidth);
    return { variants, headerLines };
}

function parseM3UHeaderParams(paramsStr) {
    const out = {};
    if (!paramsStr) return out;
    const pairs = paramsStr.split("&");
    for (const pair of pairs) {
        if (!pair) continue;
        const idx = pair.indexOf("=");
        if (idx === -1) continue;
        const k = decodeURIComponent(pair.slice(0, idx)).trim().toLowerCase();
        const v = decodeURIComponent(pair.slice(idx + 1)).trim();
        if (!k || !v) continue;
        out[k] = v;
    }
    return out;
}

// Supports IPTV style: `url|referer=...&origin=...&user-agent=...`
function parseStreamSource(input) {
    if (typeof input !== "string") return { url: "", headers: {} };
    const [urlPart, paramPart] = input.split("|", 2);
    const url = (urlPart || "").trim();
    const params = parseM3UHeaderParams((paramPart || "").trim());

    const headers = {};
    const ua = params["user-agent"] || params["ua"];
    const referer = params["referer"] || params["referrer"];
    const origin = params["origin"];
    const acceptLanguage = params["accept-language"] || params["accept_language"];
    const accept = params["accept"];
    const cookie = params["cookie"];

    if (ua) headers["User-Agent"] = ua;
    if (referer) headers["Referer"] = referer;
    if (origin) headers["Origin"] = origin;
    if (acceptLanguage) headers["Accept-Language"] = acceptLanguage;
    if (accept) headers["Accept"] = accept;
    if (cookie) headers["Cookie"] = cookie;

    // Allow arbitrary header injection via `header.<Name>=...`
    for (const [k, v] of Object.entries(params)) {
        if (!k.startsWith("header.")) continue;
        const name = k.slice("header.".length).trim();
        if (!name) continue;
        headers[name] = v;
    }

    return { url, headers };
}

const channels = [
    {
        id: "israeli-tv:kan11",
        name: "Kan 11 - Kan 11",
        // Support alternate sources via `sources`; `stream` remains for backwards compatibility.
        stream: "https://kancdn.medonecdn.net/livehls/oil/kancdn-live/live/kan11/live.livx/playlist.m3u8",
        logo: "https://upload.wikimedia.org/wikipedia/he/thumb/2/2e/Kan11Logo.svg/440px-Kan11Logo.svg.png",
        description: "Israeli Public Broadcasting Corporation - Main channel",
        genre: ["News", "Entertainment"],
    },
    {
        id: "israeli-tv:keshet12",
        name: "Keshet 12 - Keshet 12",
        // Keshet frequently requires browser-like headers and/or alternate endpoints.
        // We try multiple sources; the resolver will pick the first working one and bind headers to the session.
        sources: [
            // CloudFront endpoints (try H.264-like name first; if it 404s, HEVC variant may still work)
            "https://d1zqtf09wb8nt5.cloudfront.net/livehls/oil/freetv/live/keshet_12/live.livx/playlist.m3u8?fmp4&renditions&dvr=28800000",
            "https://d1zqtf09wb8nt5.cloudfront.net/livehls/oil/freetv/live/keshet_12/live.livx/playlist.m3u8?fmp4&renditions&dvr=28800000|referer=https%3A%2F%2Fwww.mako.co.il%2F&origin=https%3A%2F%2Fwww.mako.co.il&accept-language=he-IL%2Che%3Bq%3D0.9%2Cen-US%3Bq%3D0.8%2Cen%3Bq%3D0.7&user-agent=Mozilla%2F5.0%20(Windows%20NT%2010.0%3B%20Win64%3B%20x64)%20AppleWebKit%2F537.36%20(KHTML%2C%20like%20Gecko)%20Chrome%2F133.0.0.0%20Safari%2F537.36",
            "https://d1zqtf09wb8nt5.cloudfront.net/livehls/oil/freetv/live/keshet_12_hevc/live.livx/playlist.m3u8?fmp4&renditions&dvr=28800000",
            "https://d1zqtf09wb8nt5.cloudfront.net/livehls/oil/freetv/live/keshet_12_hevc/live.livx/playlist.m3u8?fmp4&renditions&dvr=28800000|referer=https%3A%2F%2Fwww.mako.co.il%2F&origin=https%3A%2F%2Fwww.mako.co.il&accept-language=he-IL%2Che%3Bq%3D0.9%2Cen-US%3Bq%3D0.8%2Cen%3Bq%3D0.7&user-agent=Mozilla%2F5.0%20(Windows%20NT%2010.0%3B%20Win64%3B%20x64)%20AppleWebKit%2F537.36%20(KHTML%2C%20like%20Gecko)%20Chrome%2F133.0.0.0%20Safari%2F537.36",
            // Mako Akamai endpoint with website-like headers
            "https://mako-streaming.akamaized.net/stream/hls/live/2033791/k12dvr/profile/5/profileManifest.m3u8?_uid=0&rK=b6|referer=https%3A%2F%2Fwww.mako.co.il%2F&origin=https%3A%2F%2Fwww.mako.co.il&accept-language=he-IL%2Che%3Bq%3D0.9%2Cen-US%3Bq%3D0.8%2Cen%3Bq%3D0.7&user-agent=Mozilla%2F5.0%20(Windows%20NT%2010.0%3B%20Win64%3B%20x64)%20AppleWebKit%2F537.36%20(KHTML%2C%20like%20Gecko)%20Chrome%2F133.0.0.0%20Safari%2F537.36",
        ],
        stream: "https://d1zqtf09wb8nt5.cloudfront.net/livehls/oil/freetv/live/keshet_12/live.livx/playlist.m3u8?fmp4&renditions&dvr=28800000",
        logo: "https://upload.wikimedia.org/wikipedia/he/thumb/2/2e/Keshet_12_logo.svg/440px-Keshet_12_logo.svg.png",
        description: "Keshet 12 - Commercial channel",
        genre: ["News", "Entertainment"],
    },
    {
        id: "israeli-tv:reshet13",
        name: "Reshet 13 - Reshet 13",
        stream: "https://d18b0e6mopany4.cloudfront.net/out/v1/2f2bc414a3db4698a8e94b89eaf2da2a/index.m3u8",
        logo: "https://upload.wikimedia.org/wikipedia/he/thumb/1/1f/Reshet_13_Logo.svg/440px-Reshet_13_Logo.svg.png",
        description: "Reshet 13 - Commercial channel",
        genre: ["News", "Entertainment"],
    },
    {
        id: "israeli-tv:makan33",
        name: "Makan 33",
        stream: "https://kancdn.medonecdn.net/livehls/oil/kancdn-live/live/makan/live.livx/playlist.m3u8",
        logo: "https://upload.wikimedia.org/wikipedia/he/thumb/f/fc/Makan_logo.svg/440px-Makan_logo.svg.png",
        description: "Makan 33 - Arabic language channel by Kan",
        genre: ["News", "Entertainment"],
    },
    {
        id: "israeli-tv:now14",
        name: "Now 14",
        stream: "https://ch14channel14content-ioriver-cdn.encoders.immergo.tv/master.m3u8",
        logo: "https://upload.wikimedia.org/wikipedia/he/thumb/a/a5/Now14_logo.svg/440px-Now14_logo.svg.png",
        description: "Now 14 - News and current affairs",
        genre: ["News"],
    },
    {
        id: "israeli-tv:knesset",
        name: "Knesset Channel",
        stream: "https://contact.gostreaming.tv/Knesset/index.m3u8",
        logo: "https://upload.wikimedia.org/wikipedia/he/thumb/0/09/Knesset_Channel_Logo.svg/440px-Knesset_Channel_Logo.svg.png",
        description: "Knesset Channel - Live during parliament sessions (not 24/7)",
        genre: ["Politics", "News"],
    },
    {
        id: "israeli-tv:channel9",
        name: "Channel 9",
        stream: "https://contact.gostreaming.tv/Con-11/index.m3u8",
        logo: "https://upload.wikimedia.org/wikipedia/he/thumb/5/5a/Channel_9_Israel_Logo.svg/440px-Channel_9_Israel_Logo.svg.png",
        description: "Channel 9 - Russian language channel (formerly Israel Plus)",
        genre: ["News", "Entertainment"],
    },
];

// Arutz 24 (Channel 24) requires a tokenized master URL fetched dynamically via Puppeteer.
// The Mako website is behind Radware bot protection so we use puppeteer-extra with stealth.
// The master URL contains an hdnea query param (~15 min TTL) which returns a playlist
// with hdntl path-segment tokens for the actual variant streams.
channels.push({
    id: "israeli-tv:arutz24",
    name: "Arutz 24",
    stream: null, // resolved dynamically
    logo: "https://upload.wikimedia.org/wikipedia/he/thumb/8/8f/Channel_24_News_Logo.svg/440px-Channel_24_News_Logo.svg.png",
    description: "Arutz 24 - News channel",
    genre: ["News"],
    _arutz24Dynamic: true, // marker for dynamic master URL handling
});

const manifest = {
    id: "community.israeli-tv",
    version: "1.1.0",
    name: "Israeli TV",
    description: "Live streams for Israeli TV channels",
    resources: ["catalog", "meta", "stream"],
    types: ["tv"],
    idPrefixes: ["israeli-tv:"],
    catalogs: [
        {
            type: "tv",
            id: "israeli-tv-catalog",
            name: "Israeli TV Channels",
        },
    ],
    logo: "https://upload.wikimedia.org/wikipedia/commons/thumb/d/d4/Flag_of_Israel.svg/440px-Flag_of_Israel.svg.png",
};

function createAddonInterface(options = {}) {
    const baseUrl = (options.baseUrl || process.env.PUBLIC_URL || "").replace(/\/+$/, "");
    const list = options.channelsOverride || channels;

    if (!baseUrl) {
        // This matters only for the stream.url we return to the client.
        console.warn(
            "[CONFIG] PUBLIC_URL is not set; stream URLs will be relative and may not work in all clients."
        );
    }

    const builder = new addonBuilder(manifest);

    builder.defineCatalogHandler(({ type, id }) => {
        console.log(`[CATALOG] type=${type} id=${id}`);
        if (type === "tv" && id === "israeli-tv-catalog") {
            console.log(`[CATALOG] Returning ${list.length} channels`);
            const metas = list.map((ch) => ({
                id: ch.id,
                type: "tv",
                name: ch.name,
                poster: ch.logo,
                posterShape: "landscape",
                logo: ch.logo,
                background: ch.logo,
                description: ch.description,
                genres: ch.genre,
            }));
            return Promise.resolve({ metas });
        }
        return Promise.resolve({ metas: [] });
    });

    builder.defineMetaHandler(({ type, id }) => {
        console.log(`[META] type=${type} id=${id}`);
        const channel = list.find((ch) => ch.id === id);
        if (channel) {
            console.log(`[META] Found: ${channel.name}`);
            return Promise.resolve({
                meta: {
                    id: channel.id,
                    type: "tv",
                    name: channel.name,
                    poster: channel.logo,
                    posterShape: "landscape",
                    logo: channel.logo,
                    background: channel.logo,
                    description: channel.description,
                    genres: channel.genre,
                },
            });
        }
        console.log(`[META] NOT FOUND for id=${id}`);
        return Promise.resolve({ meta: null });
    });

    builder.defineStreamHandler(async ({ type, id }) => {
        console.log(`[STREAM] type=${type} id=${id}`);
        const channel = list.find((ch) => ch.id === id);
        if (!channel) {
            console.log(`[STREAM] NOT FOUND for id=${id}`);
            return { streams: [] };
        }

        // Arutz 24 uses a dynamically-fetched master URL with Akamai hdnea token.
        // We serve the master URL directly — the player resolves variants on its own.
        if (channel._arutz24Dynamic) {
            const masterUrl = await getArutz24MasterUrl();
            if (!masterUrl) {
                console.log(`[STREAM] ${channel.name}: no master URL available`);
                return { streams: [] };
            }
            console.log(`[STREAM] ${channel.name}: serving master URL`);
            return {
                streams: [
                    {
                        name: channel.name,
                        title: channel.name,
                        url: masterUrl,
                        behaviorHints: { notWebReady: true },
                    },
                ],
            };
        }

        // Resolve redirects to get the final CDN URL.
        const { url: sourceUrl } = parseStreamSource(channel.stream);
        let directUrl = sourceUrl;
        try {
            const result = await resolveRedirects(sourceUrl, { timeoutMs: 5000 });
            if (result.finalUrl) directUrl = result.finalUrl;
            console.log(`[STREAM] Direct URL: ${channel.name} -> ${directUrl}`);
        } catch (e) {
            console.log(`[STREAM] Resolve failed for ${channel.name}, using original: ${e.message}`);
        }

        // Try to parse the master playlist for individual resolution streams.
        const streams = [];
        try {
            const masterText = await fetchText(directUrl);
            if (masterText.includes("#EXT-X-STREAM-INF:")) {
                const { variants, headerLines } = parseMasterPlaylist(masterText, directUrl);
                if (variants.length > 0) {
                    console.log(`[STREAM] ${channel.name}: ${variants.length} variants found`);
                    const hasAudioMedia = headerLines.some(
                        (l) => l.startsWith("#EXT-X-MEDIA:") && l.includes("TYPE=AUDIO")
                    );
                    if (hasAudioMedia) {
                        // Separate audio track — can't split into variants without
                        // losing audio. Use master URL and let player pick quality.
                        console.log(`[STREAM] ${channel.name}: separate audio, using master URL`);
                    } else {
                        for (const v of variants) {
                            streams.push({
                                name: channel.name,
                                title: `${v.label}`,
                                url: v.url,
                                behaviorHints: { notWebReady: true },
                            });
                        }
                    }
                }
            }
        } catch (e) {
            console.log(`[STREAM] Failed to parse master for ${channel.name}: ${e.message}`);
        }

        // Fallback: always include the master playlist URL.
        if (streams.length === 0) {
            streams.push({
                name: channel.name,
                title: channel.name,
                url: directUrl,
                behaviorHints: { notWebReady: true },
            });
        }

        return { streams };
    });

    return builder.getInterface();
}

module.exports = {
    DEFAULT_UA,
    channels,
    createAddonInterface,
    fetchText,
    getArutz24MasterUrl,
    manifest,
    parseMasterPlaylist,
    parseStreamSource,
    resolveRedirects,
};
