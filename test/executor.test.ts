import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { isBuiltin } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { utils } from 'ssh2';
import SftpClient = require('ssh2-sftp-client');
import type { ExecutorProcess } from '@runnerty/module-core';
import FTPExecutor = require('../src/index');
import { SftpServer } from './sftp-server';

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'runnerty-ftp-test-'));
const remoteRoot = path.join(work, 'remote');
const localDir = path.join(work, 'local');
const server = new SftpServer(remoteRoot);
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

before(async () => {
  server.password = crypto.randomBytes(12).toString('hex');
  await server.start();
});

after(async () => {
  await server.stop();
  fs.rmSync(work, { recursive: true, force: true });
});

beforeEach(() => {
  for (const dir of [remoteRoot, localDir]) {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
  }
  server.publicKey = undefined;
  server.cutOn = undefined;
  server.stallReads = false;
  server.delayAuth = 0;
});

const config = (): Record<string, unknown> => ({
  id: 'ftp_default',
  type: '@runnerty-executor-ftp',
  host: '127.0.0.1',
  port: server.port,
  username: server.username,
  password: server.password
});

// Drives the executor the way runnerty does: execMain(resolve, reject), and a retry after an error.
function run(
  exec: Record<string, unknown>,
  over: Partial<ExecutorProcess> = {},
  executorConfig: Record<string, unknown> = config()
) {
  const state = { ended: 0, errored: 0, retried: 0 };
  const proc: ExecutorProcess = {
    id: 'P',
    name: 'P',
    uId: 'P_uid',
    exec: { id: 'ftp_default', ...exec },
    values: () => ({}),
    loadExecutorConfig: () => Promise.resolve(executorConfig),
    end: async () => {
      state.ended++;
    },
    error: async () => {
      state.errored++;
    },
    retry: () => {
      state.retried++;
    },
    time_out: () => {},
    ...over
  };
  const executor = new FTPExecutor({
    logger: { log: () => {} },
    checkExecutorParams: () => {},
    runtime: {},
    process: proc
  });
  const settled = new Promise<string>(resolve => {
    executor.execMain(
      () => resolve('resolved'),
      () => resolve('rejected')
    );
  });
  return { executor, process: proc as any, state, settled };
}

const remote = (p: string, content?: string): string => {
  const file = path.join(remoteRoot, p);
  if (content !== undefined) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  return file;
};

const local = (name: string, content?: string | Buffer): string => {
  const file = path.join(localDir, name);
  if (content !== undefined) fs.writeFileSync(file, content);
  return file;
};

