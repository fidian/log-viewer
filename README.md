# Log Viewer

Follow log files in your browser. Point `log-viewer` at files, directories or globs and it serves a page with live updates, searching and filtering. People can read the logs without being able to run commands on the server.

![Screenshot](images/screenshot.png)

## Usage

Requires Node.js 22 or newer.

    npm install -g @fidian/log-viewer
    log-viewer /var/log/syslog "/var/log/nginx/*.log"

Then open <http://localhost:8888/>. Files that do not exist yet are picked up when they appear. For a directory, the files directly inside are followed.

**Quote globs.** Otherwise the shell expands them, and files created later are not noticed.

| Option | Meaning |
|---|---|
| `--allow-origin=ORIGINS` | Other websites that may read the logs, separated by commas. See [Security](#security). |
| `--buffer=LINES` | Lines to keep in memory for each file and send when a browser connects. Default: 2000. |
| `--expire=MIN` | Minutes to remember a removed file, in case it is being rotated. Default: 10. |
| `--frontend=DIR` | Serve a different UI. Only files directly in this folder are served. |
| `--poll` | Poll instead of using filesystem events. Useful for network drives. |
| `--port=PORT` | Port for the web server. Default: 8888. |
| `--quiet` | Only print errors. |

## Searching

* **Text**: finds the exact text.
* **Advanced** (enable in the options menu): words with wildcards and operators.
    * `test*` matches words starting with "test". `*hi*` matches words containing "hi".
    * `"exact text"` in quotes is matched as is.
    * Use `and`, `or`, `not` and parentheses. Words without an operator are joined by `and`. Operators are evaluated from left to right.
* **Regular expression**: `/Error: \d+/`. A badly written expression can lock up the browser tab.
* **[jq](https://jqlang.github.io/jq/manual/)**: start with a pipe, such as `|.user.name`. JSON objects and arrays in a line are replaced with the result. A lone `|` shows lines without JSON.

Matches are highlighted. ANSI colors are shown when not searching.

The options menu also has line wrapping, the time each line was found, the scrollback size and a periodic ping that keeps a session alive.

## Security

There is no login, and the server listens on all network interfaces. Anyone who can reach the port can read the logs. Use a firewall, or a proxy with authentication.

Browsers are only allowed to connect from the page that `log-viewer` serves, so other websites are not able to read your logs. If a proxy changes the `Host` header, have it set `X-Forwarded-Host`, or use `--allow-origin=https://logs.example.com`.

## Problems?

**There are many "Ignoring" lines or a lot of memory is used.** A glob for a folder, such as `"/opt/*/*.log"`, watches everything under `/opt`. List the folders instead: `log-viewer /opt/{app,proxy}/\*.log`. The shell expands the braces and leaves the `*`.

**Chrome stops updating.** Chrome suspends inactive tabs. Add the site to the exceptions at `chrome://settings/performance`.

**A very long line is split.** Lines are limited to 10 MiB.

## Screenshots

Advanced searches

![Advanced searches](images/advanced-searches.png)

Regular expressions

![Regular expressions](images/regexp.png)

Filesystem events

![Filesystem events](images/events.png)

ANSI color output and the options menu.

![ANSI color output and the options menu](images/ansi-and-options.png)

Before a `jq` filter and after a `jq` filter.

![Before a jq filter](images/before-jq.png) ![After a jq filter](images/after-jq.png)

Wrapping long lines and showing the log ingestion timestamps.

![Wrapping long lines and showing log ingestion timestamps](images/wrap-and-timestamp.png)

## Development

`npm test` runs the tests, `npm run lint` checks the code and `npm run build` updates the [bundled libraries](vendor/README.md).

## License

MIT with two additional clauses, see [LICENSE.md](LICENSE.md).
