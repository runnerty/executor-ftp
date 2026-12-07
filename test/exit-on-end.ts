// A process with one executor, that exits as soon as the executor has ended, as an isolated executor does (the
// child of the isolation of Runnerty exits when the engine has its result): what the executor does after it has
// ended is not done. Its argument is the JSON of { exec, config }; the message "kill" kills the executor, as a
// timeout. (The same file is in executor-http, executor-s3, executor-ftp and executor-json2csv.)
import type { ExecutorProcess } from '@runnerty/module-core';
import ExecutorOfModule = require('../src/index');

const { exec, config } = JSON.parse(process.argv[2]);
const exit = async (): Promise<void> => process.exit(0);
const proc = {
  id: 'P',
  name: 'P',
  uId: 'P_uid',
  exec,
  values: () => ({}),
  loadExecutorConfig: () => Promise.resolve(config),
  end: exit,
  error: exit,
  retry: () => {},
  time_out: () => {}
} as unknown as ExecutorProcess;
const executor = new ExecutorOfModule({
  logger: { log: () => {} },
  checkExecutorParams: () => {},
  runtime: {},
  process: proc
});
executor.execMain(
  () => {},
  () => {}
);
process.on('message', message => {
  if (message === 'kill') void executor.killMain('timeout', { end: 'error' });
});
