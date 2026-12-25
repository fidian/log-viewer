#!/usr/bin/env node

"use strict";

const httpServer = require("./lib/http-server");
const neodoc = require("neodoc");
const net = require("net");
const { domainToASCII } = require("url");
const TailTracker = require("./lib/tail-tracker");
const Watcher = require("./lib/watcher");
const wsServer = require("./lib/ws-server");

function usage() {
    return `Log Viewer - Watch logs live in a browser. Similar to "tail -f",
except with WebSockets.

Usage:
    log-viewer [options] FILE...

FILE is either a filename, a directory, or a glob. You may specify as many as
you like. Files are all resolved from the current working directory, which is
different from the --frontend option. For a directory, the files directly inside
are watched.

Options:
    --allow-origin=ORIGINS
                    Other websites that may read the logs, separated by commas,
                    such as "https://dashboard.example.com". Use "*" to allow
                    every website.
    --allow-host=HOSTS
                    Host names of this server, separated by commas, such as
                    "logs.example.com". Always allowed are localhost, IP
                    addresses and the name of this machine.
    --buffer=LINES  Number of lines to buffer for each file. When the UI
                    connects, these lines are sent for the initial load of the
                    page. [default: 2000]
    --expire=MIN    Keep deleted files for this many minutes before removing
                    them from memory. [default: 10]
    --help          Display this help message.
    --frontend=DIR  Location where all frontend files are stored. This is a
                    very simple static file server and does not support
                    folders. If there's a request without a filename (such
                    as "/") then this will serve "index.html". When the
                    directory starts with "/", it is root-relative. When
                    starting with ".", it is relative to the current
                    working directory. Otherwise it defaults to the
                    script's folder. [default: frontend]
    --host=ADDRESS  Address to listen on. Without this option, only this
                    computer can connect (127.0.0.1). Use 0.0.0.0 to let other
                    computers connect. There is no login.
    --poll          Enable polling instead of monitoring filesystem events.
    --port=PORT     Specify the HTTP server's port. If proxied, the proxy must
                    support upgrading to a WebSocket. [default: 8888]
    --quiet         Suppress log messages.
    --trust-proxy   Use the X-Forwarded-Host header from a proxy as the host.`;
}

const args = neodoc.run(usage(), {
    laxPlacement: true
});

for (const option of ["--buffer", "--expire"]) {
    if (!(args[option] >= 0)) {
        console.error(`${option} must be a number and not negative`);
        process.exit(1);
    }
}

const port = args["--port"];

if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error("--port must be a whole number from 0 to 65535");
    process.exit(1);
}

// The default is not in the usage text because neodoc would read it as 127.
const host = String(args["--host"] ?? "127.0.0.1").trim();

// Node.js listens on all network interfaces when this is empty or 0, and reads
// 10.10 as 10.0.0.10. Only accept complete addresses and names. A name never
// ends in a number.
if (
    !net.isIP(host) &&
    /(^|\.)(\d+|0x[\da-f]*)?\.?$/i.test(domainToASCII(host) || host)
) {
    console.error("--host must be an address, such as 127.0.0.1");
    process.exit(1);
}

function list(option) {
    return String(args[option] || "")
        .split(",")
        .map((item) => item.trim())
        .filter((item) => item);
}

const dirPath = httpServer.dirPath(__dirname, args["--frontend"]);

if (!args["--quiet"]) {
    console.log("Starting server using configuration:");
    console.log(args);
    console.log(`Frontend file path:: ${dirPath}`);
}

const tailTracker = new TailTracker(args["--expire"], args["--buffer"]);
const watcher = new Watcher(tailTracker, args["--quiet"], args["--poll"]);
watcher.watch(args.FILE);
const server = httpServer.makeServer(dirPath, args["--quiet"]);

// Before the WebSocket server, which throws the same error.
server.on("error", (err) => {
    const problem = server.listening
        ? "Server error"
        : "Unable to start the server";
    console.error(`${problem}: ${err.message}`);
    process.exit(1);
});
wsServer.attach(server, tailTracker, {
    allowedHosts: list("--allow-host"),
    allowedOrigins: list("--allow-origin"),
    trustProxy: args["--trust-proxy"]
});
server.listen({ host, port }, () => {
    if (!args["--quiet"]) {
        const bound = server.address();
        console.log(`Opened server on ${bound.address}, port ${bound.port}`);
    }
});