describe('commands', () => {
  test('PUT uploads a file', async () => {
    const { settled, state, process } = run({
      command: 'PUT',
      sourcePath: local('sample.txt', 'hello'),
      destinationPath: '/remote_sample.txt'
    });
    assert.equal(await settled, 'resolved', process.err_output);
    assert.deepEqual(state, { ended: 1, errored: 0, retried: 0 });
    assert.equal(fs.readFileSync(remote('remote_sample.txt'), 'utf8'), 'hello');
    assert.match(process.data_output, /remote_sample\.txt/);
  });

  test('a big file goes and comes back whole', async () => {
    const content = crypto.randomBytes(3 * 1024 * 1024 + 7);
    const up = run({ command: 'put', sourcePath: local('big.bin', content), destinationPath: '/big.bin' });
    assert.equal(await up.settled, 'resolved', up.process.err_output);
    const down = run({ command: 'get', sourcePath: '/big.bin', destinationPath: local('big.down.bin') });
    assert.equal(await down.settled, 'resolved', down.process.err_output);
    assert.ok(fs.readFileSync(local('big.down.bin')).equals(content));
  });

  test('GET downloads a file', async () => {
    remote('dir/file.txt', 'remote content');
    const { settled, process } = run({
      command: 'get',
      sourcePath: '/dir/file.txt',
      destinationPath: local('file.txt')
    });
    assert.equal(await settled, 'resolved', process.err_output);
    assert.equal(fs.readFileSync(local('file.txt'), 'utf8'), 'remote content');
  });

  test('LIST gives the files of a folder, also as values', async () => {
    remote('remoteDir/a.txt', 'aaa');
    fs.mkdirSync(remote('remoteDir/sub'));
    const { settled, process } = run({ command: 'LIST', sourcePath: './remoteDir/' });
    assert.equal(await settled, 'resolved', process.err_output);
    const list = JSON.parse(process.data_output);
    const byName = Object.fromEntries(list.map((f: any) => [f.name, f]));
    assert.deepEqual(Object.keys(byName).sort(), ['a.txt', 'sub']);
    assert.equal(byName['a.txt'].type, '-');
    assert.equal(byName['a.txt'].size, 3);
    assert.equal(byName.sub.type, 'd');
    const index = list.findIndex((f: any) => f.name === 'a.txt');
    assert.equal(process.extra_output[`PROCESS_EXEC_${index}_NAME`], 'a.txt');
    assert.equal(process.extra_output[`PROCESS_EXEC_${index}_SIZE`], 3);
  });

  test('MKDIR, recursive by its param or by addtionalOptions', async () => {
    const one = run({ command: 'mkdir', destinationPath: '/a/b/c', recursive: true });
    assert.equal(await one.settled, 'resolved', one.process.err_output);
    assert.ok(fs.statSync(remote('a/b/c')).isDirectory());
    const two = run({ command: 'mkdir', destinationPath: '/x/y', addtionalOptions: true });
    assert.equal(await two.settled, 'resolved', two.process.err_output);
    assert.ok(fs.statSync(remote('x/y')).isDirectory());
    const three = run({ command: 'mkdir', destinationPath: '/p/q', addtionalOptions: { recursive: true } });
    assert.equal(await three.settled, 'resolved', three.process.err_output);
    assert.ok(fs.statSync(remote('p/q')).isDirectory());
    const notRecursive = run({ command: 'mkdir', destinationPath: '/m/n' });
    assert.equal(await notRecursive.settled, 'rejected');
  });

  test('RMDIR, recursive', async () => {
    remote('tree/sub/file.txt', 'x');
    const { settled, process } = run({ command: 'rmdir', destinationPath: '/tree', recursive: true });
    assert.equal(await settled, 'resolved', process.err_output);
    assert.equal(fs.existsSync(remote('tree')), false);
  });

  test('DELETE a file, and one that is not there with notFoundOK', async () => {
    remote('del.txt', 'x');
    const one = run({ command: 'delete', destinationPath: '/del.txt' });
    assert.equal(await one.settled, 'resolved', one.process.err_output);
    assert.equal(fs.existsSync(remote('del.txt')), false);
    const missing = run({ command: 'delete', destinationPath: '/del.txt' });
    assert.equal(await missing.settled, 'rejected');
    const missingOk = run({ command: 'delete', destinationPath: '/del.txt', addtionalOptions: true });
    assert.equal(await missingOk.settled, 'resolved', missingOk.process.err_output);
  });

  test('RENAME', async () => {
    remote('old.txt', 'x');
    const { settled, process } = run({ command: 'rename', sourcePath: '/old.txt', destinationPath: '/new.txt' });
    assert.equal(await settled, 'resolved', process.err_output);
    assert.equal(fs.readFileSync(remote('new.txt'), 'utf8'), 'x');
  });

  test('CHMOD', async () => {
    remote('mode.txt', 'x');
    const { settled, process } = run({ command: 'chmod', destinationPath: '/mode.txt', mode: '600' });
    assert.equal(await settled, 'resolved', process.err_output);
    assert.equal(fs.statSync(remote('mode.txt')).mode & 0o777, 0o600);
  });

  test('another method of the client by its name: EXISTS', async () => {
    remote('here.txt', 'x');
    const here = run({ command: 'EXISTS', sourcePath: '/here.txt' });
    assert.equal(await here.settled, 'resolved', here.process.err_output);
    assert.equal(here.process.data_output, '-');
    const gone = run({ command: 'exists', sourcePath: '/gone.txt' });
    assert.equal(await gone.settled, 'resolved', gone.process.err_output);
    // (what the client answers, false: module-core 4 gives it as it is; it was an empty text)
    assert.equal(gone.process.data_output, false);
  });
});

