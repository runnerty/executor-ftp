/* eslint-disable @typescript-eslint/no-explicit-any --
   `addtionalOptions` are the options of ssh2-sftp-client for each command, as the plan gives them, and the
   other commands of the client are called by their name. */
import crypto = require('crypto');
import fs = require('fs');
import { finished } from 'stream/promises';
import SftpClient = require('ssh2-sftp-client');
import { Executor } from '@runnerty/module-core';
import type { EndOptions } from '@runnerty/module-core';
import {
  commitFile,
  discardFile,
  discardWhenCommitted,
  openInPlace,
  replacedFile,
  writtenFlags,
  writtenPath
} from './replace-file';
import type { ReplacedFile } from './replace-file';

/** The params of a process and the config of the executor (see schema.json), interpreted. */
interface FtpParams {
  /** Only SFTP: there is no other. */
  protocol?: string;
  host?: string;
  port?: number | string;
  username?: string;
  /** The same as `username`. */
  user?: string;
  password?: string;
  /** The key, or the path of its file. */
  privateKey?: string | Buffer;
  privateKeyPath?: string;
  passphrase?: string;
  readyTimeout?: number;
  /**
   * The SHA256 fingerprint of the key of the server, as OpenSSH shows it (`SHA256:...`). With it, the connection
   * is only made to a server that has that key. Without it (undefined or null), the key of the server is not
   * checked. Anything else that is not a SHA256 fingerprint fails the process.
   */
  hostFingerprint?: string | null;

  /** get, put, list, mkdir, rmdir, delete, rename, chmod (in any case), or another method of the client. */
  command?: string;
  sourcePath?: string;
  destinationPath?: string;
  recursive?: boolean;
  mode?: number | string;
  /** (sic: the name of 3.x) The options of ssh2-sftp-client for the command. */
  addtionalOptions?: any;
  /** (the name of 3.x) The third argument of another method of the client: the options of fastGet, uploadDir... */
  useCompression?: unknown;
  /** (the name of 3.x) The fourth argument of another method of the client: none of them takes one now. */
  encoding?: unknown;
}

/**
 * Methods of the client that are not commands: they open and close the connection, or they give a stream, which
 * nobody here would read (and an error of that stream would be of nobody: it would stop Runnerty), or they are
 * the client's own helpers (as are the ones whose name starts with `_`).
 */
const NOT_COMMANDS = new Set([
  'connect',
  'end',
  'on',
  'removelistener',
  'constructor',
  'createreadstream',
  'createwritestream',
  'fmterror',
  'debugmsg'
]);

/** The methods of the client by their name in lower case: a command is written in any case (GET, fastGet). */
const CLIENT_METHODS = new Map(
  Object.getOwnPropertyNames(SftpClient.prototype)
    .filter(name => !name.startsWith('_') && typeof (SftpClient.prototype as any)[name] === 'function')
    .map(name => [name.toLowerCase(), name])
);

/** The fingerprint of a key as OpenSSH writes it, without `SHA256:` nor the padding. */
const fingerprintOf = (key: Buffer): string =>
  crypto.createHash('sha256').update(key).digest('base64').replace(/=+$/, '');

/**
 * The fingerprint that the config asks for, as `fingerprintOf` gives it: the SHA256 fingerprint as OpenSSH writes
 * it (43 characters of base64), with or without `SHA256:` and the padding. Anything else is an error: an MD5
 * fingerprint or an empty text (an expression whose value is missing) must not leave the key unchecked.
 */
function sha256Fingerprint(hostFingerprint: unknown): string | undefined {
  return /^(?:SHA256:)?([A-Za-z0-9+/]{43})=?$/.exec(String(hostFingerprint).trim())?.[1];
}

/**
 * What a kill uses of the client of ssh2-sftp-client: the connection it has open (`sftp`, once it is connected),
 * and how it is closed. (Its own type: the declarations that are published must not name ssh2-sftp-client, a
 * package that is only an ES module, which a project in TypeScript's `node16` mode cannot import as they did,
 * TS1471 and TS2709.)
 */
