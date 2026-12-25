"use strict";

const assert = require("node:assert/strict");
const events = require("events");
const fs = require("fs");
const http = require("http");
const httpServer = require("../lib/http-server");
const net = require("net");
const os = require("os");
const path = require("path");
const wsServer = require("../lib/ws-server");
const { WebSocket } = require("ws");
const { captureConsole, tempDir, until } = require("./helpers");
const { spawn } = require("child_process");
const { test } = require("node:test");

const root = path.resolve(__dirname, "..");

async function listen(t, dir, quiet = true) {
    const server = httpServer.makeServer(dir, quiet);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });

    return { server, port: server.address().port };
}

// Does not clean up the path like fetch() would.
function get(port, url) {
    return new Promise((resolve, reject) => {
        http.get({ port, host: "127.0.0.1", path: url }, (res) => {
            let body = "";
            res.on("data", (data) => (body += data));
            res.on("end", () =>
                resolve({
                    status: res.statusCode,
                    type: res.headers["content-type"],
                    body
                })
            );
        }).on("error", reject);
    });
}

// Finishes before the next test, which could mock timers.
function closeLater(t, wss) {
    t.after(() => {
        wss.clients.forEach((client) => client.terminate());

        return new Promise((resolve) => wss.close(resolve));
    });
}

function connect(t, port, headers) {
    const client = new WebSocket(`ws://127.0.0.1:${port}/`, { headers });
    const messages = [];
    client.on("message", (data) => messages.push(JSON.parse(data)));
    t.after(() => client.terminate());

    return new Promise((resolve) => {
        client.on("open", () => resolve({ client, messages }));
        client.on("error", (err) => resolve({ err }));
    });
}

test("locates the frontend", () => {
    assert.equal(httpServer.dirPath("/app", "frontend"), "/app/frontend");
    assert.equal(httpServer.dirPath("/app", "/x/y"), "/x/y");
    assert.equal(httpServer.dirPath("/app", "./x"), path.resolve("x"));
});

test("serves only files directly in the frontend folder", async (t) => {
    const output = captureConsole(t);
    const dir = tempDir(t);
    fs.mkdirSync(path.join(dir, "web"));
    fs.writeFileSync(path.join(dir, "secret.json"), "secret");
    fs.writeFileSync(path.join(dir, "web", "index.html"), "index");
    fs.writeFileSync(path.join(dir, "web", "..\\secret.json"), "secret");
    const { port } = await listen(t, path.join(dir, "web"), false);

    for (const url of ["/", "/?ping=1", "/a/b/index.html"]) {
        assert.deepEqual(await get(port, url), {
            status: 200,
            type: "text/html",
            body: "index"
        });
    }

    for (const url of [
        "/../secret.json",
        "/..%2fsecret.json",
        "/..\\secret.json",
        "/..",
        "/none.html"
    ]) {
        assert.equal((await get(port, url)).status, 404, url);
    }

    // C1 control characters are escape sequences for some terminals.
    await get(port, "/\x9b2J");
    assert.ok(!output.join("").includes("\x9b"));
});

test("sends history, then updates", async (t) => {
    const { server, port } = await listen(t, root);
    const tracker = {
        tails: { a: { path: "a", events: [1] } },
        eventEmitter: new events.EventEmitter()
    };
    const wss = wsServer.attach(server, tracker);
    closeLater(t, wss);
    const { messages } = await connect(t, port);
    await until(() => messages.length === 2);
    tracker.eventEmitter.emit("add", { path: "b" });
    tracker.eventEmitter.emit("update", { path: "b", events: [2] });
    tracker.eventEmitter.emit("remove", { path: "b" });
    await until(() => messages.length === 5);
    assert.deepEqual(messages, [
        { type: "add", path: "a" },
        { type: "update", path: "a", events: [1] },
        { type: "add", path: "b" },
        { type: "update", path: "b", events: [2] },
        { type: "remove", path: "b" }
    ]);
});