describe('connection', () => {
  test('`user` is `username`, and the port can be a text', async () => {
    remote('a.txt', 'x');
    const { username, port, ...rest } = config();
    const { settled, process } = run(
      { command: 'exists', sourcePath: '/a.txt' },
      {},
      {
        ...rest,
        user: username,
        port: String(port)
      }
    );
    assert.equal(await settled, 'resolved', process.err_output);
  });

  test('a private key: by privateKeyPath, by the path in privateKey, or the key itself, with its passphrase', async () => {
    // (ssh2 cannot read about one in 400 of the encrypted keys that it makes, "Malformed OpenSSH private key": the
    // test takes one that it can read, so that it does not fail at random)
    let passphrase = '';
    let keys: ReturnType<typeof utils.generateKeyPairSync> | undefined;
    for (let i = 0; i < 10 && !keys; i++) {
      passphrase = crypto.randomBytes(8).toString('hex');
      const pair = utils.generateKeyPairSync('ed25519', { passphrase, cipher: 'aes256-ctr', rounds: 16 });
      if (!(utils.parseKey(pair.private, passphrase) instanceof Error)) keys = pair;
    }
    assert.ok(keys, 'no key that ssh2 can read');
    server.publicKey = keys.public;
    const keyFile = local('id_ed25519', keys.private);
    const withoutPassword = config();
    delete withoutPassword.password;
    for (const keyParams of [
      { privateKeyPath: keyFile, passphrase },
      { privateKey: keyFile, passphrase },
      { privateKey: keys.private, passphrase }
    ]) {
      remote('k.txt', 'x');
      const { settled, process } = run(
        { command: 'exists', sourcePath: '/k.txt' },
        {},
        {
          ...withoutPassword,
          ...keyParams
        }
      );
      assert.equal(await settled, 'resolved', `${Object.keys(keyParams)}: ${process.err_output}`);
      assert.equal(process.data_output, '-');
    }
  });

  test('a privateKeyPath that does not exist fails the process without connecting', async () => {
    const before = server.connections;
    const { settled, process } = run(
      { command: 'list', sourcePath: '/' },
      {},
      {
        ...config(),
        privateKeyPath: local('no_key')
      }
    );
    assert.equal(await settled, 'rejected');
    assert.match(process.err_output, /^Error reading privateKey\/privateKeyPath: ENOENT/);
    assert.equal(server.connections, before);
  });

  test('a wrong password fails the process', async () => {
    const { settled, state, process } = run(
      { command: 'list', sourcePath: '/' },
      {},
      { ...config(), password: 'nope' }
    );
    assert.equal(await settled, 'rejected');
    assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
    assert.match(process.err_output, /^Error ftp connection: .*authentication/i);
  });

  test('a server that is not there fails the process', async () => {
    const closed = net.createServer();
    await new Promise<void>(resolve => closed.listen(0, '127.0.0.1', resolve));
    const port = (closed.address() as net.AddressInfo).port;
    await new Promise(resolve => closed.close(resolve));
    const { settled, process } = run({ command: 'list', sourcePath: '/' }, {}, { ...config(), port });
    assert.equal(await settled, 'rejected');
    assert.match(process.err_output, /^Error ftp connection: .*ECONNREFUSED/);
  });

  test('a command that the client does not have fails the process without connecting', async () => {
    const before = server.connections;
    for (const command of ['copy', 'end', 'connect', undefined]) {
      const { settled, process } = run({ command, sourcePath: '/' });
      assert.equal(await settled, 'rejected');
      assert.equal(process.err_output, `Invalid or missing command: ${command?.toLowerCase()}`);
    }
    assert.equal(server.connections, before);
  });

  test('a file that is not there fails the process, and the connection is closed', async () => {
    const { settled, state, process } = run({ command: 'get', sourcePath: '/nope.txt', destinationPath: local('x') });
    assert.equal(await settled, 'rejected');
    assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
    assert.match(process.err_output, /^Error ftp connection: .*No such file/);
    await sleep(50);
    assert.equal(server.open, 0);
  });

  test('a GET that fails leaves no local file, and does not remove one that was there', async () => {
    // (3.x left an empty local file: the client creates it before the remote file is read)
    const { settled } = run({ command: 'get', sourcePath: '/nope.txt', destinationPath: local('new.txt') });
    assert.equal(await settled, 'rejected');
    assert.equal(fs.existsSync(local('new.txt')), false);
    const existing = local('old.txt', 'kept');
    const second = run({ command: 'get', sourcePath: '/nope.txt', destinationPath: existing });
    assert.equal(await second.settled, 'rejected');
    assert.equal(fs.existsSync(existing), true);
  });

  test('every command closes its connection', async () => {
    remote('a.txt', 'x');
    const { settled } = run({ command: 'list', sourcePath: '/' });
    assert.equal(await settled, 'resolved');
    await sleep(50);
    assert.equal(server.open, 0);
  });

  test('a connection that is cut in the middle of a command fails the process, once', async () => {
    // (3.x also listened to the errors of the connection itself: the same error ended the process twice)
    remote('big.bin', crypto.randomBytes(256 * 1024).toString('hex'));
    server.cutOn = 'READ';
    const { settled, state, process } = run({ command: 'get', sourcePath: '/big.bin', destinationPath: local('b') });
    assert.equal(await settled, 'rejected');
    await sleep(200);
    assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
    assert.match(process.err_output, /^Error ftp/);
  });
});

