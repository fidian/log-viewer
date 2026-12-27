"use strict";

const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { JSDOM } = require("jsdom");
const { pathToFileURL } = require("url");
const { sleep, until } = require("./helpers");
const { test } = require("node:test");

const frontend = path.resolve(__dirname, "../frontend");

// Values made in the page have other prototypes, which deepEqual rejects.
const plain = (value) => JSON.parse(JSON.stringify(value));

async function open(t, storage = {}) {
    const html = fs.readFileSync(path.join(frontend, "index.html"), "utf8");
    const scripts = [...html.matchAll(/<script src="([^"]*)"/g)];
    const dom = new JSDOM(html.replace(/<script.*<\/script>/g, ""), {
        url: "http://localhost:8888/",
        pretendToBeVisual: true,
        runScripts: "outside-only"
    });
    const { window } = dom;
    const sockets = [];
    t.after(() => window.close());
    window.WebSocket = class {
        constructor(url) {
            this.url = url;
            sockets.push(this);
        }

        close() {
            this.onclose();
        }
    };
    window.console.debug = () => {};
    window.console.error = () => {};

    for (const [key, value] of Object.entries(storage)) {
        window.localStorage.setItem(key, value);
    }

    for (const [, name] of scripts) {
        const file = path.join(frontend, name);
        new vm.Script(fs.readFileSync(file, "utf8"), {
            filename: pathToFileURL(file).href
        }).runInContext(dom.getInternalVMContext());
    }

    if (window.document.readyState !== "complete") {
        await new Promise((resolve) =>
            window.addEventListener("load", resolve)
        );
    }

    const page = {
        window,
        sockets,
        document: window.document,
        eval: (code) => dom.getInternalVMContext().eval(code),
        send: (message) =>
            sockets.at(-1).onmessage({ data: JSON.stringify(message) }),
        log: (...lines) =>
            page.send({
                type: "update",
                path: "a.log",
                events: lines.map((content) => ({
                    type: "line",
                    when: 0,
                    content
                }))
            }),
        logs: () => window.document.body.firstChild.children[1],
        rows: () => [...page.logs().children].map((row) => row.textContent),
        highlights: () =>
            [...page.logs().querySelectorAll("span")].map(
                (span) => span.textContent
            ),
        search: async (text) => {
            const input = window.document.getElementById("initialFocus");
            input.value = text;
            input.dispatchEvent(new window.Event("input"));
            await sleep(40);
        },
        toggle: async (label) => {
            const element = [...window.document.querySelectorAll("label")].find(
                (item) => item.textContent.includes(label)
            );
            element.dispatchEvent(
                new window.MouseEvent("click", { cancelable: true })
            );
            await sleep(40);
        },
        redraw: () => sleep(40)
    };
    sockets[0].onopen();
    page.send({ type: "add", path: "a.log" });
    await page.redraw();

    return page;
}

const selected = { filename: "a.log" };
const advanced = { ...selected, advancedSearches: "1" };

test("findJson finds objects and arrays", async (t) => {
    const { window } = await open(t);
    const find = (str) => plain(window.findJson(str));
    assert.equal(find("nothing"), null);
    assert.equal(find("[broken { \"x"), null);
    assert.equal(find("[a] {b}"), null);
    assert.deepEqual(find('x {"a":"}\\""} [1]'), [
        { start: 2, end: 13, parsed: { a: '}"' } },
        { start: 14, end: 17, parsed: [1] }
    ]);
    assert.deepEqual(
        find('{"a":1}{"b":2}').map((x) => x.parsed),
        [{ a: 1 }, { b: 2 }]
    );
});

test("findJson does not hang on hostile lines", async (t) => {
    const { window } = await open(t);

    for (const [str, count] of [
        ["[".repeat(300000), 0],
        ['["'.repeat(150000), 0],
        ["[] ".repeat(700000), 1000],
        ["{} ".repeat(700000), 1000],
        ["[a]".repeat(700000), 0],
        ["{a}".repeat(700000), 0]
    ]) {
        const start = Date.now();
        assert.equal((window.findJson(str) || []).length, count);
        const time = Date.now() - start;
        assert.ok(time < 5000, `${str.substring(0, 6)} took ${time} ms`);
    }
});

