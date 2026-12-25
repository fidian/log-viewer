"use strict";

const events = require("events");
const fs = require("fs");
const printable = require("./printable");
const { StringDecoder } = require("string_decoder");
const CHUNK_SIZE = 8192;
const SYSTEM = "system";
const NOT_REGULAR = "NOT_REGULAR";

// A line longer than this is split, otherwise a file without any newlines
// would be held in memory in its entirety.
const MAX_LINE_LENGTH = 1024 * 1024;

// History for one file, in addition to the limit on the number of lines.
const MAX_BUFFER_BYTES = 64 * 1024 * 1024;

// Without this flag, opening a named pipe waits for a writer. Windows does not
// have it.
const OPEN_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0);

// Pipes and devices could block or never end. The first check avoids opening
// them, because that can have side effects. The second is for files that were
// replaced in between.
async function openRegular(path) {
    checkRegular(path, await fs.promises.stat(path));
    const handle = await fs.promises.open(path, OPEN_FLAGS);

    try {
        const stats = await handle.stat();
        checkRegular(path, stats);

        return { handle, stats };
    } catch (err) {
        await handle.close();
        throw err;
    }
}

function checkRegular(path, stats) {
    if (!stats.isFile()) {
        const err = new Error(`Not a regular file: ${path}`);
        err.code = NOT_REGULAR;
        throw err;
    }
}

class Tail {
    constructor(path, bufferLines, limits = {}) {
        this.bufferLines = bufferLines;
        this.maxLineLength = limits.lineLength || MAX_LINE_LENGTH;
        this.maxBufferBytes = limits.bufferBytes || MAX_BUFFER_BYTES;
        this.bufferBytes = 0;
        this.errored = false;
        this.refused = false;
        this.startPending = false;
        this.path = path;
        this.busy = false;
        this.events = [];
        this.eventEmitter = new events.EventEmitter();
        this.newEvents = [];
        this.newEventTimeout = null;
        this.taskQueue = [];
        this.changeQueued = false;
        this.recheckTimeout = null;
        this.resetPosition(0);
    }

    change() {
        this.queueChange();

        // It's possible that we don't get a second change with a second
        // immediate write, or that the data isn't ready to be read by the
        // filesystem. Check again after a small delay.
        this.recheckLater();
    }

    initialize(stats) {
        this.newEvent(SYSTEM, "Started tracking file");
        this.taskQueue.push(() => this.performInitialize(stats));
        this.runTaskQueue();
    }

    newEvent(type, content) {
        const newEvent = {
            type,
            when: Date.now(),
            content
        };
        this.newEvents.push(newEvent);

        if (this.newEventTimeout) {
            return;
        }

        this.newEventTimeout = setTimeout(() => {
            const newEvents = this.newEvents;
            this.newEventTimeout = null;
            this.newEvents = [];
            this.eventEmitter.emit("update", newEvents);
            this.remember(newEvents);
        });
    }

    // Drops the oldest events when there are too many or they are too large.
    remember(newEvents) {
        const size = (event) => Buffer.byteLength(event.content);
        const events = this.events.concat(newEvents);
        let remove = 0;

        for (const event of newEvents) {
            this.bufferBytes += size(event);
        }

        while (
            events.length - remove > this.bufferLines ||
            this.bufferBytes > this.maxBufferBytes
        ) {
            this.bufferBytes -= size(events[remove]);
            remove += 1;
        }

        this.events = events.slice(remove);
    }

    // Set the initial load start position to the byte AFTER the last delimiter
    // we want, or byte 0 (start of file). To find the right spot, load the end
    // of the file and count the delimiters, then keep working backwards until
    // we hit our magic number or run out of bytes.
    //
    // This also runs when a removed file comes back, so nothing from the
    // previous file may survive.
    async performInitialize(stats) {
        this.errored = false;
        this.refused = false;
        this.startPending = false;
        this.resetPosition(0);

        try {
            this.resetPosition(await this.findStart(stats.size));
        } catch (err) {
            // Otherwise the next attempt would read the whole file.
            this.startPending = err.code === "EAGAIN";
            this.readFailed(
                err,
                "Error reading end of file during initialization"
            );
        }

        this.change();
    }

    async findStart(size) {
        if (!size) {
            return 0;
        }

        const { handle } = await openRegular(this.path);

        try {
            return await this.scanBackwards(handle, size, this.bufferLines);
        } finally {
            await handle.close();
        }
    }

