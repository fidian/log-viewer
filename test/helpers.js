"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

// Waits for a condition instead of guessing how long the filesystem takes.
exports.until = async (check, message = "condition") => {
    const end = Date.now() + 10000;

    while (!check()) {
        if (Date.now() > end) {
            throw new Error(`Timed out waiting for ${message}`);
        }

        await exports.sleep(10);
    }
};

exports.sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

exports.tempDir = (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "log-viewer-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    return dir;
};

// Hides and collects what's sent to the console.
exports.captureConsole = (t) => {
    const output = [];

    for (const method of ["log", "error"]) {
        t.mock.method(console, method, (...args) =>
            output.push(args.join(" "))
        );
    }

    return output;
};