// A GET is written to a temporary file next to its local file, which takes its place when it is complete.
describe('GET: the local file that was there', () => {
  const lastGood = (name: string): { file: string; dir: string } => {
    const dir = fs.mkdtempSync(path.join(localDir, 'last-good-'));
    const file = path.join(dir, name);
    fs.writeFileSync(file, 'the last good download');
    return { file, dir };
  };

  test('a GET whose connection is cut leaves it as it was, and no temporary file', async () => {
    remote('big.bin', crypto.randomBytes(256 * 1024).toString('hex'));
    server.cutOn = 'READ';
    const { file, dir } = lastGood('b');
    const { settled } = run({ command: 'get', sourcePath: '/big.bin', destinationPath: file });
    assert.equal(await settled, 'rejected');
    await sleep(50);
    assert.equal(fs.readFileSync(file, 'utf8'), 'the last good download');
    assert.deepEqual(fs.readdirSync(dir), ['b']);
  });

  test('a killed GET leaves it as it was until its retry replaces it', async () => {
    const content = crypto.randomBytes(64 * 1024).toString('hex');
    remote('big.bin', content);
    server.stallReads = true;
    const { file, dir } = lastGood('big.bin');
    const { executor, state, settled } = run(
      { command: 'get', sourcePath: '/big.bin', destinationPath: file },
      { retries: 1, retry_delay: '150ms' }
    );
    await sleep(150);
    await executor.killMain('timeout', { end: 'error' });
    await sleep(60);
    assert.equal(fs.readFileSync(file, 'utf8'), 'the last good download');
    assert.deepEqual(fs.readdirSync(dir), ['big.bin']);
    assert.equal(await settled, 'resolved');
    await sleep(200);
    assert.deepEqual(state, { ended: 1, errored: 1, retried: 1 });
    assert.equal(fs.readFileSync(file, 'utf8'), content);
    assert.deepEqual(fs.readdirSync(dir), ['big.bin']);
  });

  test('a new GET replaces it, with its permissions, and the data is the path of the file', async () => {
    remote('new.txt', 'new content');
    const { file, dir } = lastGood('new.txt');
    fs.chmodSync(file, 0o640);
    const { settled, process } = run({ command: 'get', sourcePath: '/new.txt', destinationPath: file });
    assert.equal(await settled, 'resolved', process.err_output);
    assert.equal(fs.readFileSync(file, 'utf8'), 'new content');
    assert.equal(fs.statSync(file).mode & 0o777, 0o640);
    assert.deepEqual(fs.readdirSync(dir), ['new.txt']);
    assert.equal(process.data_output, file);
  });

  test('with writeStreamOptions that append, it is written in place', async () => {
    remote('more.txt', ' and more');
    const { file, dir } = lastGood('more.txt');
    const { settled, process } = run({
      command: 'get',
      sourcePath: '/more.txt',
      destinationPath: file,
      addtionalOptions: { writeStreamOptions: { flags: 'a' } }
    });
    assert.equal(await settled, 'resolved', process.err_output);
    await sleep(50);
    assert.equal(fs.readFileSync(file, 'utf8'), 'the last good download and more');
    assert.deepEqual(fs.readdirSync(dir), ['more.txt']);
  });

  // The temporary file was created with the default permissions, and opened again: `mode` was not given to the
  // new file (a key that only its owner must read was left 0644; 3.x created it 0600).
  test(
    'with writeStreamOptions.mode, a new local file has those permissions; one that is there keeps its own',
    { skip: process.platform === 'win32' },
    async () => {
      remote('secret.key', 'PRIVATE');
      const { file, dir } = lastGood('there.key');
      fs.chmodSync(file, 0o640);
      const cases: [string, Record<string, unknown>, number][] = [
        ['number.key', { mode: 0o600 }, 0o600],
        ['octal.key', { mode: '600' }, 0o600],
        ['flags-w.key', { flags: 'w', mode: 0o600 }, 0o600],
        ['read-only.key', { mode: 0o400 }, 0o400],
        ['there.key', { mode: 0o600 }, 0o640]
      ];
      for (const [name, writeStreamOptions, mode] of cases) {
        const destinationPath = path.join(dir, name);
        const { settled, process } = run({
          command: 'get',
          sourcePath: '/secret.key',
          destinationPath,
          addtionalOptions: { writeStreamOptions }
        });
        assert.equal(await settled, 'resolved', process.err_output);
        assert.equal(fs.statSync(destinationPath).mode & 0o777, mode, name);
        assert.equal(fs.readFileSync(destinationPath, 'utf8'), 'PRIVATE');
      }
      assert.equal(fs.readdirSync(dir).length, cases.length);
    }
  );

  // A download that is resumed writes into the local file that is there, from `start`: it went through an empty
  // temporary file, which took its place with nothing but zeros before `start`.
  test('with writeStreamOptions "r+" and start, the local file is written into: what it had before is kept', async () => {
    remote('big.txt', '0123456789');
    const { file, dir } = lastGood('big.txt');
    fs.writeFileSync(file, '01234');
    const { settled, process } = run({
      command: 'get',
      sourcePath: '/big.txt',
      destinationPath: file,
      addtionalOptions: { readStreamOptions: { start: 5 }, writeStreamOptions: { flags: 'r+', start: 5 } }
    });
    assert.equal(await settled, 'resolved', process.err_output);
    assert.equal(fs.readFileSync(file, 'utf8'), '0123456789');
    assert.deepEqual(fs.readdirSync(dir), ['big.txt']);
  });

  test('with writeStreamOptions "r+", a local file that is not there is not created (ENOENT, as in 3.x)', async () => {
    remote('big.txt', '0123456789');
    const { dir } = lastGood('other.txt');
    const { settled, process } = run({
      command: 'get',
      sourcePath: '/big.txt',
      destinationPath: path.join(dir, 'none.txt'),
      addtionalOptions: { writeStreamOptions: { flags: 'r+' } }
    });
    assert.equal(await settled, 'rejected');
    assert.match(process.err_output, /ENOENT/);
    assert.deepEqual(fs.readdirSync(dir), ['other.txt']);
  });

  // The temporary file was there already: "wx" failed every GET with EEXIST.
  test('with writeStreamOptions "wx", a file that is there is not replaced, and a new one is written', async () => {
    remote('new.txt', 'new');
    const { file, dir } = lastGood('kept.txt');
    const kept = run({
      command: 'get',
      sourcePath: '/new.txt',
      destinationPath: file,
      addtionalOptions: { writeStreamOptions: { flags: 'wx' } }
    });
    assert.equal(await kept.settled, 'rejected');
    assert.match(kept.process.err_output, /EEXIST/);
    assert.equal(fs.readFileSync(file, 'utf8'), 'the last good download');
    const created = path.join(dir, 'created.txt');
    const written = run({
      command: 'get',
      sourcePath: '/new.txt',
      destinationPath: created,
      addtionalOptions: { writeStreamOptions: { flags: 'wx' } }
    });
    assert.equal(await written.settled, 'resolved', written.process.err_output);
    assert.equal(fs.readFileSync(created, 'utf8'), 'new');
    assert.deepEqual(fs.readdirSync(dir).sort(), ['created.txt', 'kept.txt']);
  });

  // Whether the GET created the file was known by its absence when the GET started: a file that another GET (or
  // anything else) created meanwhile, which is what "wx" protects, was removed when this one failed (EEXIST).
  for (const flags of ['wx', 'a']) {
    test(`written in place ("${flags}"), a GET that fails leaves a file that another one created after it started`, async () => {
      remote('new.txt', 'new');
      const dir = fs.mkdtempSync(path.join(localDir, 'race-'));
      const file = path.join(dir, 'new.txt');
      server.delayAuth = 300;
      const failed = run({
        command: 'get',
        // (with "a" the file is appended to: this GET fails because the remote file is not there)
        sourcePath: flags === 'wx' ? '/new.txt' : '/not-there.txt',
        destinationPath: file,
        addtionalOptions: { writeStreamOptions: { flags } }
      });
      // (it is connecting)
      await sleep(100);
      fs.writeFileSync(file, 'theirs');
      assert.equal(await failed.settled, 'rejected');
      assert.equal(fs.readFileSync(file, 'utf8'), 'theirs');
    });
  }
});

