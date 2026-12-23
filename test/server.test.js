"use strict";

const assert = require("node:assert/strict");
const events = require("events");
const fs = require("fs");
const http = require("http");
const httpServer = require("../lib/http-server");
const net = require("net");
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
        ["https://ok.example"]
    );
    closeLater(t, wss);

    for (const headers of [
        { origin: `http://127.0.0.1:${port}` },
        { origin: "https://ok.example" },
        { origin: "https://logs.example", "x-forwarded-host": "logs.example" },
        { origin: "https://logs.example", host: "logs.example:443" }
    ]) {
        assert.ok((await connect(t, port, headers)).client, headers.origin);
    }

    for (const origin of [
        "https://evil.example",
        "http://127.0.0.1:1",
        "null"
    ]) {
        const { err } = await connect(t, port, { origin });
        assert.match(String(err), /401/, origin);
    }

    assert.equal(output.length, 3);
    assert.ok(wsServer.isAllowed({ origin: "https://any.example" }, ["*"]));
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
        file
    ]);
    await until(() => result.output.includes("Tracking file"));
    assert.match((await get(port, "/")).body, /<title>Log Viewer/);
    const { messages } = await connect(t, port, {
        origin: "https://b.example"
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
