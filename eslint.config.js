"use strict";

const globals = require("globals");
const js = require("@eslint/js");

module.exports = [
    { ignores: ["frontend/*.min.js"] },
    js.configs.recommended,
    {
        languageOptions: { sourceType: "commonjs", globals: globals.node },
        rules: {
            eqeqeq: "error",
            "no-var": "error",
            "prefer-const": "error"
        }
    },
    {
        files: ["frontend/**"],
        languageOptions: { sourceType: "script", globals: globals.browser }
    },
    {
        files: ["vendor/**"],
        languageOptions: { sourceType: "module", globals: globals.browser }
    }
];