describe('retries', () => {
  test('a retry runs the command again, and can end well', async () => {
    remote('late.txt', 'late');
    server.cutOn = 'OPENDIR';
    const { settled, state, process } = run({ command: 'list', sourcePath: '/' }, {
      retries: 2,
      retry_delay: '20ms'
    } as Partial<ExecutorProcess>);
    assert.equal(await settled, 'resolved', process.err_output);
    await sleep(100);
    assert.deepEqual(state, { ended: 1, errored: 1, retried: 1 });
    assert.equal(JSON.parse(process.data_output)[0].name, 'late.txt');
  });

  test('when every attempt fails, the process fails after the last one', async () => {
    const { settled, state, process } = run({ command: 'get', sourcePath: '/nope.txt', destinationPath: local('x') }, {
      retries: 2,
      retry_delay: '20ms'
    } as Partial<ExecutorProcess>);
    assert.equal(await settled, 'rejected');
    await sleep(100);
    assert.deepEqual(state, { ended: 0, errored: 3, retried: 2 });
    assert.match(process.err_output, /No such file/);
  });
});

// An isolated executor (Runnerty's executorIsolation) is in a process that exits as soon as the engine has its
// result: the temporary file was removed after the kill had ended the process, and it was left next to the file.
describe('kill of an executor whose process exits when it ends (isolated)', () => {
  const until = async (done: () => boolean): Promise<void> => {
    for (let i = 0; i < 300 && !done(); i++) await sleep(10);
    assert.ok(done(), 'it did not happen in 3 s');
  };

  test('a killed GET leaves the local file as it was, and no temporary file', async () => {
    remote('big.bin', crypto.randomBytes(64 * 1024).toString('hex'));
    for (let round = 0; round < 3; round++) {
      server.stallReads = true;
      const dir = fs.mkdtempSync(path.join(localDir, 'isolated-'));
      const file = path.join(dir, 'big.bin');
      fs.writeFileSync(file, 'the last good download');
      const exec = { id: 'ftp_default', command: 'get', sourcePath: '/big.bin', destinationPath: file };
      const child = fork(path.join(__dirname, 'exit-on-end.js'), [JSON.stringify({ exec, config: config() })], {
        stdio: ['ignore', 'ignore', 'inherit', 'ipc']
      });
      const exited = once(child, 'exit');
      // (it has its temporary file, and the server does not answer its reads)
      await until(() => fs.readdirSync(dir).some(name => name.endsWith('.tmp')));
      await sleep(100);
      child.send('kill');
      assert.deepEqual(await exited, [0, null]);
      assert.deepEqual(fs.readdirSync(dir), ['big.bin']);
      assert.equal(fs.readFileSync(file, 'utf8'), 'the last good download');
    }
  });

  // Written in place (flags with "a" or "x"), nothing was removed: the kill did not know the file, and the error
  // that removes it is not reached once the process has exited. With "wx", every next GET failed with EEXIST.
  for (const flags of ['wx', 'a']) {
    test(`a killed GET written in place ("${flags}") removes the file that it created, and the next one works`, async () => {
      const content = crypto.randomBytes(64 * 1024).toString('hex');
      remote('big.bin', content);
      server.stallReads = true;
      const dir = fs.mkdtempSync(path.join(localDir, 'isolated-'));
      const file = path.join(dir, 'new.bin');
      const exec = {
        id: 'ftp_default',
        command: 'get',
        sourcePath: '/big.bin',
        destinationPath: file,
        addtionalOptions: { writeStreamOptions: { flags } }
      };
      const child = fork(path.join(__dirname, 'exit-on-end.js'), [JSON.stringify({ exec, config: config() })], {
        stdio: ['ignore', 'ignore', 'inherit', 'ipc']
      });
      const exited = once(child, 'exit');
      // (the GET has created it, and the server does not answer its reads)
      await until(() => fs.existsSync(file));
      await sleep(100);
      child.send('kill');
      assert.deepEqual(await exited, [0, null]);
      assert.deepEqual(fs.readdirSync(dir), []);
      server.stallReads = false;
      const next = run(exec);
      assert.equal(await next.settled, 'resolved', next.process.err_output);
      await sleep(50);
      assert.equal(fs.readFileSync(file, 'utf8'), content);
    });
  }

  test('a killed GET that appends to a file that was there leaves it', async () => {
    remote('big.bin', crypto.randomBytes(64 * 1024).toString('hex'));
    server.stallReads = true;
    const dir = fs.mkdtempSync(path.join(localDir, 'isolated-'));
    const file = path.join(dir, 'log.bin');
    fs.writeFileSync(file, 'what was there');
    const exec = {
      id: 'ftp_default',
      command: 'get',
      sourcePath: '/big.bin',
      destinationPath: file,
      addtionalOptions: { writeStreamOptions: { flags: 'a' } }
    };
    const child = fork(path.join(__dirname, 'exit-on-end.js'), [JSON.stringify({ exec, config: config() })], {
      stdio: ['ignore', 'ignore', 'inherit', 'ipc']
    });
    const exited = once(child, 'exit');
    await until(() => server.open > 0);
    await sleep(200);
    child.send('kill');
    assert.deepEqual(await exited, [0, null]);
    assert.deepEqual(fs.readdirSync(dir), ['log.bin']);
    assert.ok(fs.readFileSync(file, 'utf8').startsWith('what was there'));
  });

  // The temporary file could not take the place of the local file (another file system, a file mounted alone in a
  // container, a file of another user): it is copied over it. A kill in the middle of that copy ended the process
  // at once: the file was left cut, and the temporary file, with the complete one, with nothing naming it.
  test('a kill while the local file is written over waits for the copy: it is complete, and no temporary file', async () => {
    const content = 'n'.repeat(2 * 1024 * 1024);
    remote('copied.bin', content);
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(localDir, 'isolated-')));
    const file = path.join(dir, 'copied.bin');
    fs.writeFileSync(file, 'the last good download');
    const exec = { id: 'ftp_default', command: 'get', sourcePath: '/copied.bin', destinationPath: file };
    const child = fork(path.join(__dirname, 'exit-on-end.js'), [JSON.stringify({ exec, config: config() })], {
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      execArgv: ['--require', path.join(__dirname, 'copy-slowly.js')],
      env: { ...process.env, COPY_SLOWLY: file }
    });
    const exited = once(child, 'exit');
    // (the copy has started)
    let killed = false;
    child.once('message', () => {
      killed = true;
      child.send('kill');
    });
    assert.deepEqual(await exited, [0, null]);
    assert.ok(killed, 'the kill came while the file was written over');
    assert.deepEqual(fs.readdirSync(dir), ['copied.bin']);
    assert.equal(fs.readFileSync(file, 'utf8'), content);
  });
});

