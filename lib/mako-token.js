const puppeteer = require("puppeteer-extra");
const StealthPlugin = require("puppeteer-extra-plugin-stealth");

puppeteer.use(StealthPlugin());

// hdnea tokens expire in ~15 minutes; refresh every 10 min to stay ahead.
const TOKEN_TTL_MS = 10 * 60 * 1000;
const BROWSER_TIMEOUT_MS = 30000;

let cachedMasterUrl = null;
let cachedAt = 0;

/**
 * Launch headless Chromium with stealth plugin to bypass Radware/Perfdrive bot protection,
 * navigate to the Mako VOD page for Channel 24, and intercept the master playlist URL
 * which contains the hdnea auth token as a query parameter.
 *
 * Returns the full master playlist URL (with hdnea token) or null on failure.
 */
async function fetchArutz24MasterUrl() {
    let browser = null;
    try {
        const args = [
            "--no-sandbox",
            "--disable-setuid-sandbox",
            "--disable-dev-shm-usage",
            "--disable-gpu",
        ];
        const proxyUrl = process.env.PROXY_URL;
        if (proxyUrl) {
            args.push(`--proxy-server=${proxyUrl}`);
            console.log(`[MAKO-TOKEN] Using proxy: ${proxyUrl}`);
        }
        const launchOptions = {
            headless: "new",
            args,
        };
        if (process.env.PUPPETEER_EXECUTABLE_PATH) {
            launchOptions.executablePath = process.env.PUPPETEER_EXECUTABLE_PATH;
        }
        browser = await puppeteer.launch(launchOptions);

        const page = await browser.newPage();

        let masterUrl = null;

        // Intercept requests to find the master playlist URL with hdnea token
        page.on("request", (request) => {
            const url = request.url();
            if (
                url.includes("mako-streaming.akamaized.net/direct/hls/live/2035340/ch24live/index.m3u8") &&
                url.includes("hdnea=")
            ) {
                if (!masterUrl) {
                    masterUrl = url;
                }
            }
        });

        console.log("[MAKO-TOKEN] Navigating to Mako VOD page...");
        await page.goto(
            "https://www.mako.co.il/mako-vod-live-tv/VOD-b3480d2eff3fd31006.htm",
            { waitUntil: "networkidle2", timeout: BROWSER_TIMEOUT_MS }
        );

        // Wait for the master playlist request to appear
        const deadline = Date.now() + BROWSER_TIMEOUT_MS;
        while (!masterUrl && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 500));
        }

        if (masterUrl) {
            console.log("[MAKO-TOKEN] Master URL extracted successfully");
        } else {
            console.warn("[MAKO-TOKEN] No master URL found within timeout");
        }

        return masterUrl;
    } catch (err) {
        console.warn(`[MAKO-TOKEN] Failed to fetch master URL: ${err.message}`);
        return null;
    } finally {
        if (browser) {
            try {
                await browser.close();
            } catch {
                // ignore close errors
            }
        }
    }
}

/**
 * Returns a cached master URL or fetches a new one.
 * Returns the full master playlist URL string or null.
 */
async function getArutz24MasterUrl() {
    const now = Date.now();
    if (cachedMasterUrl && now - cachedAt < TOKEN_TTL_MS) {
        return cachedMasterUrl;
    }

    const url = await fetchArutz24MasterUrl();
    if (url) {
        cachedMasterUrl = url;
        cachedAt = Date.now();
    }
    return url;
}

module.exports = { fetchArutz24MasterUrl, getArutz24MasterUrl };
