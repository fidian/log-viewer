"use strict";

const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const TailTracker = require("../lib/tail-tracker");
const Watcher = require("../lib/watcher");
const { captureConsole, sleep, tempDir, until } = require("./helpers");
const { test } = require("node:test");

function setup(t, patterns, { expire = 10, poll = false, quiet = true } = {}) {
    const tracker = new TailTracker(expire, 100);
    const watcher = new Watcher(tracker, quiet, poll);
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

// Makes files in a new folder and changes to it, so patterns can be relative.
function workIn(t, files) {
    const dir = fs.realpathSync(tempDir(t));
    const previous = process.cwd();

    for (const file of files) {
        fs.mkdirSync(path.join(dir, path.dirname(file)), { recursive: true });
        fs.writeFileSync(path.join(dir, file), "x\n");
    }

    fs.mkdirSync(path.join(dir, "work"), { recursive: true });
    process.chdir(path.join(dir, "work"));
    t.after(() => process.chdir(previous));

    return dir;
}

// Checks which files are followed at the start for each pattern.
async function checkFollowed(t, expected) {
    const cases = Object.entries(expected).map(([pattern, files]) => {
        const { tracker } = setup(t, [pattern]);

        return {
            pattern,
            files: files.toSorted(),
            followed: () => Object.keys(tracker.tails).sort()
        };
    });

    await until(() =>
        cases.every((c) => c.followed().length >= c.files.length)
    ).catch(() => {});
    await sleep(300);

    for (const { pattern, files, followed } of cases) {
        assert.deepEqual(followed(), files, `Followed for ${pattern}`);
    }
}

// The folders that are watched, relative to the current one.
function watchedFolders(s) {
    return s.watcher.watchers
        .flatMap((watcher) => Object.keys(watcher.getWatched()))
        .map((dir) => path.relative(process.cwd(), dir))
        .filter((dir) => !dir.startsWith(".."))
        .sort();
}

test("matches globs and reports paths as they were given", async (t) => {
    const dir = workIn(t, [
        "other/a.log",
        "work/a.log",
        "work/b.log",
        "work/ab.log",
        "work/.hidden.log",
        "work/UPPER.LOG",
        "work/sp ace.log",
        "work/logs/a.log",
        "work/logs/b.log",
        "work/logs/c.txt",
        "work/logs/.hidden.log",
        "work/logs/.dir/a.log",
        "work/logs/one/a.log",
        "work/logs/one/b.log",
        "work/logs/one/deep/a.log",
        "work/logs/two/a.log"
    ]);
    const top = ["a.log", "ab.log", "b.log", "sp ace.log"];
    const logs = ["logs/a.log", "logs/b.log"];
    const nested = ["logs/one/a.log", "logs/two/a.log"];
    const all = [
        ...logs,
        ...nested,
        "logs/one/b.log",
        "logs/one/deep/a.log"
    ];

    await checkFollowed(t, {
        "*.log": top,
        "./*.log": top,
        [`${dir}/work/*.log`]: top.map((file) => `${dir}/work/${file}`),
        "*.LOG": ["UPPER.LOG"],
        ".*.log": [".hidden.log"],
        "sp *.log": ["sp ace.log"],
        "{a,b}.log": ["a.log", "b.log"],
        "{a..b}.log": ["a.log", "b.log"],
        "*(a|b).log": ["a.log", "ab.log", "b.log"],
        "../other/*.log": ["../other/a.log"],
        "../w*/logs/*.log": logs.map((file) => `../work/${file}`),
        "logs/*.log": logs,
        "./logs/*.log": logs,
        "logs/*": [...logs, "logs/c.txt"],
        "logs/**": [...all, "logs/c.txt"],
        "logs/**/*.log": all,
        "**/a.log": ["a.log", "logs/a.log", ...nested, "logs/one/deep/a.log"],
        "logs/**/deep/*.log": ["logs/one/deep/a.log"],
        "logs/*/a.log": nested,
        "l*/o*/a.log": ["logs/one/a.log"],
        "logs/.*/a.log": ["logs/.dir/a.log"],
        "logs/{one,two}/*.log": [...nested, "logs/one/b.log"],
        "logs/{a.log,one/b.log}": ["logs/a.log", "logs/one/b.log"],
        "{logs/{one,x/y},logs}/a.log": ["logs/a.log", "logs/one/a.log"],

        // These have never followed anything.
        "!a.log": [],
        "!logs/*.log": [],
        "logs//*.log": [],
        "logs/../*.log": [],
        "logs\\*.log": []
    });
});

test("matches files and directories without wildcards", async (t) => {
    const dir = workIn(t, [
        "work/a.log",
        "work/logs/a.log",
        "work/logs/.hidden",
        "work/logs/one/a.log"
    ]);
    const logs = ["logs/.hidden", "logs/a.log"];

    await checkFollowed(t, {
        "a.log": ["a.log"],
        "./a.log": ["a.log"],
        "../work/a.log": ["../work/a.log"],
        [`${dir}/work/a.log`]: [`${dir}/work/a.log`],
        logs,
        "logs/": logs,
        "./logs": logs,
        ".": ["a.log"]
    });
});

test("follows files whose names look like globs", async (t) => {
    workIn(t, [
        "work/a[1].log",
        "work/a1.log",
        "work/x (1).log",
        "work/x 1.log",
        "work/what?.log",
        "work/+(p).log",
        "work/[d]/a.log",
        "work/{a,b}/a.log",
        "work/(d)/a.log"
    ]);

    await checkFollowed(t, {
        "a[1].log": ["a1.log", "a[1].log"],
        "x (1).log": ["x (1).log"],
        "what?.log": ["what?.log"],
        "+(p).log": ["+(p).log"],
        "[d]/a.log": ["[d]/a.log"],
        "{a,b}/a.log": ["{a,b}/a.log"],
        "(d)/a.log": ["(d)/a.log"]
    });
});

// Chokidar 3 only supported globs with a * or a {.
test("supports globs without a star", async (t) => {
    workIn(t, ["work/a.log", "work/b.log", "work/c1/x.log", "work/logs/a.log"]);
    const files = ["a.log", "b.log"];

    await checkFollowed(t, {
        "?.log": files,
        "[ab].log": files,
        "@(a|b).log": files,
        "(a|b).log": files,
        "!(x).log": files,
        "c[0-9]/x.log": ["c1/x.log"]
    });
});

test("only watches folders that can have matching files", async (t) => {
    workIn(t, [
        "work/logs/a.log",
        "work/logs/one/a.log",
        "work/logs/one/deep/a.log",
        "work/logs/x.log/a.log",
        "work/other/deep/a.log"
    ]);

    for (const [pattern, file, folders] of [
        ["*/a.log", "logs/a.log", ["", "logs", "other"]],
        ["logs/*", "logs/a.log", ["", "logs"]],
        ["logs/*.log", "logs/a.log", ["", "logs"]],
        ["{logs/one,no}/*.log", "logs/one/a.log", ["", "logs", "logs/one"]]
    ]) {
        const s = setup(t, [pattern]);
        await until(() => s.tracker.tails[file], file);
        await sleep(200);
        assert.deepEqual(watchedFolders(s), folders, pattern);
    }
});

for (const poll of [false, true]) {
    test(`follows rotated files, polling: ${poll}`, async (t) => {
        workIn(t, ["work/logs/a.log"]);
        const s = setup(t, ["logs/*.log"], { poll });
        const has = (text) => until(() => s.contents().includes(text), text);
        await has("x");
        fs.renameSync("logs/a.log", "logs/a.log.1");
        await has("File removed");
        await sleep(200);
        fs.writeFileSync("logs/a.log", "second\n");
        await has("second");
        fs.appendFileSync("logs/a.log", "third\n");
        await has("third");
        assert.deepEqual(Object.keys(s.tracker.tails), ["logs/a.log"]);
    });

    test(`follows new and returning folders, polling: ${poll}`, async (t) => {
        workIn(t, ["work/logs/one/a.log"]);
        const s = setup(t, ["logs/*/*.log"], { poll });
        const has = (text) => until(() => s.contents().includes(text), text);
        await has("x");
        fs.mkdirSync("logs/two");
        fs.writeFileSync("logs/two/b.log", "two\n");
        await has("two");
        fs.rmSync("logs/one", { recursive: true });
        await has("File removed");
        await sleep(200);
        fs.mkdirSync("logs/one");
        fs.writeFileSync("logs/one/a.log", "back\n");
        await has("back");
        assert.deepEqual(Object.keys(s.tracker.tails).sort(), [
            "logs/one/a.log",
            "logs/two/b.log"
        ]);
    });
}

test("polling notices when the folder of a glob is back", async (t) => {
    const dir = workIn(t, ["work/logs/a.log"]);
    const s = setup(t, [`${dir}/work/logs/*.log`], { poll: true });
    const has = (text) => until(() => s.contents().includes(text), text);
    await has("x");
    fs.rmSync("logs", { recursive: true });
    await has("File removed");
    await sleep(300);
    fs.mkdirSync("logs");
    fs.writeFileSync("logs/a.log", "back\n");
    await has("back");
});

// Editors make these for a moment. Chokidar only leaves them out when it does
// not poll.
test("follows files ending with ~ only when polling", async (t) => {
    workIn(t, ["work/a.log", "work/a.log~"]);

    for (const [poll, files] of [
        [false, ["a.log"]],
        [true, ["a.log", "a.log~"]]
    ]) {
        const { tracker } = setup(t, ["*"], { poll });
        await until(() => Object.keys(tracker.tails).length === files.length);
        await sleep(200);
        assert.deepEqual(Object.keys(tracker.tails).sort(), files);
    }
});

// Chokidar 3 did not notice.
test("follows a glob whose folder is created later", async (t) => {
    const dir = workIn(t, []);
    const patterns = ["logs/*.log", "./logs/*.log", `${dir}/work/logs/*.log`];
    const all = patterns.map((pattern) => setup(t, [pattern]));
    await sleep(200);
    fs.mkdirSync("logs");
    fs.writeFileSync("logs/a.log", "hi\n");
    await until(() => all.every((s) => s.contents().includes("hi")));
});

test("follows symbolic links", async (t) => {
    workIn(t, ["real/a.log", "real/sub/a.log", "work/logs/b.log"]);
    fs.symlinkSync("../real", "link");
    fs.symlinkSync("../../real/a.log", "logs/link.log");
    fs.symlinkSync("missing", "logs/dangling.log");
    fs.symlinkSync("../../real", "logs/dir");

    await checkFollowed(t, {
        "link/*.log": ["link/a.log"],
        "link/**/*.log": ["link/a.log", "link/sub/a.log"],
        "logs/*.log": ["logs/b.log", "logs/link.log"],
        "logs/*/*.log": ["logs/dir/a.log"]
    });

    const s = setup(t, ["logs/link.log", "link/*.log"]);
    await until(() => s.contents().filter((c) => c === "x").length === 2);
    fs.appendFileSync("../real/a.log", "more\n");
    await until(() => s.contents().filter((c) => c === "more").length === 2);
});