describe('kill', () => {
  // A timeout with action "error" and a retry: the killed download must be stopped, and when its connection
  // closes it must neither fail the process, which the retry ended well, nor remove the file that the retry wrote.
  test('a killed GET closes its connection, and does not undo the retry', async () => {
    const content = crypto.randomBytes(64 * 1024).toString('hex');
    remote('big.bin', content);
    server.stallReads = true;
    const target = local('big.bin');
    const { executor, state, settled } = run(
      { command: 'get', sourcePath: '/big.bin', destinationPath: target },
      { retries: 1, retry_delay: '150ms' }
    );
    await sleep(150);
    await executor.killMain('timeout', { end: 'error' });
    await sleep(60);
    // (the connection of the killed attempt is closed, and what it had created is removed)
    assert.equal(server.open, 0);
    assert.equal(fs.existsSync(target), false);
    assert.equal(await settled, 'resolved');
    await sleep(200);
    assert.deepEqual(state, { ended: 1, errored: 1, retried: 1 });
    assert.equal(fs.readFileSync(target, 'utf8'), content);
  });

  // The connection takes a while (a slow network) and the process is killed meanwhile: the client only closes a
  // connection that is made, so the handshake went on and the command ran after the kill.
  test('a process killed while it connects stops connecting, and its command is not run', async () => {
    remote('important.txt', 'data');
    server.delayAuth = 300;
    const { executor, state, settled } = run({ command: 'delete', destinationPath: '/important.txt' });
    await sleep(100);
    assert.equal(server.open, 1);
    await executor.killMain('Process P stopped');
    assert.equal(await settled, 'resolved');
    await sleep(60);
    assert.equal(server.open, 0);
    // (long after the server has answered the login)
    await sleep(500);
    assert.equal(fs.existsSync(remote('important.txt')), true);
    assert.deepEqual(state, { ended: 1, errored: 0, retried: 0 });
  });

  test('killed by its timeout while it connects, only the retry runs the command', async () => {
    remote('important.txt', 'data');
    server.delayAuth = 300;
    const { executor, state, settled, process } = run(
      { command: 'delete', destinationPath: '/important.txt' },
      { retries: 1, retry_delay: '20ms' }
    );
    await sleep(100);
    await executor.killMain('timeout', { end: 'error' });
    assert.equal(await settled, 'resolved', process.err_output);
    assert.equal(fs.existsSync(remote('important.txt')), false);
    // A file with that name that comes later is not of this process: the killed attempt must not delete it.
    remote('important.txt', 'another one');
    await sleep(500);
    assert.equal(fs.existsSync(remote('important.txt')), true);
    assert.deepEqual(state, { ended: 1, errored: 1, retried: 1 });
  });
});

