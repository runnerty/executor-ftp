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
```bash
npm i @runnerty/executor-ftp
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
* get: download a file.
* put: upload a file.
* mkdir: create a new directory.
* rmdir: remove the directory or file.
* delete: delete file.
* rename: rename sourcePath to destinationPath.
* chmod: modify rights to destinationPath file.
* list: retrieves a directory listing.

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
