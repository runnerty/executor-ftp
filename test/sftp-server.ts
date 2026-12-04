import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { Server, utils } from 'ssh2';
import type { Attributes, AuthContext, Connection, SFTPWrapper } from 'ssh2';

const { OPEN_MODE, STATUS_CODE } = utils.sftp;

/** The SFTP request after which the server cuts the connection, as a network that fails. */
export type CutOn = 'READ' | 'WRITE' | 'OPENDIR' | undefined;

/**
 * An SFTP server (ssh2's Server) that serves a local folder: `/` is `root`. It takes a user with a password or
 * with a public key, as an SSH server does.
 */
export class SftpServer {
  readonly hostKey = utils.generateKeyPairSync('ed25519').private;
  username = 'runnerty';
  password = '';
  /** The public key (OpenSSH format) that may log in, besides the password. */
  publicKey: string | undefined;
  /** The request on which the server resets the connection (once). */
  cutOn: CutOn;
  /** The next connection that reads a file gets no answer to its reads, as a server that hangs (once). */
  stallReads = false;
  /** The next connection gets the answer to its login this many milliseconds later, as a slow network (once). */
  delayAuth = 0;
  /** The sha256 fingerprint of the key of the server, as OpenSSH shows it. */
  get fingerprint(): string {
    const key = utils.parseKey(this.hostKey);
    if (key instanceof Error || Array.isArray(key)) throw new Error('host key');
    return 'SHA256:' + crypto.createHash('sha256').update(key.getPublicSSH()).digest('base64').replace(/=+$/, '');
  }
  /** How many connections were opened, and how many are open. */
  connections = 0;
  open = 0;
  port = 0;
  private server: Server;

  constructor(readonly root: string) {
    this.server = new Server({ hostKeys: [this.hostKey] }, client => this.onClient(client));
  }

  async start(): Promise<this> {
    await new Promise<void>(resolve => this.server.listen(0, '127.0.0.1', resolve));
    this.port = (this.server.address() as AddressInfo).port;
    return this;
  }

  async stop(): Promise<void> {
    await new Promise(resolve => this.server.close(resolve));
  }

  private local(remotePath: string): string {
    return path.join(this.root, path.posix.normalize('/' + remotePath));
  }

  private onClient(client: Connection): void {
    this.connections++;
    this.open++;
    client.on('close', () => this.open--);
    client.on('error', () => {});
    const delay = this.delayAuth;
    this.delayAuth = 0;
    let delayed = false;
    const authenticate = (ctx: AuthContext): void => {
      if (ctx.username !== this.username) return ctx.reject();
      if (ctx.method === 'password' && this.password && ctx.password === this.password) return ctx.accept();
      if (ctx.method === 'publickey' && this.publicKey) {
        const allowed = utils.parseKey(this.publicKey);
        if (allowed instanceof Error || Array.isArray(allowed)) return ctx.reject();
        if (ctx.key.algo !== allowed.type || !ctx.key.data.equals(allowed.getPublicSSH())) return ctx.reject();
        if (!ctx.signature) return ctx.accept(); // (the client asks whether the key would do)
        if (allowed.verify(ctx.blob as Buffer, ctx.signature, ctx.hashAlgo) === true) return ctx.accept();
      }
      ctx.reject(['password', 'publickey']);
    };
    client.on('authentication', ctx => {
      if (!delay || delayed) return authenticate(ctx);
      delayed = true;
      setTimeout(() => authenticate(ctx), delay);
    });
    client.on('ready', () => {
      client.on('session', accept => {
        accept().on('sftp', acceptSftp => this.serve(acceptSftp(), client));
      });
    });
  }

