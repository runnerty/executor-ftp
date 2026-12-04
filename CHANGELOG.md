# @runnerty/executor-ftp changelog

## 4.0.0 (unreleased)

Version for Runnerty 4.

- **`@runnerty/module-core` 4** (interpreter 4).
- **Written in TypeScript.** The package is compiled to CommonJS (`dist/`) and published with its declarations. It needs Runnerty 4, which loads a module by the `main` of its package.
- Dependencies: `ssh2-sftp-client` 12.0 → 13.0 (with `ssh2` 1.17). Its API is the same; it is an ES module now and needs Node 22.12 or later (Runnerty 4 needs 22.13).
- The module is SFTP only, as it was: the README said so nowhere, and its examples used the port of FTP (21).
- A command that the client does not have fails the process before connecting to the server (with the same message, `Invalid or missing command`). `connect`, `end`, `on` and `removeListener`, which open or close the connection, are not commands.
- Tests (`npm test`), against an SFTP server in the test (ssh2's `Server` on a temporary folder): every command, the connection (password, private key with passphrase, `user`, port as a text), errors and retries.

### Bug fixes

- **An error of the connection in the middle of a command ends the process once.** 3.x also listened to the errors of the connection itself: the same error ended the process twice, and with `retries` it started two retries at the same time.
- **A `GET` that fails no longer leaves an empty local file** (a file that was there before is not removed).
