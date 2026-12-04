/* eslint-disable @typescript-eslint/no-explicit-any --
   `addtionalOptions` are the options of ssh2-sftp-client for each command, as the plan gives them, and the
   other commands of the client are called by their name. */
import fs = require('fs');
import SftpClient = require('ssh2-sftp-client');
import { Executor } from '@runnerty/module-core';
import type { EndOptions } from '@runnerty/module-core';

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

  /** get, put, list, mkdir, rmdir, delete, rename, chmod (in any case), or another method of the client. */
  command?: string;
  sourcePath?: string;
  destinationPath?: string;
  recursive?: boolean;
  mode?: number | string;
  /** (sic: the name of 3.x) The options of ssh2-sftp-client for the command. */
  addtionalOptions?: any;
  useCompression?: unknown;
  encoding?: unknown;
}

/** Methods of the client that are not commands: they open and close the connection. */
const NOT_COMMANDS = new Set(['connect', 'end', 'on', 'removelistener', 'constructor']);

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
  override async exec(params: FtpParams): Promise<void> {
    // The process ends once per execution: a retry is another execution, with its own state.
    let ended = false;
    const finish = (options: EndOptions): void => {
      if (ended) return;
      ended = true;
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
    if (!command || NOT_COMMANDS.has(command) || typeof (SftpClient.prototype as any)[command] !== 'function') {
      fail(`Invalid or missing command: ${command}`);
      return;
    }

    // A local file that a failed GET creates is removed (one that was there before is left).
    const getTarget = command === 'get' && typeof options.destinationPath === 'string' ? options.destinationPath : '';
    const getCreates = !!getTarget && !fs.existsSync(getTarget);

    // An error of the connection while no command is waiting for it (one that is waiting gets it as its error).
    const sftp = new SftpClient('runnerty', { error: err => fail(`Error ftp: ${err}`) });

    try {
      await sftp.connect({
        host: options.host,
        port: options.port as number | undefined,
        username: options.username,
        password: options.password,
        privateKey: options.privateKey,
        passphrase: options.passphrase,
        readyTimeout: options.readyTimeout
      });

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
          data = await sftp.get(
            options.sourcePath as string,
            options.destinationPath as string,
            options.addtionalOptions
          );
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
          data = await (sftp as any)[command](
            options.sourcePath,
            options.destinationPath,
            options.useCompression,
            options.encoding,
            options.addtionalOptions
          );
      }

      await sftp.end();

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
      if (getCreates) fs.rmSync(getTarget, { force: true });
      fail(`Error ftp connection: ${err}`);
    }
  }
}

// Runnerty loads the class that the module exports: module.exports = FTPExecutor.
export = FTPExecutor;