describe('the key of the server', () => {
  test('with hostFingerprint, the server must have that key', async () => {
    remote('a.txt', 'x');
    const right = run({ command: 'list', sourcePath: '/' }, {}, { ...config(), hostFingerprint: server.fingerprint });
    assert.equal(await right.settled, 'resolved');

    const other = 'SHA256:' + crypto.createHash('sha256').update('another key').digest('base64').replace(/=+$/, '');
    const wrong = run({ command: 'list', sourcePath: '/' }, {}, { ...config(), hostFingerprint: other });
    assert.equal(await wrong.settled, 'rejected');
    assert.match(wrong.process.err_output, /host key|fingerprint/i);
    assert.deepEqual(wrong.state, { ended: 0, errored: 1, retried: 0 });
  });

  test('the fingerprint is taken with or without `SHA256:`, with its padding and with spaces around', async () => {
    const base64 = server.fingerprint.replace('SHA256:', '');
    for (const hostFingerprint of [base64, `${base64}=`, `SHA256:${base64}=`, ` ${server.fingerprint}\n`]) {
      const { settled, process } = run({ command: 'list', sourcePath: '/' }, {}, { ...config(), hostFingerprint });
      assert.equal(await settled, 'resolved', `${JSON.stringify(hostFingerprint)}: ${process.err_output}`);
    }
  });

  // An empty hostFingerprint (an expression whose value is missing) turned the check off without a word: the
  // connection was made to any key, and the password sent.
  test('a hostFingerprint that is not a SHA256 fingerprint fails the process without connecting', async () => {
    const before = server.connections;
    const md5 = 'MD5:' + (crypto.createHash('md5').update('a key').digest('hex').match(/../g) as string[]).join(':');
    for (const hostFingerprint of ['', ' ', 'SHA256:', md5, server.fingerprint.slice(0, -1), false, 0]) {
      const { settled, state, process } = run(
        { command: 'list', sourcePath: '/' },
        {},
        { ...config(), hostFingerprint }
      );
      assert.equal(await settled, 'rejected', JSON.stringify(hostFingerprint));
      assert.match(process.err_output, /^hostFingerprint: it must be the SHA256 fingerprint/);
      assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
    }
    assert.equal(server.connections, before);
  });

  test('without hostFingerprint (or null), the key of the server is not checked', async () => {
    for (const hostFingerprint of [undefined, null]) {
      const { settled } = run({ command: 'list', sourcePath: '/' }, {}, { ...config(), hostFingerprint });
      assert.equal(await settled, 'resolved');
    }
  });
});

