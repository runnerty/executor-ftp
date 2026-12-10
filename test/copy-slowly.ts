// Loaded with --require in the process of exit-on-end (an isolated executor): the temporary file cannot take the
// place of the file COPY_SLOWLY (its rename fails with EXDEV, as across file systems), so it is copied over it, and
// each write of that copy writes 64 KB at most and waits 20 ms. The first write tells the parent, "copying": a kill
// then comes in the middle of the copy. (The same file is in executor-http, executor-s3, executor-ftp and
// executor-json2csv.)
import fs from 'node:fs';

const file = process.env.COPY_SLOWLY;
const rename = fs.promises.rename;
const open = fs.promises.open;

fs.promises.rename = (async (from: fs.PathLike, to: fs.PathLike) => {
  if (String(to) === file) throw Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' });
  return rename(from, to);
}) as typeof fs.promises.rename;

type Write = (buffer: Buffer, offset: number, length: number, position: number) => Promise<{ bytesWritten: number }>;
fs.promises.open = (async (target: fs.PathLike, flags?: string | number, mode?: fs.Mode) => {
  const handle = await open(target, flags, mode);
  // (the file is opened to be written by that copy only: the temporary file is the one opened to be read)
  if (String(target) === file && flags !== 'r') {
    const write = handle.write.bind(handle) as unknown as Write;
    let first = true;
    (handle as unknown as { write: Write }).write = async (buffer, offset, length, position) => {
      if (first) {
        first = false;
        process.send?.('copying');
      }
      await new Promise(resolve => setTimeout(resolve, 20));
      return write(buffer, offset, Math.min(length, 64 * 1024), position);
    };
  }
  return handle;
}) as typeof fs.promises.open;
