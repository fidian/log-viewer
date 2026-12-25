"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const Tail = require("../lib/tail");
const { test } = require("node:test");
const { captureConsole, sleep, tempDir, until } = require("./helpers");

function setup(t, content, bufferLines = 100, ...args) {
    const file = path.join(tempDir(t), "test.log");
    const tail = new Tail(file, bufferLines, ...args);
    const seen = [];
    fs.writeFileSync(file, content);
    tail.eventEmitter.on("update", (list) => list.forEach((e) => seen.push(e)));
    t.after(() => tail.recheckClear());

    return {
        file,
        tail,
        start: () => tail.initialize(fs.statSync(file)),
        change: () => tail.change(fs.statSync(file)),
        lines: () =>
            seen.filter((e) => e.type === "line").map((e) => e.content),
        system: () =>
            seen.filter((e) => e.type === "system").map((e) => e.content)
    };
}

test("starts with the last lines and follows new ones", async (t) => {
    const s = setup(t, "1\n2\n3\n4\n", 2);
    s.start();
    await until(() => s.lines().length === 2);
    fs.appendFileSync(s.file, "5\npart");
    s.change();
    await until(() => s.lines().length === 3);
    fs.appendFileSync(s.file, "ial\n");
    s.change();
    await until(() => s.lines().length === 4);
    assert.deepEqual(s.lines(), ["3", "4", "5", "partial"]);
});

test("finds the starting line across several chunks", async (t) => {
    const long = "x".repeat(9000);
    const s = setup(t, `first\n${long}1\n${long}2\n${long}3\n`, 2);
    s.start();
    await until(() => s.lines().length === 2);
    assert.deepEqual(s.lines(), [`${long}2`, `${long}3`]);
});

test("the buffer does not grow past its limit", async (t) => {
    const s = setup(t, "", 3);
    s.start();
    fs.appendFileSync(s.file, "1\n2\n3\n4\n5\n");
    s.change();
    await until(() => s.lines().length === 5);
    assert.deepEqual(
        s.tail.events.map((e) => e.content),
        ["3", "4", "5"]
    );
});

test("handles more events than fit in function arguments", async (t) => {
    const s = setup(t, "", 10);

    for (let i = 0; i < 300000; i += 1) {
        s.tail.newEvent("line", "x");
    }

    await until(() => s.tail.events.length);
    assert.equal(s.tail.events.length, 10);
});

test("invalid UTF-8 does not look like a truncated file", async (t) => {
    const s = setup(t, Buffer.from("caf\xe9 \xe9\xe9\xe9\xe9\n", "latin1"));
    s.start();
    await until(() => s.lines().length === 1);
    fs.appendFileSync(s.file, "next\n");
    s.change();
    await until(() => s.lines().includes("next"));
    assert.equal(s.lines().length, 2);
    assert.deepEqual(s.system(), ["Started tracking file"]);
});

test("a character written in two parts is kept intact", async (t) => {
    const s = setup(t, Buffer.from([0x61, 0xe2, 0x82]));
    s.start();
    await until(() => s.tail.byteIndex >= 3);
    fs.appendFileSync(s.file, Buffer.from([0xac, 0x0a]));
    s.change();
    await until(() => s.lines().length);
    assert.deepEqual(s.lines(), ["a€"]);
});

test("a truncated file is read again without leftovers", async (t) => {
    const s = setup(t, "one\nunfinished");
    s.start();
    await until(() => s.tail.partialLine === "unfinished");
    fs.writeFileSync(s.file, "two\n");
    s.change();
    await until(() => s.lines().length === 2);
    assert.deepEqual(s.lines(), ["one", "two"]);
    assert.deepEqual(s.system(), ["Started tracking file", "File truncated"]);
});

test("an event with an old size does not look like truncation", async (t) => {
    const s = setup(t, "one\n");
    const old = fs.statSync(s.file);
    s.start();
    fs.appendFileSync(s.file, "two\n");
    s.change();
    await until(() => s.lines().length === 2);
    s.tail.change(old);
    await sleep(100);
    assert.deepEqual(s.lines(), ["one", "two"]);
});

test("notices content written right after a change", async (t) => {
    const s = setup(t, "one\n");
    s.start();
    await until(() => s.lines().length === 1);
    fs.appendFileSync(s.file, "two\n");
    await until(() => s.lines().length === 2);
});

test("a file removed right after a change is not a problem", async (t) => {
    const output = captureConsole(t);
    const s = setup(t, "one\n");
    s.start();
    await until(() => s.lines().length === 1);
    s.change();
    fs.unlinkSync(s.file);

    // The second check happens after one second.
    await sleep(1200);

    // Rotation: the file is back with different content.
    s.tail.unlink();
    fs.writeFileSync(s.file, "a new and longer file\n");
    s.start();
    await until(() => s.lines().length === 2);
    assert.deepEqual(s.lines(), ["one", "a new and longer file"]);
    assert.deepEqual(output, []);
});