  private serve(sftp: SFTPWrapper, client: Connection): void {
    const handles = new Map<number, { fd?: number; dir?: string; listed?: boolean }>();
    let next = 0;
    const newHandle = (value: { fd?: number; dir?: string }): Buffer => {
      const handle = Buffer.alloc(4);
      handle.writeUInt32BE(++next);
      handles.set(next, value);
      return handle;
    };
    const handleOf = (handle: Buffer) => handles.get(handle.readUInt32BE(0));
    const fail = (reqId: number, err: unknown): void => {
      // As OpenSSH answers:
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') sftp.status(reqId, STATUS_CODE.NO_SUCH_FILE, 'No such file');
      else if (code === 'EACCES') sftp.status(reqId, STATUS_CODE.PERMISSION_DENIED, 'Permission denied');
      else sftp.status(reqId, STATUS_CODE.FAILURE, 'Failure');
    };
    const attrsOf = (stats: fs.Stats): Attributes => ({
      mode: stats.mode,
      uid: stats.uid,
      gid: stats.gid,
      size: stats.size,
      atime: Math.floor(stats.atimeMs / 1000),
      mtime: Math.floor(stats.mtimeMs / 1000)
    });
    // Runs a request on the folder; an error of the file system is its status.
    const run = (reqId: number, action: () => void): void => {
      try {
        action();
      } catch (err) {
        fail(reqId, err);
      }
    };
    const cut = (request: CutOn): boolean => {
      if (this.cutOn !== request) return false;
      this.cutOn = undefined;
      // As a network that fails in the middle of a command: the connection is reset.
      (client as unknown as { _sock: { resetAndDestroy(): void } })._sock.resetAndDestroy();
      return true;
    };

    sftp.on('OPEN', (reqId, filename, flags) =>
      run(reqId, () => {
        let mode = 'r';
        if (flags & OPEN_MODE.WRITE) {
          mode = flags & OPEN_MODE.APPEND ? 'a' : flags & OPEN_MODE.TRUNC || flags & OPEN_MODE.CREAT ? 'w' : 'r+';
        }
        sftp.handle(reqId, newHandle({ fd: fs.openSync(this.local(filename), mode) }));
      })
    );
    let stalled = false;
    sftp.on('READ', (reqId, handle, offset, length) => {
      if (cut('READ')) return;
      if (this.stallReads) {
        this.stallReads = false;
        stalled = true;
      }
      if (stalled) return;
      run(reqId, () => {
        const buffer = Buffer.alloc(length);
        const read = fs.readSync(handleOf(handle)?.fd as number, buffer, 0, length, offset);
        if (read === 0) sftp.status(reqId, STATUS_CODE.EOF);
        else sftp.data(reqId, buffer.subarray(0, read));
      });
    });
    sftp.on('WRITE', (reqId, handle, offset, data) => {
      if (cut('WRITE')) return;
      run(reqId, () => {
        fs.writeSync(handleOf(handle)?.fd as number, data, 0, data.length, offset);
        sftp.status(reqId, STATUS_CODE.OK);
      });
    });
    sftp.on('FSTAT', (reqId, handle) =>
      run(reqId, () => sftp.attrs(reqId, attrsOf(fs.fstatSync(handleOf(handle)?.fd as number))))
    );
    sftp.on('FSETSTAT', (reqId, handle, attrs) =>
      run(reqId, () => {
        if (attrs.mode !== undefined) fs.fchmodSync(handleOf(handle)?.fd as number, attrs.mode);
        sftp.status(reqId, STATUS_CODE.OK);
      })
    );
    sftp.on('CLOSE', (reqId, handle) =>
      run(reqId, () => {
        const value = handleOf(handle);
        if (value?.fd !== undefined) fs.closeSync(value.fd);
        handles.delete(handle.readUInt32BE(0));
        sftp.status(reqId, STATUS_CODE.OK);
      })
    );
    sftp.on('OPENDIR', (reqId, dirPath) => {
      if (cut('OPENDIR')) return;
      run(reqId, () => {
        if (!fs.statSync(this.local(dirPath)).isDirectory()) throw Object.assign(new Error('Not a directory'), {});
        sftp.handle(reqId, newHandle({ dir: this.local(dirPath) }));
      });
    });
    sftp.on('READDIR', (reqId, handle) =>
      run(reqId, () => {
        const value = handleOf(handle);
        if (!value?.dir || value.listed) return sftp.status(reqId, STATUS_CODE.EOF);
        value.listed = true;
        const names = fs.readdirSync(value.dir).map(name => {
          const stats = fs.lstatSync(path.join(value.dir as string, name));
          const type = stats.isDirectory() ? 'd' : '-';
          return {
            filename: name,
            longname: `${type}rw-r--r-- 1 u g ${stats.size} Jan 1 00:00 ${name}`,
            attrs: attrsOf(stats)
          };
        });
        sftp.name(reqId, names);
      })
    );
    sftp.on('STAT', (reqId, p) => run(reqId, () => sftp.attrs(reqId, attrsOf(fs.statSync(this.local(p))))));
    sftp.on('LSTAT', (reqId, p) => run(reqId, () => sftp.attrs(reqId, attrsOf(fs.lstatSync(this.local(p))))));
    sftp.on('SETSTAT', (reqId, p, attrs) =>
      run(reqId, () => {
        if (attrs.mode !== undefined) fs.chmodSync(this.local(p), attrs.mode);
        sftp.status(reqId, STATUS_CODE.OK);
      })
    );
    sftp.on('REMOVE', (reqId, p) =>
      run(reqId, () => {
        fs.unlinkSync(this.local(p));
        sftp.status(reqId, STATUS_CODE.OK);
      })
    );
    sftp.on('RMDIR', (reqId, p) =>
      run(reqId, () => {
        fs.rmdirSync(this.local(p));
        sftp.status(reqId, STATUS_CODE.OK);
      })
    );
    sftp.on('MKDIR', (reqId, p) =>
      run(reqId, () => {
        fs.mkdirSync(this.local(p));
        sftp.status(reqId, STATUS_CODE.OK);
      })
    );
    sftp.on('RENAME', (reqId, from, to) =>
      run(reqId, () => {
        if (fs.existsSync(this.local(to))) throw new Error('File exists');
        fs.renameSync(this.local(from), this.local(to));
        sftp.status(reqId, STATUS_CODE.OK);
      })
    );
    sftp.on('REALPATH', (reqId, p) =>
      run(reqId, () => {
        const normalized = path.posix.normalize('/' + p);
        sftp.name(reqId, [{ filename: normalized, longname: normalized, attrs: {} as Attributes }]);
      })
    );
  }
}
