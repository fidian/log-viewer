"use strict";

const events = require("events");
const Tail = require("./tail");

// Longer timeouts overflow and would fire immediately.
const MAX_TIMEOUT = 0x7fffffff;

class TailTracker {
    constructor(expireMin, bufferLines) {
        this.expireMin = expireMin;
        this.bufferLines = bufferLines;
        // path (string) => Tail
        // No prototype, so a file can be called "constructor".
        this.tails = Object.create(null);
        this.removeTimeouts = Object.create(null);
        this.eventEmitter = new events.EventEmitter();
    }

    add(path, stats) {
        // When a file matches more than one pattern, there's an event for each.
        if (this.tails[path] && !this.removeTimeouts[path]) {
            this.change(path);

            return;
        }

        clearTimeout(this.removeTimeouts[path]);
        delete this.removeTimeouts[path];
        this.getTail(path).initialize(stats);
    }

    change(path) {
        this.getTail(path).change();
    }

    getTail(path) {
        if (!this.tails[path]) {
            const tail = new Tail(path, this.bufferLines);
            this.tails[path] = tail;
            this.eventEmitter.emit("add", {
                path
            });
            tail.eventEmitter.on('update', (eventList) => {
                this.eventEmitter.emit('update', {
                    path,
                    events: eventList
                });
            });
        }

        return this.tails[path];
    }

    unlink(path) {
        const tail = this.tails[path];

        if (!tail || this.removeTimeouts[path]) {
            return;
        }

        tail.unlink();
        this.removeTimeouts[path] = setTimeout(() => {
            delete this.removeTimeouts[path];
            tail.eventEmitter.removeAllListeners();
            this.eventEmitter.emit("remove", {
                path
            });
            delete this.tails[path];
        }, Math.min(this.expireMin * 60000, MAX_TIMEOUT));
    }
}

module.exports = TailTracker;