test("other websites are not able to read logs", async (t) => {
    const output = captureConsole(t);
    const { server, port } = await listen(t, root);
    const wss = wsServer.attach(
        server,
        { tails: {}, eventEmitter: new events.EventEmitter() },
        { allowedOrigins: ["https://ok.example"] }
    );
    closeLater(t, wss);

    for (const origin of [`http://127.0.0.1:${port}`, "https://ok.example"]) {
        assert.ok((await connect(t, port, { origin })).client, origin);
    }

    for (const headers of [
        { origin: "https://evil.example" },
        { origin: "http://127.0.0.1:1" },
        { origin: "null" },

        // DNS rebinding, where both are the same.
        { origin: `http://evil.example:${port}`, host: `evil.example:${port}` }
    ]) {
        const { err } = await connect(t, port, headers);
        assert.match(String(err), /401/, headers.origin);
    }

    assert.equal(output.length, 4);
    assert.match(output[0], /--allow-origin/);
    assert.match(output[3], /"evil\.example:\d+" is not trusted.*--allow-host/);
});

test("only known host names are trusted", (t) => {
    t.mock.method(os, "hostname", () => "Box.lan.example");
    const same = (host) => ({ host, origin: `http://${host}` });
    const refused = (headers, access) => !!wsServer.refusal(headers, access);

    for (const host of [
        "localhost:8888",
        "LOCALHOST",
        "app.localhost:8888",
        "127.0.0.1:8888",
        "192.168.1.5",
        "[::1]:8888",
        "box:8888",
        "box.lan.example"
    ]) {
        assert.equal(refused(same(host)), false, host);
    }

    for (const host of [
        "",
        "evil.example",
        "localhost.evil.example",
        "notlocalhost",
        "127.0.0.1.evil.example",
        "box.evil.example"
    ]) {
        assert.ok(refused(same(host)), host);
        assert.ok(refused({ host }), `${host} without origin`);
    }

    const allowedHosts = ["Logs.example"];
    assert.equal(refused(same("logs.example"), { allowedHosts }), false);
    assert.ok(refused(same("evil.example"), { allowedHosts }));

    // Allowing websites does not allow other host names.
    assert.ok(refused(same("evil.example"), { allowedOrigins: ["*"] }));
    assert.equal(
        refused(
            { host: "localhost", origin: "https://any.example" },
            { allowedOrigins: ["*"] }
        ),
        false
    );
});

test("X-Forwarded-Host is only used for a trusted proxy", () => {
    const allowedHosts = ["logs.example"];
    const headers = {
        host: "localhost:8888",
        origin: "https://logs.example",
        "x-forwarded-host": "logs.example:443, other"
    };
    assert.ok(wsServer.refusal(headers, { allowedHosts }));
    assert.equal(
        wsServer.refusal(headers, { allowedHosts, trustProxy: true }),
        null
    );
    assert.match(wsServer.refusal(headers, { trustProxy: true }), /not trusted/);
});

test("large history is sent in parts", async (t) => {
    const { server, port } = await listen(t, root);
    const content = "x".repeat(400000);
    const list = [1, 2, 3, 4, 5].map((id) => ({ id, content }));
    const wss = wsServer.attach(server, {
        tails: { a: { path: "a", events: list } },
        eventEmitter: new events.EventEmitter()
    });
    closeLater(t, wss);
    const { messages } = await connect(t, port);
    await until(() => messages.length === 4);
    assert.deepEqual(
        messages.slice(1).map((m) => m.events.map((e) => e.id)),
        [[1, 2], [3, 4], [5]]
    );
});

test("events that can not be sent do not stop the program", async (t) => {
    const output = captureConsole(t);
    const { server, port } = await listen(t, root);
    const eventEmitter = new events.EventEmitter();
    const bad = {
        toJSON() {
            throw new RangeError("Invalid string length");
        }
    };
    const wss = wsServer.attach(server, {
        tails: { a: { path: "a", events: [bad] } },
        eventEmitter
    });
    closeLater(t, wss);
    const { messages } = await connect(t, port);
    await until(() => messages.length === 1);
    eventEmitter.emit("update", { path: "a", events: [bad] });
    eventEmitter.emit("remove", { path: "a" });
    await until(() => messages.length === 2);
    assert.equal(messages[1].type, "remove");
    assert.deepEqual(output, [
        "RangeError: Invalid string length",
        "RangeError: Invalid string length"
    ]);
});