test("reports read errors and recovers when the file is back", async (t) => {
    const output = captureConsole(t);
    const s = setup(t, "");
    fs.unlinkSync(s.file);
    fs.mkdirSync(s.file);
    s.tail.initialize({ size: 10 });
    await until(() => s.system().length === 2);
    assert.match(s.system()[1], /not a regular file/);
    assert.match(output[0], /Not a regular file: .*test\.log/);
    s.tail.change();
    fs.rmdirSync(s.file);
    fs.writeFileSync(s.file, "back\n");
    s.start();

    // The change from before may already read the new file.
    await until(() => s.lines().length >= 1);
    assert.equal(s.lines()[0], "back");
});

test("reports errors while following", async (t) => {
    captureConsole(t);
    const s = setup(t, "one\n");
    t.mock.method(fs.promises, "open", async () => {
        throw new Error("EIO");
    });
    s.change();
    await until(() => s.system().length === 1);
    assert.match(s.system()[0], /^Error reading new content/);
    s.start();
    await until(() => s.system().length === 3);
    assert.match(s.system()[2], /^Error reading end of file/);
});

test("tries again while another program has a lease on the file", async (t) => {
    const output = captureConsole(t);
    const s = setup(t, "one\ntwo\nthree\n", 2);
    const { open } = fs.promises;
    let failures = 3;
    t.mock.method(fs.promises, "open", async (...args) => {
        if (failures) {
            failures -= 1;
            throw Object.assign(new Error("EAGAIN"), { code: "EAGAIN" });
        }

        return open(...args);
    });
    s.start();
    await until(() => s.lines().length);
    assert.deepEqual(s.lines(), ["two", "three"]);
    assert.equal(failures, 0);

    // Only the first read after the lease looks for the last lines.
    fs.appendFileSync(s.file, "four\n");
    s.change();
    await until(() => s.lines().length > 2);
    assert.deepEqual(s.lines(), ["two", "three", "four"]);
    assert.deepEqual(s.system(), ["Started tracking file"]);
    assert.deepEqual(output, []);
});

test("continues when a refused file is replaced by a regular one", async (t) => {
    const output = captureConsole(t);
    const s = setup(t, "one\n");
    s.start();
    await until(() => s.lines().length === 1);
    fs.unlinkSync(s.file);
    fs.mkdirSync(s.file);
    s.change();
    await until(() => s.system().length === 2);
    fs.rmdirSync(s.file);
    fs.writeFileSync(s.file, "a new file\n");
    s.change();
    await until(() => s.lines().length === 2);
    assert.deepEqual(s.lines(), ["one", "a new file"]);
    assert.equal(output.length, 1);
});

test(
    "a pipe that replaces the file just before opening is refused",
    { skip: process.platform === "win32" },
    async (t) => {
        captureConsole(t);
        const s = setup(t, "one\n");
        const { open } = fs.promises;
        t.mock.method(fs.promises, "open", (...args) => {
            fs.unlinkSync(s.file);
            execFileSync("mkfifo", [s.file]);

            return open(...args);
        });
        s.change();
        await until(() => s.system().length === 1);
        assert.match(s.system()[0], /not a regular file/);
        assert.deepEqual(s.lines(), []);
    }
);

test("splits endless lines", async (t) => {
    const s = setup(t, `${"x".repeat(25)}\nend\n`, 100, {
        lineLength: 10
    });

    // Write in pieces because only unfinished lines are split.
    fs.writeFileSync(s.file, "x".repeat(25));
    s.start();
    await until(() => s.lines().length === 2);
    fs.appendFileSync(s.file, "\n");
    s.change();
    await until(() => s.lines().length === 3);
    assert.deepEqual(
        s.lines().map((x) => x.length),
        [10, 10, 5]
    );
});

test("history is limited by size, oldest first", async (t) => {
    const s = setup(t, "", 100, { bufferBytes: 10 });
    s.tail.newEvent("line", "aaaa");
    s.tail.newEvent("line", "€€");
    await until(() => s.tail.events.length === 2);
    s.tail.newEvent("line", "b");
    await until(() => s.tail.events.length === 2 && s.tail.bufferBytes === 7);
    assert.deepEqual(
        s.tail.events.map((e) => e.content),
        ["€€", "b"]
    );
});

test("the default limits keep a file without newlines small", async (t) => {
    const s = setup(t, "");
    const piece = "x".repeat(1024 * 1024);

    for (let i = 0; i < 80; i += 1) {
        s.tail.receiveText(piece);
    }

    await until(() => s.tail.events.length);
    assert.equal(s.tail.events.length, 64);
    assert.equal(s.tail.bufferBytes, 64 * 1024 * 1024);
});
