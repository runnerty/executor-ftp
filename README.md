<p align="center">
  <a href="http://runnerty.io">
    <img height="257" src="https://runnerty.io/assets/header/logo-stroked.png">
  </a>
  <p align="center">Smart Processes Management</p>
</p>

[![NPM version][npm-image]][npm-url] [![Downloads][downloads-image]][npm-url] [![Dependency Status][david-badge]][david-badge-url] 
<a href="#badge">
  <img alt="code style: prettier" src="https://img.shields.io/badge/code_style-prettier-ff69b4.svg">
</a>


# FTP executor for [Runnerty]:

It transfers files with **SFTP** (over SSH, usually on port 22), with [ssh2-sftp-client](https://github.com/theophilusx/ssh2-sftp-client). Plain FTP and FTPS are not supported.

### Installation:

Through NPM. While Runnerty 4 is a prerelease, the version of the module for it is published with the tag `next`:

```bash
npm i @runnerty/executor-ftp@next
```

You can also add modules to your project with the CLI of [runnerty] 4:

```bash
npx runnerty@next add @runnerty/executor-ftp@next
```

This command installs the module in your project, adds example configuration in your [config.json] and creates an example plan of use.

If you have installed [runnerty] globally (`npm i -g runnerty@next`) you can include the module with this command:

```bash
runnerty add @runnerty/executor-ftp@next
```

### Configuration sample:
```json
{
  "id": "ftp_default",
  "type": "@runnerty-executor-ftp",
  "host": "host.com",
  "port": "22",
  "username": "user",
  "password": "1234"
}
```

```json
{
  "id": "ftp_default",
  "type": "@runnerty-executor-ftp",
  "host": "host.com",
  "port": "22",
  "username": "user",
  "privateKeyPath": "/privateKeys/myPrivateKey.pem"
}
```

Notas:
- Puedes usar `username` o `user` en la configuración; internamente se normaliza a `username`.
- Si usas autenticación por clave, utiliza `privateKeyPath` (ruta a fichero PEM) o `privateKey` (contenido PEM). Si `privateKey` apunta a un fichero existente, se leerá automáticamente.

### Plan sample:
```json
{
  "id": "ftp_default",
  "command": "PUT",
  "sourcePath": "./sample.txt",
  "destinationPath": "/remote/sample_file.txt"
}
```

```json
{
  "id": "ftp_default",
  "command": "LIST",
  "sourcePath": "./remoteDir/"
}
```

### Connection:

The config of the executor gives the connection: `host`, `port`, `username` (or `user`), `password`, `privateKey` or `privateKeyPath`, `passphrase`, `readyTimeout` (milliseconds to connect) and `hostFingerprint`. Other options of [ssh2](https://github.com/mscdex/ssh2#client-methods) are not passed to it.

**The key of the server.** Without `hostFingerprint` the key of the server is not checked: the connection is made to whatever answers on that host and port, which then receives the password. Give the SHA256 fingerprint of the server, as OpenSSH shows it, and the process fails when the server has another key:

```json
{
  "id": "ftp_default",
  "type": "@runnerty-executor-ftp",
  "host": "sftp.example.com",
  "username": "myuser",
  "privateKeyPath": "/privateKeys/myPrivateKey.pem",
  "hostFingerprint": "SHA256:nThbg6kXUpJWGl7E1IGOCspRomTxdCARLviKw6E5SY8"
}
```

```bash
ssh-keyscan -t ed25519 sftp.example.com | ssh-keygen -lf -
```

It is the SHA256 fingerprint, with or without `SHA256:` (an MD5 fingerprint is not taken). A `hostFingerprint` that is given and is not one, such as an empty text because the value of its expression is missing, is not taken as "do not check": the process fails before connecting.

**Timeouts.** Only the connection has a time limit (`readyTimeout`). A command on a server that stops answering goes on until the `timeout` of the process, which closes the connection.

### Commands

`command` is written in any case (`GET`, `get`).

| Command  | What it does                                                           | Other params                                                   |
| :------- | :--------------------------------------------------------------------- | :------------------------------------------------------------- |
| `get`    | Downloads the remote file `sourcePath` to the local `destinationPath`. | `addtionalOptions`: the options of `get` of the client         |
| `put`    | Uploads the local file `sourcePath` to the remote `destinationPath`.   | `addtionalOptions`: the options of `put` of the client         |
| `list`   | Lists the remote directory `sourcePath`.                               |                                                                |
| `mkdir`  | Creates the remote directory `destinationPath`.                        | `recursive`                                                    |
| `rmdir`  | Removes the remote directory `destinationPath`.                        | `recursive`                                                    |
| `delete` | Deletes the remote file `destinationPath`.                             | `addtionalOptions: true`: a file that is not there is no error |
| `rename` | Renames the remote `sourcePath` to `destinationPath`.                  |                                                                |
| `chmod`  | Changes the mode of the remote `destinationPath`.                      | `mode`                                                         |

`get` writes the remote file to a temporary file next to `destinationPath` (`<destinationPath>.<random>.tmp`), which takes its place when the download is complete, with the permissions, owner and group of the file it replaces (a file of another user, whom Runnerty cannot give a file to, or a file with other names, hard links, is written over instead when the download is complete, which keeps them, and every name of the file gets the new content). Writing over a file is not whole or nothing: it starts only when the file system has the space the file needs to grow (if not, the process fails with `ENOSPC` and the file is left as it was), and when it fails or the process ends in the middle, the file is left with the start of the new content and, after it, the rest of the old one (it is not emptied first, nor cut to its new size until the copy ends: it is as long as the old file at least, and it can look complete), and the complete file is left in the temporary file, which the error names. A kill does not stop a copy that has started: the process ends when the copy has ended, with the file complete, or with the error of the copy, which names the temporary file, in the error of the kill. When the executor runs isolated (`general.executorIsolation`), Runnerty waits for that only as long as its `cancelGrace` (2 s by default) and then kills the process of the executor: a copy that lasts longer is stopped in the middle, which leaves the file like that (part new, part old), and the process ends with `EXECUTOR_OUTCOME_UNKNOWN`, an error that names no file. Then the warning that the kill writes in the log when it starts to wait (`... is being written: if it does not end, the complete file is <file>.<random>.tmp`) names it; raise `executorIsolation.cancelGrace` for files that take long to copy. A `get` that fails, is cut or is killed removes the temporary file and leaves the file that was there (the last good download) as it was; the process ends when the local file is complete. `addtionalOptions.writeStreamOptions.mode` gives the permissions of a local file that the `get` creates (a number, or a text in octal: `"600"` for a key that only its owner reads); the umask takes out of them, the temporary file has them while it is written, and a local file that is there keeps its own. It is written in place when `addtionalOptions.writeStreamOptions.flags` appends (`"a"`), does not replace a file (`"wx"`: a `get` fails when the local file is there, as in 3.x) or writes into the file that is there (`"r+"`, with `start`, to resume a download: the local file must be there, and what a `get` that fails wrote in it is left), when the path is not a regular file (a pipe, a device, `/dev/stdout`, a link that points to nothing), or when the temporary file cannot be created (a folder that cannot be written, with a file that can): then a `get` that fails or is killed removes only a local file that it created (with `"wx"`, a file that another `get` created first is not, and this one fails with `EEXIST`), and leaves one that was there. (`fastGet` and `downloadDir` write in place.)

Their params:

| Param              | Type              | Description |
| :----------------- | :---------------- | :---------- |
| `sourcePath`       | string            | The file or directory that the command reads. |
| `destinationPath`  | string            | The file or directory that the command writes, creates, changes or removes. |
| `recursive`        | boolean           | `mkdir`: it also creates the directories above that are missing. `rmdir`: it also removes what the directory has in it. `false` by default. |
| `mode`             | string or number  | `chmod`: as a text, the mode in octal (`"644"`); as a number, the number as it is (`420`, which is 644 in octal). JSON has no octal numbers: write it as a text. |
| `addtionalOptions` | object or boolean | (The name is written like this, without the `i`: `additionalOptions` is not read.) `get` and `put`: the options of the client (`readStreamOptions`, `writeStreamOptions`, `pipeOptions`). `delete`: `true`, so that a file that is not there is not an error. `mkdir` and `rmdir`: `true`, or `{ "recursive": true }`, is the same as `recursive`. |
| `useCompression`   | object            | Only for the other methods of the client (below): their third argument, which is their options. |

```json
{
  "id": "ftp_default",
  "command": "mkdir",
  "destinationPath": "/remote/2026/12/reports",
  "recursive": true
}
```

```json
{
  "id": "ftp_default",
  "command": "chmod",
  "destinationPath": "/remote/sample_file.txt",
  "mode": "644"
}
```

#### Other methods of the client

Any other method of [ssh2-sftp-client](https://github.com/theophilusx/ssh2-sftp-client#documentation) is a command too, by its name in any case: `exists`, `stat`, `lstat`, `realPath`, `cwd`, `fastGet`, `fastPut`, `uploadDir`, `downloadDir`, `rcopy` and `posixRename`. What the method gives back is the data of the process (`exists` gives `d`, `-` or `l`, or `false` when the path is not there).

The method is called with `sourcePath` as its first argument, `destinationPath` as the second one and `useCompression` as the third one (the names are the ones of 3.x). So `sourcePath` is the remote path of `exists` and `stat`, and the local file or directory of `fastPut` and `uploadDir`; and the options of `fastGet`, `fastPut`, `uploadDir` and `downloadDir` are given in `useCompression`, not in `addtionalOptions`:

```json
{
  "id": "ftp_default",
  "command": "uploadDir",
  "sourcePath": "./reports",
  "destinationPath": "/remote/reports",
  "useCompression": { "useFastput": true }
}
```

The methods that open or close the connection (`connect`, `end`), the ones that give a stream (`createReadStream`, `createWriteStream`) and the ones that the client keeps for itself are not commands: the process fails with `Invalid or missing command`.

### Output (Process values):
* `PROCESS_EXEC_DATA_OUTPUT`: Response output data.
* `EXTRA_DATA`: It is possible to work with the parsed values of the response.

`LIST` command return a JSON with this properties:
```bash
type: // file type(-, d, l)
name: // file name
size: // file size
modifyTime: // file timestamp of modified time
accessTime: // file timestamp of access time
rights: {
    user:
    group:
    other:
},
owner: // user ID
group: // group ID
```



[Runnerty]: http://www.runnerty.io
[downloads-image]: https://img.shields.io/npm/dm/@runnerty/executor-ftp.svg
[npm-url]: https://www.npmjs.com/package/@runnerty/executor-ftp
[npm-image]: https://img.shields.io/npm/v/@runnerty/executor-ftp.svg
[david-badge]: https://david-dm.org/runnerty/executor-ftp.svg
[david-badge-url]: https://david-dm.org/runnerty/executor-ftp
[config.json]: http://docs.runnerty.io/config/
[plan.json]: http://docs.runnerty.io/plan/
