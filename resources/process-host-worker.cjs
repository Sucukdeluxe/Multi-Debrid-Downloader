const { parentPort } = require('node:worker_threads');
const childProcess = require('node:child_process');
const stream = require('node:stream');

const DEFAULT_PIPE_HIGH_WATER_MARK = 1024 * 1024;
const MIN_PIPE_HIGH_WATER_MARK = 64 * 1024;
const MAX_PIPE_HIGH_WATER_MARK = 4 * 1024 * 1024;
const DEFAULT_CORK_BATCH_BYTES = 512 * 1024;

if (typeof stream.setDefaultHighWaterMark === 'function') {
  stream.setDefaultHighWaterMark(false, DEFAULT_PIPE_HIGH_WATER_MARK);
}

const children = new Map();
const post = message => parentPort.postMessage(message);
const serialize = error => ({ message: String(error && error.message || error), code: error && error.code, errno: error && error.errno, syscall: error && error.syscall, path: error && error.path, killed: error && error.killed, signal: error && error.signal });

function normalizeHighWaterMark(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return DEFAULT_PIPE_HIGH_WATER_MARK;
  return Math.max(MIN_PIPE_HIGH_WATER_MARK, Math.min(MAX_PIPE_HIGH_WATER_MARK, Math.floor(numeric)));
}

function spawn({ id, command, args, options, rawStdout = false }) {
  let child;
  try {
    child = childProcess.spawn(command, args, options);
  } catch (error) {
    post({ type: 'error', id, error: serialize(error) });
    post({ type: 'close', id, code: null, signal: null });
    return;
  }
  children.set(id, child);
  if (child.pid) post({ type: 'pid', id, pid: child.pid });
  child.once('spawn', () => post({ type: 'spawn', id, pid: child.pid }));
  if (!rawStdout) child.stdout?.on('data', chunk => post({ type: 'stdout', id, data: String(chunk) }));
  child.stderr?.on('data', chunk => post({ type: 'stderr', id, data: String(chunk) }));
  child.stdin?.on('error', () => {});
  child.on('error', error => post({ type: 'error', id, error: serialize(error) }));
  child.on('close', (code, signal) => {
    children.delete(id);
    post({ type: 'close', id, code, signal });
  });
}

function pipeline({ id, sourceId, targetId, source, target, headBytes, tailBytes, stopSourceWithTarget, highWaterMark }) {
  const hwm = normalizeHighWaterMark(highWaterMark);
  const previousHwm = typeof stream.getDefaultHighWaterMark === 'function' ? stream.getDefaultHighWaterMark(false) : DEFAULT_PIPE_HIGH_WATER_MARK;
  if (typeof stream.setDefaultHighWaterMark === 'function' && hwm !== previousHwm) {
    stream.setDefaultHighWaterMark(false, hwm);
  }
  try {
    spawn({ id: sourceId, command: source.command, args: source.args, options: { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }, rawStdout: true });
    spawn({ id: targetId, command: target.command, args: target.args, options: { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] } });
  } finally {
    if (typeof stream.setDefaultHighWaterMark === 'function' && hwm !== previousHwm) {
      stream.setDefaultHighWaterMark(false, previousHwm);
    }
  }
  const producer = children.get(sourceId);
  const consumer = children.get(targetId);
  const batchBytes = Math.max(MIN_PIPE_HIGH_WATER_MARK, Math.min(DEFAULT_CORK_BATCH_BYTES, Math.floor(hwm / 2)));
  const head = [];
  const tail = [];
  let headSize = 0;
  let tailSize = 0;
  let bytes = 0;
  let delivered = 0;
  let accepting = Boolean(consumer?.stdin);
  let reported = false;
  let corked = false;
  let corkedBytes = 0;
  let flushHandle = null;

  const flushCork = () => {
    if (flushHandle !== null) {
      clearImmediate(flushHandle);
      flushHandle = null;
    }
    if (!corked) return;
    corked = false;
    corkedBytes = 0;
    try {
      if (consumer?.stdin && !consumer.stdin.destroyed) {
        consumer.stdin.uncork();
      }
    } catch {}
  };

  const report = () => {
    if (reported) return;
    reported = true;
    const joinedTail = Buffer.concat(tail);
    post({ type: 'pipeline', id, bytes, delivered, head: new Uint8Array(Buffer.concat(head)), tail: new Uint8Array(joinedTail.subarray(Math.max(0, joinedTail.length - tailBytes))) });
  };
  if (!producer?.stdout) {
    consumer?.stdin?.end();
    report();
    return;
  }
  const stopDelivery = () => {
    if (!accepting) return;
    accepting = false;
    flushCork();
    if (stopSourceWithTarget) producer.kill();
    producer.stdout.resume();
  };
  producer.stdout.on('data', chunk => {
    bytes += chunk.length;
    if (headSize < headBytes) {
      const part = Buffer.from(chunk.subarray(0, headBytes - headSize));
      head.push(part);
      headSize += part.length;
    }
    if (tailBytes > 0) {
      tail.push(chunk);
      tailSize += chunk.length;
      while (tailSize - tail[0].length >= tailBytes) tailSize -= tail.shift().length;
    }
    if (!accepting) return;
    delivered += chunk.length;
    if (!corked) {
      corked = true;
      consumer.stdin.cork();
    }
    const ok = consumer.stdin.write(chunk);
    corkedBytes += chunk.length;
    if (!ok) {
      producer.stdout.pause();
      flushCork();
    } else if (corkedBytes >= batchBytes) {
      flushCork();
    } else if (flushHandle === null) {
      flushHandle = setImmediate(flushCork);
    }
  });
  producer.stdout.on('end', () => {
    flushCork();
    if (accepting) consumer.stdin.end();
  });
  producer.stdout.on('error', () => {
    flushCork();
  });
  producer.on('close', report);
  if (!consumer?.stdin) {
    producer.kill();
    return;
  }
  consumer.stdin.on('drain', () => {
    if (accepting) producer.stdout.resume();
  });
  consumer.stdin.on('error', stopDelivery);
  consumer.on('error', stopDelivery);
  consumer.on('exit', stopDelivery);
}

function execFile({ id, file, args, options }) {
  try {
    const child = childProcess.execFile(file, args, options, (error, stdout, stderr) => {
      children.delete(id);
      post({ type: 'exec', id, error: error ? serialize(error) : null, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
    if (child && child.pid) {
      children.set(id, child);
      post({ type: 'exec-pid', id, pid: child.pid });
    }
  } catch (error) {
    post({ type: 'exec', id, error: serialize(error), stdout: '', stderr: '' });
  }
}

parentPort.on('message', message => {
  if (message.type === 'spawn') return spawn(message);
  if (message.type === 'exec') return execFile(message);
  if (message.type === 'pipeline') return pipeline(message);
  const child = children.get(message.id);
  if (!child) return;
  try {
    if (message.type === 'kill') child.kill(message.signal);
    else if (message.type === 'stdin') child.stdin?.write(message.data);
    else if (message.type === 'stdin-end') child.stdin?.end();
  } catch {}
});