describe('other methods of the client', () => {
  // A stream that the client gives is read by nobody: its error was an error of nobody, which stops Runnerty.
  test('a method that gives a stream, or an internal one of the client, is not a command', async () => {
    remote('f.txt', 'kept');
    const before = server.connections;
    for (const command of ['createReadStream', 'CREATEWRITESTREAM', '_put', 'fmtError', 'debugMsg']) {
      const { settled, process } = run({ command, sourcePath: '/f.txt' });
      assert.equal(await settled, 'rejected', command);
      assert.equal(process.err_output, `Invalid or missing command: ${command.toLowerCase()}`);
    }
    await sleep(100);
    assert.equal(server.connections, before);
    assert.equal(fs.readFileSync(remote('f.txt'), 'utf8'), 'kept');
  });

  test('the options of another method are its third argument: `useCompression`', async t => {
    remote('f.txt', 'fast');
    const target = local('f.txt');
    const fastGet = t.mock.method(SftpClient.prototype, 'fastGet');
    const options = { concurrency: 1, chunkSize: 16384 };
    const { settled, process } = run({
      command: 'FASTGET',
      sourcePath: '/f.txt',
      destinationPath: target,
      useCompression: options,
      addtionalOptions: { concurrency: 8 }
    });
    assert.equal(await settled, 'resolved', process.err_output);
    assert.deepEqual(fastGet.mock.calls[0].arguments.slice(0, 3), ['/f.txt', target, options]);
    assert.equal(fs.readFileSync(target, 'utf8'), 'fast');
  });

  test('a method with capitals in its name is found: fastGet', async () => {
    remote('f.txt', 'fast');
    const target = local('f.txt');
    const { settled } = run({ command: 'fastGet', sourcePath: '/f.txt', destinationPath: target });
    assert.equal(await settled, 'resolved');
    assert.equal(fs.readFileSync(target, 'utf8'), 'fast');
  });
});

describe('published types', () => {
  // The declarations imported ssh2-sftp-client with `import = require`, for the type of the connection that a kill
  // closes: a package that is only an ES module, which a strict project in TypeScript's `node16` mode cannot import
  // so (TS1471, and TS2709 where it was used as a type).
  test('the declarations name no package but module-core', () => {
    const root = path.join(__dirname, '..', '..');
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'executor-ftp-dts-'));
    try {
      execFileSync(
        process.execPath,
        [require.resolve('typescript/bin/tsc'), '-p', path.join(root, 'tsconfig.build.json'), '--outDir', out],
        { cwd: root, stdio: 'pipe' }
      );
      const named = fs
        .readdirSync(out)
        .filter(name => name.endsWith('.d.ts'))
        .flatMap(name => {
          const declarations = fs.readFileSync(path.join(out, name), 'utf8');
          return [...declarations.matchAll(/(?:require\(|from |import\()'([^']+)'/g)].map(match => match[1]);
        });
      assert.ok(named.includes('@runnerty/module-core'), named.join(', '));
      // (its own files and the modules of Node are not packages)
      assert.deepEqual(
        named.filter(name => name !== '@runnerty/module-core' && !name.startsWith('./') && !isBuiltin(name)),
        []
      );
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
    }
  });
});
