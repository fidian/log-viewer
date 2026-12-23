"use strict";

window.findJson = function (stringToTest) {
    const opening = /[{[]/g;

    // Only looks at the characters up to the next one. Searching for "{" and
    // "[" separately would read the rest of the line each time when it has
    // just one of them.
    function findNextOpeningIndex(str, start) {
        opening.lastIndex = start;
        const result = opening.exec(str);
        const index = result ? result.index : -1;
        budget -= (result ? index : str.length) - start;

        return index;
    }

    function findEndOfString(str, pos) {
        let c = str.charAt(pos);

        while (c !== '"') {
            if (c === "") {
                return -1;
            }

            if (c === "\\") {
                pos += 2;
            } else {
                pos += 1;
            }

            c = str.charAt(pos);
        }

        return pos + 1;
    }

    // A line of nothing but "[" would otherwise be scanned to the end once for
    // every bracket. Lines are not trusted, so stop looking after a while.
    // Failing to parse is slow as well, which is why attempts are also limited.
    let attempts = 1000;
    let budget = 10000 + stringToTest.length * 50;

    function findEndOfJson(str, pos) {
        let depth = 0;
        let c = str.charAt(pos);

        while (c !== "") {
            if (c === "{" || c === "[") {
                depth += 1;
                pos += 1;
            } else if (c === "}" || c === "]") {
                depth -= 1;
                pos += 1;
            } else if (c === '"') {
                pos = findEndOfString(str, pos + 1);
            } else {
                pos += 1;
            }

            if (depth === 0) {
                return pos;
            }

            c = str.charAt(pos);
        }

        return -1;
    }

    function testForJson(str, start) {
        const end = findEndOfJson(str, start);
        budget -= (end === -1 ? str.length : end) - start;

        if (end === -1) {
            return null;
        }

        const json = str.substring(start, end);

        try {
            const parsed = JSON.parse(json);

            return {
                start: start,
                end: end,
                parsed: parsed
            };
        } catch {
            return null;
        }
    }

    let start = 0;
    let nextIndex = findNextOpeningIndex(stringToTest, start);
    const matches = [];

    while (nextIndex >= 0 && budget > 0 && attempts > 0) {
        attempts -= 1;

        const result = testForJson(stringToTest, nextIndex);

        if (result) {
            matches.push(result);
            start = result.end;
        } else {
            start = nextIndex + 1;
        }

        nextIndex = findNextOpeningIndex(stringToTest, start);
    }

    return matches.length ? matches : null;
};
