"use strict";

// File names, request URLs and error messages can hold terminal escape
// sequences. Make control characters visible before they reach a console.
module.exports = (value) =>
    String(value).replace(
        // eslint-disable-next-line no-control-regex
        /[\x00-\x1f\x7f-\x9f]/g,
        (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`
    );