    // Load from current byte position to end. The size is checked here instead
    // of using what came with the filesystem event because an earlier read may
    // already have gone past the size in an old event.
    async performChange() {
        if (this.errored) {
            return;
        }

        try {
            const { handle, stats } = await openRegular(this.path);
            this.refused = false;

            try {
                if (this.startPending) {
                    this.resetPosition(
                        await this.scanBackwards(
                            handle,
                            stats.size,
                            this.bufferLines
                        )
                    );
                    this.startPending = false;
                }

                if (stats.size < this.byteIndex) {
                    this.newEvent(SYSTEM, "File truncated");
                    this.resetPosition(0);
                }

                await this.readEndOfFile(handle);
            } finally {
                await handle.close();
            }
        } catch (err) {
            this.readFailed(
                err,
                "Error reading new content at the end of the file"
            );
        }
    }

    queueChange() {
        // A waiting job will read everything, so there's no need for two.
        if (this.changeQueued) {
            return;
        }

        this.changeQueued = true;
        this.taskQueue.push(() => {
            this.changeQueued = false;

            return this.performChange();
        });
        this.runTaskQueue();
    }

    async readEndOfFile(handle) {
        const stream = handle.createReadStream({
            autoClose: false,
            start: this.byteIndex
        });

        for await (const buffer of stream) {
            // Count bytes from the file and not from the decoded string.
            // Invalid or incomplete UTF-8 has a different length once decoded.
            this.byteIndex += buffer.length;
            this.receiveText(this.decoder.write(buffer));
        }
    }

    readFailed(err, message) {
        // The file was removed or is being rotated. An event will arrive when
        // it is back.
        if (err.code === "ENOENT") {
            return;
        }

        // Another program has a lease on the file, such as a Samba or NFS
        // server. It gives that up soon.
        if (err.code === "EAGAIN") {
            this.recheckLater();

            return;
        }

        // Checked again after each change, but reported once.
        if (err.code === NOT_REGULAR) {
            if (!this.refused) {
                this.refused = true;
                this.resetPosition(0);
                console.error(printable(err));
                this.newEvent(SYSTEM, "Not shown because it is not a regular file");
            }

            return;
        }

        console.error(printable(err));
        this.errored = true;
        this.newEvent(SYSTEM, message);
    }

    receiveText(text) {
        const parts = text.split("\n");
        parts[0] = this.partialLine + parts[0];
        this.partialLine = parts.pop();

        for (const part of parts) {
            this.newEvent("line", part);
        }

        while (this.partialLine.length > this.maxLineLength) {
            this.newEvent(
                "line",
                this.partialLine.substring(0, this.maxLineLength)
            );
            this.partialLine = this.partialLine.substring(this.maxLineLength);
        }
    }

    recheckClear() {
        if (this.recheckTimeout) {
            clearTimeout(this.recheckTimeout);
            this.recheckTimeout = null;
        }
    }

    recheckLater() {
        this.recheckClear();
        this.recheckTimeout = setTimeout(() => {
            this.recheckTimeout = null;
            this.queueChange();
        }, 1000);
    }

    resetPosition(byteIndex) {
        this.byteIndex = byteIndex;
        this.decoder = new StringDecoder("utf8");
        this.partialLine = "";
    }

    runTaskQueue() {
        if (this.busy) {
            return;
        }

        const job = this.taskQueue.shift();

        if (!job) {
            return;
        }

        this.busy = true;
        job().then(() => {
            this.busy = false;
            this.runTaskQueue();
        });
    }

    async scanBackwards(handle, endPosition, linesRemaining) {
        const buffer = Buffer.alloc(CHUNK_SIZE);

        while (endPosition > 0) {
            const chunkSize = Math.min(CHUNK_SIZE, endPosition);
            const startPosition = endPosition - chunkSize;

            // Fewer bytes than chunkSize may be read when the file shrinks.
            const { bytesRead } = await handle.read(
                buffer,
                0,
                chunkSize,
                startPosition
            );

            for (let i = bytesRead - 1; i >= 0; i -= 1) {
                // Look for \n
                if (buffer[i] === 0x0a) {
                    linesRemaining -= 1;

                    if (linesRemaining < 0) {
                        return startPosition + i + 1;
                    }
                }
            }

            endPosition = startPosition;
        }

        return 0;
    }

    unlink() {
        this.recheckClear();
        this.newEvent(SYSTEM, "File removed");
    }
}

module.exports = Tail;
