"use strict";

const chokidar = require("chokidar");
const path = require("path");
const picomatch = require("picomatch");
const printable = require("./printable");

// Picomatch also says that "copy (1).log" is a glob, which would match another
// file: "copy 1.log".
const WILDCARD = /[*?[{|]|[@+!]\(/;

// Like Bash, !(...) at the start of a name does not match a leading dot.
// Picomatch would match it.
function compile(globs) {
    return picomatch(
        globs.map((glob) => glob.replace(/(?<!\[)!\(/g, "(?!(?<![^/])[.])!("))
    );
}

// Lists the alternatives in a glob, such as a/x and b/x for {a,b}/x. The glob
// itself is included because there may be a folder with that exact name. The
// alternatives can have ranges, such as {a,{1..3}/b}.
function expandBraces(glob) {
    const [, before, choices, after] =
        glob.match(
            /^(.*?)\{((?:[^{},]|\{[^{},]*\})*,(?:[^{}]|\{[^{},]*\})*)\}(.*)$/s
        ) || [];

    return choices === undefined
        ? [glob]
        : [
            glob,
            ...choices
                .split(",")
                .flatMap((choice) => expandBraces(before + choice + after))
        ];
}

// Lists globs for the folders that lead to a file, such as a and a/* for
// a/*/file.log.
function folderGlobs(glob) {
    const parts = glob.split("/");

    // Files may be at any depth when it ends with **.
    if (parts.at(-1) !== "**") {
        parts.pop();
    }

    return parts
        .map((part, index) => parts.slice(0, index + 1).join("/"))
        .filter(Boolean);
}

// Chokidar does not support globs. Watch the folder before the first wildcard
// and ignore everything that can't lead to a matching file.
function globOptions(glob, base, isFile) {
    // Chokidar watches the current folder when "logs" does not exist yet.
    const isFolder = compile([
        ".",
        base,
        ...new Set(expandBraces(glob).flatMap(folderGlobs))
    ]);

    return {
        ignored: (filePath, stats) => {
            // It's not known what a symbolic link leads to. Chokidar asks
            // again with the stats of its target.
            const unknown = !stats || stats.isSymbolicLink();

            return !(
                ((unknown || stats.isDirectory()) && isFolder(filePath)) ||
                ((unknown || !stats.isDirectory()) && isFile(filePath))
            );
        }
    };
}

class Watcher {
    constructor(tailTracker, quiet, usePolling) {
        this.tailTracker = tailTracker;
        this.quiet = quiet;
        this.usePolling = usePolling;
        this.matchers = [];
        this.watchers = [];
    }

    add(filePath, stats) {
        if (!this.matches(filePath)) {
            if (!this.quiet) {
                console.log("Ignoring add:", printable(filePath));
            }

            return;
        }

        if (!this.quiet) {
            console.log("Tracking file:", printable(filePath));
        }

        this.tailTracker.add(filePath, stats);
    }

    change(filePath, stats) {
        if (!this.matches(filePath)) {
            return;
        }

        this.tailTracker.change(filePath, stats);
    }

    // Chokidar can send events for other files, such as a.log when the folder of
    // missing/a.log does not exist.
    matches(filePath) {
        for (const matcher of this.matchers) {
            if (matcher(filePath)) {
                return true;
            }
        }

        return false;
    }

    unlink(filePath) {
        if (!this.matches(filePath)) {
            if (!this.quiet) {
                console.log("Ignoring remove:", printable(filePath));
            }

            return;
        }

        if (!this.quiet) {
            console.log("Removing file:", printable(filePath));
        }

        this.tailTracker.unlink(filePath);
    }

    close() {
        return Promise.all(this.watchers.map((watcher) => watcher.close()));
    }

    watch(files) {
        // Chokidar doesn't provide correct events if the files are passed as
        // an array. If files is ["a.log", "b.log"] and b.log does not exist
        // when the process starts, then b.log won't be shown even when
        // created.
        for (const file of files) {
            const isFile = compile([file]);
            const { base, isGlob, negated } = picomatch.scan(file);

            // Leaving out files is not supported.
            if (negated) {
                continue;
            }

            this.matchers.push(isFile);
            let target = file;
            let options;

            if (isGlob && WILDCARD.test(file)) {
                // The slash at the end lets chokidar notice, when polling, that
                // a deleted folder is back.
                target = path.join(base || ".", "/");
                options = globOptions(file, target, isFile);
            } else {
                // When this is a directory, track the files directly inside.
                const directory = path.resolve(file);
                this.matchers.push(
                    (filePath) =>
                        path.dirname(path.resolve(filePath)) === directory
                );
                options = { depth: 0 };
            }

            const watcher = chokidar.watch(target, {
                ...options,
                alwaysStat: true,
                // Combines a quick remove and add, except when polling.
                atomic: undefined,
                usePolling: this.usePolling
            });
            this.watchers.push(watcher);
            watcher.on('add', (filePath, stats) => this.add(filePath, stats));
            watcher.on('change', (filePath, stats) => this.change(filePath, stats));
            watcher.on('unlink', (filePath) => this.unlink(filePath));
            watcher.on('error', (err) => console.error(printable(err)));
        }
    }
}

module.exports = Watcher;