interface Connection {
  sftp?: unknown;
  client: { destroy(): unknown };
  end(): Promise<unknown>;
}

/**
 * One execution of the process: a retry is another one. A killed execution is marked as ended and its
 * connection is closed, so what it was doing neither goes on nor ends the process (or the retry) later.
 */
interface Attempt {
  ended: boolean;
  sftp?: Connection;
  /** The local file of a GET, while it is not complete (see replacedFile), and the stream that writes it. */
  file?: ReplacedFile;
  stream?: fs.WriteStream;
  /** The local file of a GET, while it is made: a kill waits for it, to remove it. */
  opening?: Promise<ReplacedFile>;
}

/** The `recursive` of mkdir and rmdir: its own param, or in `addtionalOptions` (as a boolean or as a property). */
function recursiveOf(options: FtpParams): boolean {
  if (typeof options.recursive === 'boolean') return options.recursive;
  if (typeof options.addtionalOptions === 'boolean') return options.addtionalOptions;
  if (options.addtionalOptions && typeof options.addtionalOptions === 'object') {
    return Boolean(options.addtionalOptions.recursive);
  }
  return false;
}

class FTPExecutor extends Executor<FtpParams> {
  /** The execution that is running (or the last one). */
  attempt?: Attempt;

  /** Killed (its timeout, or its chain stopped): the connection is closed, and with it the command. */
  override kill(params: FtpParams, reason?: unknown, options?: EndOptions): void | Promise<void> {
    const attempt = this.attempt;
    if (attempt) {
      attempt.ended = true;
      const sftp = attempt.sftp;
      // `end()` only closes a connection that is made. One that is being made is cut here, so the handshake
      // stops and `connect` fails (after an `end()` it would wait for ever: the client then ignores the close).
      if (sftp?.sftp) sftp.end().catch(() => undefined);
      else sftp?.client.destroy();
    }
    if (!attempt) return super.kill(params, reason, options);
    // What a GET wrote of its local file is removed before the process ends. A copy over the file that has started
    // is not stopped: the kill waits for it, and one that fails says in the error where the complete file is (see
    // discardWhenCommitted). (An isolated executor ends its process as soon as it ends: what is left to do after
    // that is not done.)
    const discard = async (): Promise<EndOptions | undefined> => {
      attempt.stream?.destroy();
      const file = attempt.file;
      attempt.file = undefined;
      if (!file) return options;
      const warn = (message: string): void => {
        this.logger.log('warn', `${this.processId} killed: ${message}`);
      };
      await discardWhenCommitted(file, warn);
      if (!file.cut) return options;
      warn(file.cut.message);
      return { ...options, err_output: `${this.processId} - killed: ${reason}. ${file.cut.message}` };
    };
    // (its file is being made: once it is)
    const discarded = attempt.opening ? attempt.opening.then(discard, discard) : discard();
    return discarded.then(ending => super.kill(params, reason, ending));
  }