test("disconnects clients that send a lot or do not respond", async (t) => {
    const output = captureConsole(t);
    t.mock.timers.enable({ apis: ["setInterval"] });
    const { server, port } = await listen(t, root);
    const wss = wsServer.attach(server, {
        tails: {},
        eventEmitter: new events.EventEmitter()
    });
    closeLater(t, wss);
    const { client } = await connect(t, port);
    client.send("x".repeat(2000));
    await until(() => wss.clients.size === 0);
    assert.match(output.join("\n"), /Max payload size exceeded/);

    const { client: alive } = await connect(t, port);
    const [serverSide] = wss.clients;
    t.mock.timers.tick(30000);
    assert.equal(serverSide.isAlive, false);
    await until(() => serverSide.isAlive);
    alive.pause();
    t.mock.timers.tick(60000);
    await until(() => wss.clients.size === 0);
    alive.resume();
});

function run(t, args) {
    const child = spawn(process.execPath, ["server.js", ...args], {
        cwd: root
    });
    const result = { output: "", code: null };
    child.stdout.on("data", (data) => (result.output += data));
    child.stderr.on("data", (data) => (result.output += data));
    child.on("exit", (code) => (result.code = code));
    t.after(() => child.kill());

    return result;
}

async function freePort() {
    const server = net.createServer();
    await new Promise((resolve) => server.listen(0, resolve));
    const { port } = server.address();
    await new Promise((resolve) => server.close(resolve));

    return port;
}

test("the program works from start to finish", async (t) => {
    const file = path.join(tempDir(t), "a.log");
    fs.writeFileSync(file, "hello\n");
    const port = await freePort();
    const result = run(t, [
        `--port=${port}`,
        "--allow-origin=https://a.example, https://b.example",
        "--allow-host=logs.example",
        "--trust-proxy",
        file
    ]);
    await until(() => result.output.includes("Opened server on"));
    assert.match((await get(port, "/")).body, /<title>Log Viewer/);
    const { messages } = await connect(t, port, {
        origin: "https://b.example",
        "x-forwarded-host": "logs.example"
    });
    await until(() => JSON.stringify(messages).includes("hello"));
});

test("rejects bad options", async (t) => {
    for (const option of ["--buffer=lots", "--buffer=-1", "--expire=x"]) {
        const result = run(t, ["--port=0", "--quiet", option, "x.log"]);
        await until(() => result.code !== null, option);
        assert.equal(result.code, 1);
        assert.match(result.output, /must be a number/);
    }
});

test("listens only on this computer unless --host is used", async (t) => {
    const outside = Object.values(os.networkInterfaces())
        .flat()
        .find((item) => item.family === "IPv4" && !item.internal)?.address;

    for (const [options, address] of [
        [[], "127.0.0.1"],
        [["--host=0.0.0.0"], "0.0.0.0"]
    ]) {
        const result = run(t, ["--port=0", ...options, "x.log"]);
        await until(() => result.output.includes("Opened server on"));
        const match = /Opened server on (.*), port (\d+)/.exec(result.output);
        assert.equal(match[1], address);
        assert.equal((await get(match[2], "/")).status, 200);

        if (outside) {
            const request = fetch(`http://${outside}:${match[2]}/`);

            if (options.length) {
                assert.equal((await request).status, 200);
            } else {
                await assert.rejects(request);
            }
        }
    }
});

test("reports a wrong --host or a used port", async (t) => {
    const { port } = await listen(t, root);

    for (const [options, message] of [
        ...["", "0", "0x0", "0.0x0", "\uff10", "127.10", "1.2.3.400"].map((host) => [
            [`--host=${host}`, "--port=0"],
            /--host must be an address/
        ]),
        ...["", "abc", "-1", "1.5", "65536"].map((value) => [
            [`--port=${value}`],
            /--port must be a whole number/
        ]),
        [["--host=192.0.2.1", "--port=0"], /Unable to start.*EADDRNOTAVAIL/],
        [[`--port=${port}`], /Unable to start.*EADDRINUSE/]
    ]) {
        const result = run(t, ["--quiet", ...options, "x.log"]);
        await until(() => result.code !== null, message);
        assert.equal(result.code, 1);
        assert.match(result.output, message);
        assert.doesNotMatch(result.output, /^\s+at /m);
    }
});
