# Log Viewer

Follow log files in your browser. Point `log-viewer` at files, directories or globs and it serves a page with live updates, searching and filtering. People can read the logs without being able to run commands on the server.

![Screenshot](images/screenshot.png)

## Usage

Requires Node.js 22 or newer.

    npm install -g @fidian/log-viewer
    log-viewer /var/log/syslog "/var/log/nginx/*.log"

Then open <http://127.0.0.1:8888/>. Files that do not exist yet are picked up when they appear. For a directory, the files directly inside are followed.

**Quote globs.** Otherwise the shell expands them, and files created later are not noticed.

| Option | Meaning |
|---|---|
| `--allow-host=HOSTS` | Host names of this server, separated by commas. See [Security](#security). |
| `--allow-origin=ORIGINS` | Other websites that may read the logs, separated by commas. See [Security](#security). |
| `--buffer=LINES` | Lines to keep in memory for each file and send when a browser connects, up to 64 MiB. Default: 2000. |
| `--expire=MIN` | Minutes to remember a removed file, in case it is being rotated. Default: 10. |
| `--frontend=DIR` | Serve a different UI. Only files directly in this folder are served. |
| `--host=ADDRESS` | Address to listen on. Use `0.0.0.0` to let other computers connect. Default: `127.0.0.1`, only this computer. See [Security](#security). |
| `--poll` | Poll instead of using filesystem events. Useful for network drives. |
| `--port=PORT` | Port for the web server. Default: 8888. |
| `--quiet` | Only print errors. |
| `--trust-proxy` | Use the `X-Forwarded-Host` header from a proxy as the host. |

## Searching

* **Text**: finds the exact text.
* **Advanced** (enable in the options menu): words with wildcards and operators.
    * `test*` matches words starting with "test". `*hi*` matches words containing "hi".
    * `"exact text"` in quotes is matched as is.
    * Use `and`, `or`, `not` and parentheses. Words without an operator are joined by `and`. Operators are evaluated from left to right.
* **Regular expression**: `/Error: \d+/`. A badly written expression can lock up the browser tab.
* **[jq](https://jqlang.github.io/jq/manual/)**: start with a pipe, such as `|.user.name`. JSON objects and arrays in a line are replaced with the result. A lone `|` shows lines without JSON.

Matches are highlighted. ANSI colors are shown when not searching.

The options menu also has line wrapping, the time each line was found, the scrollback size (applied when you press Enter or leave the field) and a periodic ping that keeps a session alive.

## Security

There is no login. By default, only programs on the same computer can connect. That includes other users of the computer, and anyone who gets in through a proxy, SSH tunnel or forwarded port.

To open the page from other computers, use `--host=0.0.0.0` (IPv4), `--host=::` (also IPv6) or the address of one network interface. Then anyone who can reach the port can read the logs, so use a firewall. A proxy with authentication on the same computer is safer and works without `--host`, although other users of that computer can go around it.

A container needs `--host=0.0.0.0`. Publish its port with `-p 127.0.0.1:8888:8888`, because `-p 8888:8888` opens it to the network.

Anyone who can create files in a watched folder can show every file that `log-viewer` can read, by using a symbolic link. Pipes and devices are not shown.

Before version 4.0, the server always listened on all network interfaces.

Other websites are not able to read your logs through your browser. Connections are accepted only when both of these are true:

* The address in the browser uses `localhost`, an IP address, the name of the machine or a name from `--allow-host`.
* The page came from that same address or a website from `--allow-origin`.

**When you use another host name or a reverse proxy, you need to allow it:**

    log-viewer --allow-host=logs.example.com /var/log/syslog

If the proxy changes the `Host` header, have it set `X-Forwarded-Host` and add `--trust-proxy`. The page stays on "connecting" when a connection is refused, and the server prints the reason and the option to use.

## Problems?

**A lot of memory is used.** A glob with `**`, such as `"/opt/**/*.log"`, watches every folder under `/opt`. Name the folders instead, such as `"/opt/{app,proxy}/*.log"`, or use `*` for each level: `"/opt/*/*.log"`.

**Chrome stops updating.** Chrome suspends inactive tabs. Add the site to the exceptions at `chrome://settings/performance`.

**A very long line is split.** Lines are limited to about one million characters.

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

[MIT](LICENSE.md)