  override async exec(params: FtpParams): Promise<void> {
    // The process ends once per execution: a retry is another execution, with its own state.
    const attempt: Attempt = { ended: false };
    this.attempt = attempt;
    const finish = (options: EndOptions): void => {
      if (attempt.ended) return;
      attempt.ended = true;
      this.end(options);
    };
    const fail = (message: string): void => finish({ end: 'error', messageLog: message, err_output: message });

    const options: FtpParams = { ...params };
    const command = options.command ? String(options.command).toLowerCase() : undefined;

    // `user` is also `username`:
    if (options.user && !options.username) options.username = options.user;

    // The port, as a number:
    if (options.port && typeof options.port === 'string') {
      const parsedPort = Number(options.port);
      if (!Number.isNaN(parsedPort)) options.port = parsedPort;
    }

    // The private key, from privateKeyPath or privateKey (a path or the key itself):
    try {
      if (options.privateKeyPath && !options.privateKey) {
        options.privateKey = fs.readFileSync(options.privateKeyPath);
      } else if (typeof options.privateKey === 'string' && fs.existsSync(options.privateKey)) {
        options.privateKey = fs.readFileSync(options.privateKey);
      }
    } catch (err) {
      fail(`Error reading privateKey/privateKeyPath: ${(err as Error).message}`);
      return;
    }

    // Before connecting: a command that the client does not have.
    const method = command && !NOT_COMMANDS.has(command) ? CLIENT_METHODS.get(command) : undefined;
    if (!method) {
      fail(`Invalid or missing command: ${command}`);
      return;
    }

    // The key that the server must have, if the config says which one. A hostFingerprint that is not a
    // fingerprint is not taken as none: the connection would be made to any server, which gets the password.
    const checkHostKey = options.hostFingerprint !== undefined && options.hostFingerprint !== null;
    const expected = checkHostKey ? sha256Fingerprint(options.hostFingerprint) : undefined;
    if (checkHostKey && !expected) {
      fail(
        'hostFingerprint: it must be the SHA256 fingerprint of the key of the server, as OpenSSH shows it (SHA256:...)'
      );
      return;
    }
    let hostKeyRefused = '';
    const hostVerifier = (key: Buffer): boolean => {
      const actual = fingerprintOf(key);
      if (actual === expected) return true;
      hostKeyRefused = `the host key of the server (SHA256:${actual}) is not the one of hostFingerprint`;
      return false;
    };

    // The local file of a GET is written to a temporary file next to it, which takes its place when it is
    // complete: a GET that fails or is killed leaves the file that was there as it was. (Written in place, when
    // the options ask to append to it or not to replace it, or the temporary file cannot be made: a local file that a
    // failed GET creates is removed, one that was there before is left.)
    const getTarget = command === 'get' && typeof options.destinationPath === 'string' ? options.destinationPath : '';
    // (flags with "a" append to the file; with "x" a file that is there is not replaced: the GET fails, as in 3.x;
    // with "r", "r+", the file that is there is written into, from `start`: a download that is resumed)
    const writeStreamOptions = options.addtionalOptions?.writeStreamOptions;
    const getFlags = String(writeStreamOptions?.flags ?? '');
    const getInPlace = /[ax]|^r/.test(getFlags);
    // (the permissions of the local file, if the GET creates it: as fs takes them, a number or a text in octal)
    const givenMode: unknown = writeStreamOptions?.mode;
    const getMode =
      typeof givenMode === 'number'
        ? givenMode
        : typeof givenMode === 'string' && /^[0-7]+$/.test(givenMode)
          ? parseInt(givenMode, 8)
          : undefined;
    let getOutput: ReplacedFile | undefined;

    // An error of the connection while no command is waiting for it (one that is waiting gets it as its error).
    const sftp = new SftpClient('runnerty', { error: err => fail(`Error ftp: ${err}`) });
    attempt.sftp = sftp;

    try {
      await sftp.connect({
        ...(expected ? { hostVerifier } : {}),
        host: options.host,
        port: options.port as number | undefined,
        username: options.username,
        password: options.password,
        privateKey: options.privateKey,
        passphrase: options.passphrase,
        readyTimeout: options.readyTimeout
      });

      // Killed while it connected: the command is not run.
      if (attempt.ended) {
        await sftp.end().catch(() => undefined);
        return;
      }

      let data: unknown;
      switch (command) {
        case 'list':
          data = await sftp.list(options.sourcePath as string);
          break;
        case 'put':
          data = await sftp.put(
            options.sourcePath as string,
            options.destinationPath as string,
            options.addtionalOptions
          );
          break;
        case 'get':
          if (getTarget && !getInPlace) {
            attempt.opening = replacedFile(getTarget, getMode).then(one => (attempt.file = one));
            try {
              getOutput = await attempt.opening;
            } finally {
              attempt.opening = undefined;
            }
            // (killed while it was opened: the kill has removed it)
            if (attempt.ended) throw new Error('killed');
            // (its own stream: the client resolves when the remote file has been read, not when it is written; a
            // kill that removes the temporary file before it is opened: it is not created again)
            const written = fs.createWriteStream(writtenPath(getOutput), {
              ...writeStreamOptions,
              flags: writtenFlags(getOutput)
            });
            attempt.stream = written;
            const closed = finished(written);
            closed.catch(() => undefined);
            await sftp.get(options.sourcePath as string, written, options.addtionalOptions);
            await closed;
            // (killed while it was written: the file is not replaced)
            if (attempt.ended) throw new Error('killed');
            await commitFile(getOutput);
            // (complete: a kill that comes later does not remove it)
            attempt.file = undefined;
            // (the path of the local file, as the client gives it)
            data = getTarget;
          } else if (getTarget) {
            // Written in place, with the flags of the plan: whether the GET created the file is known by its open
            // (see openInPlace), and an error or a kill removes only that one. (By whether the file was there when
            // the GET started, a GET with "wx" that lost to another one, EEXIST, removed the file of the other.)
            // With "r+" the file must be there, as in 3.x (ENOENT): it is not created, nor removed.
            let handle: fs.promises.FileHandle | undefined;
            const opened = getFlags.startsWith('r')
              ? fs.promises.open(getTarget, getFlags).then(there => {
                  const output: ReplacedFile = { file: getTarget, inPlace: true };
                  return { output, handle: there };
                })
              : openInPlace(getTarget, getFlags, writeStreamOptions.mode);
            attempt.opening = opened.then(one => {
              handle = one.handle;
              return (attempt.file = one.output);
            });
            try {
              getOutput = await attempt.opening;
            } finally {
              attempt.opening = undefined;
            }
            const written = fs.createWriteStream(getTarget, { ...writeStreamOptions, fd: handle });
            attempt.stream = written;
            // (killed while it was opened: the kill has removed it)
            if (attempt.ended) throw new Error('killed');
            const closed = finished(written);
            closed.catch(() => undefined);
            await sftp.get(options.sourcePath as string, written, options.addtionalOptions);
            await closed;
            // (complete: a kill that comes later does not remove it)
            attempt.file = undefined;
            data = getTarget;
          } else {
            data = await sftp.get(
              options.sourcePath as string,
              options.destinationPath as string,
              options.addtionalOptions
            );
          }
          break;
        case 'mkdir':
          data = await sftp.mkdir(options.destinationPath as string, recursiveOf(options));
          break;
        case 'rmdir':
          data = await sftp.rmdir(options.destinationPath as string, recursiveOf(options));
          break;
        case 'delete':
          data = await sftp.delete(options.destinationPath as string, options.addtionalOptions);
          break;
        case 'rename':
          data = await sftp.rename(options.sourcePath as string, options.destinationPath as string);
          break;
        case 'chmod':
          data = await sftp.chmod(options.destinationPath as string, options.mode as number | string);
          break;
        default:
          // Another method of the client, by its name (exists, stat...), as 3.x called it:
          data = await (sftp as any)[method](
            options.sourcePath,
            options.destinationPath,
            options.useCompression,
            options.encoding,
            options.addtionalOptions
          );
      }

      // (the command worked: an error while closing the connection does not undo it)
      await sftp.end().catch(() => undefined);

      finish({
        end: 'end',
        data_output: data as EndOptions['data_output'],
        extra_output: command === 'list' ? (data as Record<string, any>) : undefined
      });
    } catch (err) {
      try {
        await sftp.end();
      } catch {
        // (the connection may not be open)
      }
      attempt.stream?.destroy();
      attempt.file = undefined;
      // What was written of the local file is not left: its temporary file. (Written in place, only a file that the
      // GET created, unless a retry has started by now: the file is the one that it is writing. A file that was
      // there, a pipe or a device are left, and the error of the GET is the one of the process.)
      if (getOutput) discardFile(getOutput, this.attempt === attempt);
      fail(`Error ftp connection: ${hostKeyRefused || err}`);
    }
  }
}

// Runnerty loads the class that the module exports: module.exports = FTPExecutor.
export = FTPExecutor;
