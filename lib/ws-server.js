"use strict";

const net = require("net");
const os = require("os");
const printable = require("./printable");
const ws = require("ws");

const MAX_MESSAGE_LENGTH = 1024 * 1024;
let wss = null;

function parseUrl(str) {
    return URL.canParse(str) ? new URL(str) : null;
}

function* splitEvents(message) {
    let events = [];
    let length = 0;

    for (const event of message.events) {
        const eventLength = event.content?.length || 0;

        if (events.length && length + eventLength > MAX_MESSAGE_LENGTH) {
            yield { ...message, events };
            events = [];
            length = 0;
        }

        events.push(event);
        length += eventLength;
    }

    yield { ...message, events };
}

module.exports = {
    attach(server, tailTracker, access) {
        wss = new ws.WebSocketServer({
            server: server,
            // Clients have no reason to send anything.
            maxPayload: 1024,
            verifyClient: ({ req }) => {
                const reason = this.refusal(req.headers, access);

                if (reason) {
                    console.error(printable(`Refused WebSocket: ${reason}`));
                }

                return !reason;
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

    // Browsers let any website connect to any WebSocket, so without these
    // checks every page the user visits is able to read the logs. Returns the
    // reason for refusing the connection or null when it's fine.
    refusal(headers, { allowedHosts = [], allowedOrigins = [], trustProxy } = {}) {
        const forwarded = trustProxy && headers["x-forwarded-host"];
        const host = (forwarded || headers.host || "").split(",")[0].trim();

        // A website can point its own domain at this machine (DNS rebinding).
        // Origin and Host are the same then, so the name must be a known one.
        if (!this.isTrustedHost(host, allowedHosts)) {
            return `host "${host}" is not trusted. If this is your server, use --allow-host=NAME. Behind a proxy, also see --trust-proxy.`;
        }

        const origin = headers.origin;

        // Requests without an origin are not from a browser.
        if (
            !origin ||
            allowedOrigins.includes("*") ||
            allowedOrigins.includes(origin)
        ) {
            return null;
        }

        const url = parseUrl(origin);

        // Parsing both removes the protocol's default port.
        if (url && parseUrl(`${url.protocol}//${host}`)?.host === url.host) {
            return null;
        }

        return `origin "${origin}" does not match host "${host}". Use --allow-origin=ORIGIN to allow that website. Behind a proxy, also see --trust-proxy.`;
    },

    isTrustedHost(host, allowedHosts) {
        const url = parseUrl(`http://${host}`);

        if (!url) {
            return false;
        }

        const name = url.hostname.replace(/^\[|\]$|\.$/g, "");
        const machine = os.hostname().toLowerCase();

        return (
            net.isIP(name) !== 0 ||
            name === "localhost" ||
            name.endsWith(".localhost") ||
            name === machine ||
            name === machine.split(".")[0] ||
            allowedHosts.some((allowed) => allowed.toLowerCase() === name)
        );
    },

    broadcast(message) {
        const clients = [...wss.clients].filter(
            (wsClient) => wsClient.readyState === ws.WebSocket.OPEN
        );
        this.send(clients, message);
    },

    // Splits long lists of events because there's a limit to how long a string
    // can be. The browser adds them together.
    send(clients, message) {
        for (const part of message.events ? splitEvents(message) : [message]) {
            try {
                const str = JSON.stringify(part);
                clients.forEach((wsClient) => wsClient.send(str));
            } catch (err) {
                console.error(printable(err));
            }
        }
    },

    initialize(wsClient, tailTracker) {
        for (const tail of Object.values(tailTracker.tails)) {
            this.send([wsClient], { type: "add", path: tail.path });
            this.send([wsClient], {
                type: "update",
                path: tail.path,
                events: tail.events
            });
        }
    }
};
