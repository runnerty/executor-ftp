# @runnerty/executor-ftp changelog

## 4.0.0 (unreleased)

Version for Runnerty 4.

- **`@runnerty/module-core` 4** (interpreter 4).
- **Written in TypeScript.** The package is compiled to CommonJS (`dist/`) and published with its declarations. It needs Runnerty 4, which loads a module by the `main` of its package.
- Dependencies: `ssh2-sftp-client` 12.0 → 13.0 (with `ssh2` 1.17). Its API is the same; it is an ES module now and needs Node 22.12 or later (Runnerty 4 needs 24.15.0 or later).
- The module is SFTP only, as it was: the README said so nowhere, and its examples used the port of FTP (21).
- A command that the client does not have fails the process before connecting to the server (with the same message, `Invalid or missing command`). `connect`, `end`, `on` and `removeListener`, which open or close the connection, are not commands.
- Tests (`npm test`), against an SFTP server in the test (ssh2's `Server` on a temporary folder): every command, the connection (password, private key with passphrase, `user`, port as a text), errors and retries.

### New

- **`hostFingerprint`**: the SHA256 fingerprint of the key of the server. With it, the connection is only made to a server that has that key. Without it the key is not checked, as before (see the README).
- `schema.json`: `command` is not limited by a keyword that nothing applied, and `remotePath`, which nothing read, is not there. `useCompression`, which the code reads (it is the third argument of the other methods of the client: the options of `fastGet`, `uploadDir`...), is there.
- README: every command with its params (`recursive`, `mode`, `addtionalOptions`), and the other methods of the client that are commands, with how they are called.

### Bug fixes

- **A killed process closes its connection.** Killed by its timeout or by a stop of its chain, the command went on. With `retries`, when the connection of the killed attempt was closed at last, it failed the process that the retry had ended well and removed the file that the retry had downloaded. The kill closes the connection now, and what a killed attempt does later touches neither the process nor the file of the retry.
- **A process killed while it connects does not run its command.** The kill only closed a connection that was already made: on a slow connection the handshake went on, and the command (a `delete`, say) ran seconds after the process had ended as killed. With `timeout` and `retries`, the killed attempt and the retry both ran it. The kill now cuts the connection that is being made, and a killed attempt runs no command.
- **A `hostFingerprint` that is not a fingerprint fails the process.** An empty `hostFingerprint`, or `SHA256:` alone (an expression whose value is missing, for example), turned the check off without a word: the connection was made to whatever server answered, which got the password. An MD5 fingerprint failed as if the server had another key. When it is given, it must be the SHA256 fingerprint as OpenSSH shows it (with or without `SHA256:`; the spaces around it are ignored): otherwise the process fails before connecting, with a message that says so.
- **A command that worked is not failed by an error while closing the connection** (a GET removed the file it had just downloaded).
- **`EXISTS` of a file that is not there gives `false`** as the data of the process (with `@runnerty/module-core` 4, which no longer turns it into an empty text).
- **`createReadStream` and `createWriteStream` are not commands.** They are methods of the client, so they were taken as commands: the stream that they give was read by nobody, and its error when the connection closed was an error of nobody, which stopped Runnerty (`createWriteStream` emptied the remote file). Like the methods that the client keeps for itself (`fmtError`, the ones that start with `_`), they fail the process before connecting, with `Invalid or missing command`.
- **Another method of the client is found whatever the case of its name** (`fastGet`, `fastPut`, `uploadDir`, `downloadDir`): only the names in lower case (`exists`, `stat`) were.

- **An error of the connection in the middle of a command ends the process once.** 3.x also listened to the errors of the connection itself: the same error ended the process twice, and with `retries` it started two retries at the same time.
- **A `GET` that fails no longer leaves an empty local file** (a file that was there before is not removed).
- **`get` writes to a temporary file renamed when it is complete, and the process ends once the local file is closed**: a `get` that fails, is cut or is killed leaves the last good file as it was.
- **A `get` that is killed leaves no temporary file when the executor is isolated** (`executorIsolation`). The temporary file was removed after the kill had ended the process, and an isolated executor exits as soon as the engine has its result: every kill or timeout left a partial `<destinationPath>.<random>.tmp` next to the file. The kill removes it now, before the process ends (it waits for the file if it is being created), and a stream that opens it after that does not create it again.
- **A replaced file of another user keeps its owner and its group.** The temporary file cannot be given to another user (only root can), and that error was ignored: the new file took the owner and the group of the user of Runnerty (a file of `etl:shared 0660`, in a folder that Runnerty can write as a member of `shared`, became `node:node 0660`, and `etl` could not read it any more), where 3.x, writing the file itself, kept them. The group is kept now, and when the owner cannot be, the complete file is written over the one that was there instead of taking its place, which keeps its owner, group and permissions. (That copy is not whole or nothing: a kill in the middle of it leaves the file cut, as writing it did in 3.x. When the file cannot be written, it is replaced as before.)
- **Only a regular file, or a path where there is nothing, is replaced by the temporary file.** When a link could not be resolved, the temporary file took the place of the link itself: a link that pointed to nothing became a regular file (and the file it pointed to was not written), and in Linux, with the output of Runnerty in a pipe (Docker), `/dev/stdout` became a regular file, which got what was written to the output after it. Anything in `/dev` or `/proc` (with the output in a file, `/dev/stdout` resolved to that file, which was replaced) is written in place now, as a link that points to nothing (its file is created) and a name too long for the temporary file (`ENAMETOOLONG` before).
- **What is written in place and does not end well is removed only if it is a regular file that it created.** A `get` to a named pipe or a device that failed removed it (as root), and in a folder that cannot be written (where the file is written in place) the error of removing the file, `EACCES`, took the place of the error of the process. A pipe, a device and a file that was there are left now, and the error is the one of the process.
- **`writeStreamOptions.flags` with `x` (`"wx"`) does not replace a local file that is there, as in 3.x.** The temporary file existed already, so every `get` failed with `EEXIST`. A `get` with `x` is written in place now: it fails when the local file is there.
