module.exports = require("./addon");

if (require.main === module) {
    // Start the HTTP server (includes /resolve proxy endpoints).
    // Keeping this here preserves `node index.js` behavior.
    // eslint-disable-next-line global-require
    const { startServer } = require("./server");
    startServer()
        .then(({ url }) => {
            console.log(`Israeli TV addon running at ${url}`);
        })
        .catch((e) => {
            console.error("Failed to start addon:", e && e.stack ? e.stack : e);
            process.exitCode = 1;
        });
}
