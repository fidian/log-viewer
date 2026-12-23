"use strict";

const printable = require("./printable");
const ws = require("ws");

let wss = null;

module.exports = {
    attach(server, tailTracker, allowedOrigins = []) {
        wss = new ws.WebSocketServer({
            server: server,
            // Clients have no reason to send anything.
            maxPayload: 1024,
            verifyClient: ({ req }) => {
                const allowed = this.isAllowed(req.headers, allowedOrigins);

                if (!allowed) {
                    console.error(
                        printable(
                            `Rejected WebSocket from origin ${req.headers.origin}, see --allow-origin`
                        )
                    );
                }

                return allowed;
            },
            perMessageDeflate: {
                zlibDeflateOptions: {
                    chunkSize: 1024,
                    memLevel: 7,
                    level: 3
                },
                zlibInflateOptions: {
                    chunkSize: 10 * 1024
                },
                clientNoContextTakeover: true,
                serverNoContextTakeover: true,
                serverMaxWindowBits: 10,
                concurrencyLimit: 10,
                threshold: 1024
            }
        });

        wss.on("connection", (wsClient) => {
            wsClient.isAlive = true;
            wsClient.on("pong", () => {
                wsClient.isAlive = true;
            });
            wsClient.on("error", (err) => {
                console.error(printable(err));
            });
            this.initialize(wsClient, tailTracker);
        });

        const interval = setInterval(() => {
            wss.clients.forEach((wsClient) => {
                if (wsClient.isAlive === false) {
                    return wsClient.terminate();
                }

                wsClient.isAlive = false;
                wsClient.ping();
            });
        }, 30000);

        wss.on("close", () => {
            clearInterval(interval);
        });

        tailTracker.eventEmitter.on("add", (data) => {
            this.broadcast({
                type: "add",
                path: data.path
            });
        });
        tailTracker.eventEmitter.on("update", (data) => {
            this.broadcast({
                type: "update",
                path: data.path,
                events: data.events
            });
        });
        tailTracker.eventEmitter.on("remove", (data) => {
            this.broadcast({
                type: "remove",
                path: data.path
            });
        });

        return wss;
    },

    // Browsers let any website connect to any WebSocket. Without this check,
    // every page the user visits is able to read the logs. Requests without an
    // origin are not from a browser.
    isAllowed(headers, allowedOrigins) {
        const origin = headers.origin;

        if (
            !origin ||
            allowedOrigins.includes("*") ||
            allowedOrigins.includes(origin)
        ) {
            return true;
        }

        // Proxies might change the host and pass along the original.
        const hosts = [
            headers.host,
            (headers["x-forwarded-host"] || "").split(",")[0].trim()
        ];

        return hosts.some((host) => {
            try {
                const url = new URL(origin);

                // Parsing both removes the protocol's default port.
                return host && new URL(`${url.protocol}//${host}`).host === url.host;
            } catch {
                return false;
            }
        });
    },

    broadcast(message) {
        const str = JSON.stringify(message);
        wss.clients.forEach(function each(wsClient) {
            if (wsClient.readyState === ws.WebSocket.OPEN) {
                wsClient.send(str);
            }
        });
    },

    initialize(wsClient, tailTracker) {
        for (const tail of Object.values(tailTracker.tails)) {
            wsClient.send(
                JSON.stringify({
                    type: "add",
                    path: tail.path
                })
            );
            wsClient.send(
                JSON.stringify({
                    type: "update",
                    path: tail.path,
                    events: tail.events
                })
            );
        }
    }
};