test("simpleQuery operators", async (t) => {
    const { window } = await open(t);

    for (const [query, input, expected] of [
        ["a b", "b a", true],
        ["a b", "a", false],
        ["a and b", "a", false],
        ["a or b", "b", true],
        ["a or b", "a b", true],
        ["a or b", "c", false],
        ["(a or b) c", "b c", true],
        ["(a or b) c", "b", false],
        ["c (a or b)", "c", false],
        ["a or b c", "a", false],
        ["not a", "b", true],
        ["not a", "a", false],
        ["not (a or b)", "b", false],
        ["not (a or b)", "c", true],
        ["not (a b)", "a", true],
        ["test*", "tester", true],
        ["test*", "attest", false],
        ["*hi*", "thing", true],
        ["a*c", "abbc", true],
        ["foo-bar", "x foo - bar", true],
        ['"a.b"', "a.b", true],
        ['"a.b"', "axb", false],
        ['"or"', "or", true],
        ["A", "a", false]
    ]) {
        const name = `${query} with ${input}`;
        const bool = window.simpleQuery(query);
        assert.equal(bool(input), expected, name);
        assert.equal(bool(input), expected, `${name}, again`);
        const positions = window.simpleQuery(query, { returnPositions: true });
        assert.equal(!!positions(input), expected, `${name}, positions`);
    }

    assert.ok(window.simpleQuery("A", { caseInsensitive: true })("a"));
    assert.ok(window.simpleQuery("a", { multi: true })(["b", "a"]));
    assert.ok(window.simpleQuery("not a", { multi: true })(["b"]));
    assert.deepEqual(
        plain(window.simpleQuery("a or b", { returnPositions: true })("b a")),
        [
            [2, 3],
            [0, 1]
        ]
    );

    for (const query of ["", "(a", "a)", "()", "a or", "not", '"a']) {
        assert.throws(() => window.simpleQuery(query), undefined, query);
    }
});

test("log content is never treated as HTML", async (t) => {
    const page = await open(t, { ...selected, showAnsi: "1", showTimes: "1" });
    const bad = '<img src=x onerror="alert(1)">';
    page.send({ type: "add", path: bad });
    page.log(bad, `\x1b[31m${bad}`, `{"a":"${bad.replace(/"/g, "'")}"}`);
    await page.redraw();
    assert.equal(page.rows().length, 3);

    for (const search of ["", "img", "/on.*r/", "|.a"]) {
        await page.search(search);
        assert.ok(page.rows().length, search);
        assert.equal(page.document.querySelector("img"), null, search);
    }
});

