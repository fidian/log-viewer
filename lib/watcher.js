"use strict";

const chokidar = require("chokidar");
const path = require("path");
const picomatch = require("picomatch");
const printable = require("./printable");

class Watcher {
    constructor(tailTracker, quiet, usePolling) {
        this.tailTracker = tailTracker;
        this.quiet = quiet;
        this.usePolling = usePolling;
        this.matchers = [];
        this.watchers = [];
    }

    add(filePath, stats) {
        // Chokidar can send events for other files when watching directories
        // that match globs, such as */file.log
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
        // Chokidar can send events for other files when watching directories
        // that match globs, such as */file.log
        if (!this.matches(filePath)) {
            return;
        }

        this.tailTracker.change(filePath, stats);
    }

    matches(filePath) {
        for (const matcher of this.matchers) {
            if (matcher(filePath)) {
                return true;
            }
        }

        return false;
    }

    unlink(filePath) {
        // Chokidar can send events for other files when watching directories
        // that match globs, such as */file.log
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
            const options = {
                alwaysStat: true,
                usePolling: this.usePolling
            };
            this.matchers.push(picomatch(file));

            // When this is a directory, track the files directly inside.
            if (!picomatch.scan(file).isGlob) {
                const directory = path.resolve(file);
                this.matchers.push(
                    (filePath) =>
                        path.dirname(path.resolve(filePath)) === directory
                );
                options.depth = 0;
            }

            const watcher = chokidar.watch(file, options);
            this.watchers.push(watcher);
            watcher.on('add', (filePath, stats) => this.add(filePath, stats));
            watcher.on('change', (filePath, stats) => this.change(filePath, stats));
            watcher.on('unlink', (filePath) => this.unlink(filePath));
            watcher.on('error', (err) => console.error(printable(err)));
        }
    }
}

module.exports = Watcher;
