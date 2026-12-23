"use strict";

const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const TailTracker = require("../lib/tail-tracker");
const Watcher = require("../lib/watcher");
const { captureConsole, sleep, tempDir, until } = require("./helpers");
const { test } = require("node:test");

function setup(t, patterns, { expire = 10, quiet = true } = {}) {
    const tracker = new TailTracker(expire, 100);
    const watcher = new Watcher(tracker, quiet, false);
    const seen = [];

    for (const type of ["add", "update", "remove"]) {
        tracker.eventEmitter.on(type, (data) => seen.push({ type, ...data }));
    }

    watcher.watch(patterns);
    t.after(async () => {
        await watcher.close();
        Object.values(tracker.tails).forEach((tail) => tail.recheckClear());
        Object.values(tracker.removeTimeouts).forEach(clearTimeout);
    });

    return {
        tracker,
        watcher,
        types: () => seen.map((e) => e.type),
        contents: () =>
            seen.flatMap((e) => e.events || []).map((e) => e.content)
    };
}

test("follows files matching a glob, now and later", async (t) => {
    const output = captureConsole(t);
    const dir = tempDir(t);
    fs.writeFileSync(path.join(dir, "a.log"), "a\n");
    const s = setup(t, [`${dir}/*.log`], { quiet: false });
    await until(() => s.contents().includes("a"));
    fs.writeFileSync(path.join(dir, "b.log"), "b\n");
    await until(() => s.contents().includes("b"));
    fs.appendFileSync(path.join(dir, "a.log"), "more\n");
    await until(() => s.contents().includes("more"));
    fs.unlinkSync(path.join(dir, "a.log"));
    await until(() => s.contents().includes("File removed"));

    // Chokidar can send events for files that do not match.
    const other = path.join(dir, "other\x1b[2J");
    s.watcher.add(other);
    s.watcher.change(other);
    s.watcher.unlink(other);
    assert.equal(output.filter((x) => x.startsWith("Ignoring")).length, 2);
    assert.equal(Object.keys(s.tracker.tails).length, 2);

    // File names must not reach the terminal with escape sequences.
    assert.ok(!output.join("").includes("\x1b"));
});

test("follows a file that's created later", async (t) => {
    const file = path.join(tempDir(t), "later.log");
    const s = setup(t, [file]);
    await sleep(200);
    fs.writeFileSync(file, "hi\n");
    await until(() => s.contents().includes("hi"));
});

test("follows the files directly inside a directory", async (t) => {
    const dir = tempDir(t);
    fs.mkdirSync(path.join(dir, "sub"));
    fs.writeFileSync(path.join(dir, "a.log"), "a\n");
    fs.writeFileSync(path.join(dir, "sub", "b.log"), "b\n");
    const s = setup(t, [dir]);
    await until(() => s.contents().includes("a"));
    await sleep(200);
    assert.ok(!s.contents().includes("b"));
});

test("overlapping patterns do not repeat lines", async (t) => {
    const dir = tempDir(t);
    fs.writeFileSync(path.join(dir, "a.log"), "a\n");
    const s = setup(t, [`${dir}/a.log`, `${dir}/*.log`]);
    await until(() => s.contents().includes("a"));
    await sleep(300);
    assert.deepEqual(s.contents(), ["Started tracking file", "a"]);
    fs.unlinkSync(path.join(dir, "a.log"));
    await until(() => s.contents().includes("File removed"));
    await sleep(300);
    assert.equal(s.contents().length, 3);
});

test("files can be named after object properties", () => {
    const tracker = new TailTracker(10, 100);

    for (const name of ["constructor", "__proto__", "toString"]) {
        assert.equal(tracker.getTail(name).path, name);
    }

    assert.equal(Object.values(tracker.tails).length, 3);
});

test("forgets removed files after a while", async (t) => {
    const file = path.join(tempDir(t), "a.log");
    fs.writeFileSync(file, "a\n");
    const s = setup(t, [file], { expire: 0.002 });
    await until(() => s.contents().includes("a"));
    fs.unlinkSync(file);
    await until(() => s.types().includes("remove"));
    assert.deepEqual(Object.keys(s.tracker.tails), []);
    s.tracker.unlink(file);
    assert.deepEqual(Object.keys(s.tracker.tails), []);
});

test("keeps the history when a removed file returns", async (t) => {
    const file = path.join(tempDir(t), "a.log");
    fs.writeFileSync(file, "a\n");

    // Long enough to overflow a timeout.
    const s = setup(t, [file], { expire: 50000 });
    await until(() => s.contents().includes("a"));
    fs.unlinkSync(file);
    await until(() => s.contents().includes("File removed"));
    await sleep(50);
    fs.writeFileSync(file, "b\n");
    await until(() => s.contents().includes("b"));
    assert.ok(!s.types().includes("remove"));
    assert.deepEqual(
        s.tracker.tails[file].events.map((e) => e.content).slice(0, 3),
        ["Started tracking file", "a", "File removed"]
    );
});

test("watcher errors are reported and do not stop the program", (t) => {
    const output = captureConsole(t);
    const s = setup(t, [path.join(tempDir(t), "a.log")]);
    s.watcher.watchers[0].emit("error", new Error("EACCES: \x1b[2J"));
    assert.deepEqual(output, ["Error: EACCES: \\x1b[2J"]);
});