test("ANSI colors are limited to styles made by the library", async (t) => {
    const page = await open(t, { ...selected, showAnsi: "1" });
    page.log("\x1b[31mred\x1b[0m \x1b[38;2;1;2;3;url(x)mz");
    await page.redraw();
    assert.match(page.logs().innerHTML, /<span style="color: ?rgb/);
    assert.ok(!page.logs().innerHTML.includes('url(x)"'));
    await page.search("red");
    assert.deepEqual(page.highlights(), ["red"]);
});

test("text search highlights each match once", async (t) => {
    const page = await open(t, selected);
    page.log("aaaa", "", "Ab", "none");
    await page.redraw();
    assert.deepEqual(page.rows(), ["aaaa", "\n", "Ab", "none"]);
    await page.search("aa");
    assert.deepEqual(page.rows(), ["aaaa"]);
    assert.deepEqual(page.highlights(), ["aaaa"]);
    await page.search("a");
    assert.deepEqual(page.rows(), ["aaaa"]);
    await page.toggle("A=a");
    assert.deepEqual(page.rows(), ["aaaa", "Ab"]);
});

test("regular expressions", async (t) => {
    const page = await open(t, selected);
    page.log("cat cot", "dog", "");
    await page.search("/c.t/");
    assert.deepEqual(page.rows(), ["cat cot"]);
    assert.deepEqual(page.highlights(), ["cat", "cot"]);

    // Matches without any characters.
    await page.search("/^(?=.*o)/");
    assert.deepEqual(page.rows(), ["cat cot", "dog"]);
    await page.search("/(/");
    assert.deepEqual(page.rows(), []);
    assert.equal(page.eval("filter.valid"), false);
});

test("advanced search", async (t) => {
    const page = await open(t, advanced);
    page.log("foo food", "bar", "foo bar");
    await page.search("foo* fo*");
    assert.deepEqual(page.rows(), ["foo food", "foo bar"]);
    assert.deepEqual(page.highlights(), ["foo", "foo", "foo"]);
    await page.search("not foo");
    assert.deepEqual(page.rows(), ["bar"]);
    await page.search("(foo and bar) or food");
    assert.equal(page.rows().length, 2);
    await page.search("(foo");
    assert.equal(page.eval("filter.valid"), false);
    await page.search(" ");
    assert.equal(page.rows().length, 3);
});

test("changing the search type applies right away", async (t) => {
    const page = await open(t, { ...advanced, configPanelOpen: "1" });
    page.log("(foo", "bar");
    await page.search("(foo");
    assert.deepEqual(page.rows(), []);
    await page.toggle("Use advanced");
    assert.deepEqual(page.rows(), ["(foo"]);
    assert.equal(page.eval("filter.valid"), true);
});

test("jq filters", async (t) => {
    const page = await open(t, selected);
    page.log('x {"a":1}{"a":2} y', "plain", '{"__proto__":{"bad":1},"a":3}');
    await page.search("|.a");
    assert.deepEqual(page.rows(), ["x 12 y", "3"]);
    await page.search("|. * . | .a");
    assert.equal(page.window.eval("({}).bad"), undefined);
    await page.search("|.a.b");
    assert.deepEqual(page.rows(), []);
    await page.search("|.[");
    assert.equal(page.eval("filter.valid"), false);
    await page.search("plain");
    await page.search("|");
    assert.deepEqual(page.rows(), ["plain"]);
    assert.deepEqual(page.highlights(), []);
});

test("keeps updating a file that was removed and returned", async (t) => {
    const page = await open(t, selected);
    page.send({ type: "remove", path: "a.log" });
    page.log("not tracked");
    page.send({ type: "add", path: "a.log" });
    await page.redraw();
    page.log("back");
    await page.redraw();
    assert.deepEqual(page.rows(), ["back"]);
});

test("limits the scrollback", async (t) => {
    const page = await open(t, { ...selected, bufferLines: "2" });
    page.log("1", "2", "3");
    await page.redraw();
    assert.deepEqual(page.rows(), ["2", "3"]);
    page.eval("state.bufferLines = 1; bridge.adjustBufferLines(1)");
    assert.equal(page.eval("bridge.files.get('a.log').length"), 1);

    // A negative number used to be an endless loop.
    page.eval("state.bufferLines = -1");
    assert.equal(page.eval("state.bufferLines"), 2000);
});

test("applies the scrollback when done typing", async (t) => {
    const page = await open(t, {
        ...selected,
        configPanelOpen: "1",
        bufferLines: "3"
    });
    const input = page.document.querySelector("[type=number]");
    const send = async (type, value = input.value) => {
        input.value = value;
        input.dispatchEvent(new page.window.Event(type));
        await page.redraw();
    };
    const stored = () => page.window.localStorage.getItem("bufferLines");
    page.log("1", "2", "3");
    await send("input", "");
    assert.equal(input.value, "");
    await send("input", "2");
    page.log("4");
    await page.redraw();
    assert.equal(input.value, "2");
    assert.equal(stored(), "3");
    assert.deepEqual(page.rows(), ["2", "3", "4"]);
    await send("change");
    assert.equal(stored(), "2");
    assert.deepEqual(page.rows(), ["3", "4"]);

    // Others go back to the number in use.
    for (const value of ["", "0", "-5"]) {
        await send("input", value);
        await send("change");
        assert.equal(input.value, "2");
        assert.equal(stored(), "2");
        assert.deepEqual(page.rows(), ["3", "4"]);
    }

    await send("input", "1");
    await send("change");
    assert.equal(stored(), "1");
    assert.deepEqual(page.rows(), ["4"]);
});

test("accepts a very large update", async (t) => {
    const page = await open(t, { bufferLines: "5" });
    page.send({
        type: "update",
        path: "a.log",
        events: new Array(300000).fill({ type: "line", when: 0, content: "" })
    });
    assert.equal(page.eval("bridge.files.get('a.log').length"), 5);
});

test("reconnects and ignores bad messages", async (t) => {
    const page = await open(t, selected);
    assert.equal(page.sockets[0].url, "ws://localhost:8888/");
    page.sockets[0].onmessage({ data: "{" });
    page.sockets[0].onerror(new Error("test"));

    // Wait for the redraw instead of guessing how long it takes. A redraw is
    // scheduled on a timer, so a fixed delay races it under load.
    await until(
        () => page.document.querySelector(".animatedConnectingBar"),
        "the connecting bar to appear"
    );
    assert.ok(page.document.querySelector(".animatedConnectingBar"));
    await until(() => page.sockets.length === 2);
    page.sockets[1].onopen();
    await until(
        () => page.document.querySelector(".animatedConnectingBar") === null,
        "the connecting bar to clear"
    );
    assert.equal(page.document.querySelector(".animatedConnectingBar"), null);
});

test("settings are remembered", async (t) => {
    const page = await open(t, { ...selected, configPanelOpen: "1" });
    page.log("x");

    for (const [label, key] of [
        ["Show ANSI", "showAnsi"],
        ["Show log", "showTimes"],
        ["Wrap", "wrapLines"],
        ["Case insensitive", "caseInsensitiveSearch"]
    ]) {
        await page.toggle(label);
        assert.equal(page.window.localStorage.getItem(key), "1");
    }

    assert.match(page.rows()[0], /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.000x$/);
    const pinged = [];
    page.eval("m").request = async (url) => pinged.push(url);
    const [buffer, ping] = page.document.querySelectorAll("[type=number]");
    buffer.value = "50";
    buffer.dispatchEvent(new page.window.Event("change"));
    ping.value = "0.01";
    ping.dispatchEvent(new page.window.Event("input"));
    assert.equal(page.window.localStorage.getItem("bufferLines"), "50");
    await until(() => pinged.length > 1);
    page.sockets[0].onclose();
});
