const { parentPort } = require('node:worker_threads');
const childProcess = require('node:child_process');
const stream = require('node:stream');

const DEFAULT_PIPE_HIGH_WATER_MARK = 1024 * 1024;
const MIN_PIPE_HIGH_WATER_MARK = 64 * 1024;
const MAX_PIPE_HIGH_WATER_MARK = 4 * 1024 * 1024;
const DEFAULT_COALESCE_BATCH_BYTES = 512 * 1024;
const STREAM_COALESCE_FLUSH_MS = 4;
const PROBE_COALESCE_FLUSH_MS = 1;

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

function pipeline({ id, sourceId, targetId, source, target, headBytes, tailBytes, stopSourceWithTarget, highWaterMark, directPipe }) {
  const useDirectPipe = directPipe === true
    && process.env.MDD_DISABLE_DIRECT_PIPE !== '1'
    && headBytes === 0
    && tailBytes === 0
    && !stopSourceWithTarget;
  if (useDirectPipe) {
    spawn({ id: sourceId, command: source.command, args: source.args, options: { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }, rawStdout: true });
    const producer = children.get(sourceId);
    let reported = false;
    const reportDirect = () => {
      if (reported) return;
      reported = true;
      post({ type: 'pipeline', id, bytes: 0, delivered: 0, head: new Uint8Array(0), tail: new Uint8Array(0), directPipe: true });
    };
    if (!producer?.stdout) {
      spawn({ id: targetId, command: target.command, args: target.args, options: { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] } });
      reportDirect();
      return;
    }
    producer.stdout.on('error', () => {});
    spawn({ id: targetId, command: target.command, args: target.args, options: { windowsHide: true, stdio: [producer.stdout, 'pipe', 'pipe'] } });
    try {
      producer.stdout.destroy();
    } catch {}
    producer.on('close', reportDirect);
    return;
  }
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
  const batchBytes = stopSourceWithTarget
    ? MIN_PIPE_HIGH_WATER_MARK
    : Math.max(MIN_PIPE_HIGH_WATER_MARK, Math.min(DEFAULT_COALESCE_BATCH_BYTES, Math.floor(hwm / 2)));
  const flushDelayMs = stopSourceWithTarget ? PROBE_COALESCE_FLUSH_MS : STREAM_COALESCE_FLUSH_MS;
  const head = [];
  const tail = [];
  let headSize = 0;
  let tailSize = 0;
  let bytes = 0;
  let delivered = 0;
  let accepting = Boolean(consumer?.stdin);
  let reported = false;
  let backpressured = false;
  let pending = [];
  let pendingBytes = 0;
  let flushTimer = null;

  const clearFlushTimer = () => {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
  };

  const flushPending = () => {
    clearFlushTimer();
    if (!accepting || pendingBytes === 0) {
      pending.length = 0;
      pendingBytes = 0;
      return true;
    }
    if (!consumer?.stdin || consumer.stdin.destroyed) {
      pending.length = 0;
      pendingBytes = 0;
      return false;
    }
    const payload = pending.length === 1 ? pending[0] : Buffer.concat(pending, pendingBytes);
    pending.length = 0;
    pendingBytes = 0;
    delivered += payload.length;
    const ok = consumer.stdin.write(payload);
    if (!ok) {
      backpressured = true;
      producer.stdout.pause();
    }
    return ok;
  };

  const report = () => {
    if (reported) return;
    reported = true;
    const joinedTail = Buffer.concat(tail);
    post({ type: 'pipeline', id, bytes, delivered, head: new Uint8Array(Buffer.concat(head)), tail: new Uint8Array(joinedTail.subarray(Math.max(0, joinedTail.length - tailBytes))), directPipe: false });
  };
  if (!producer?.stdout) {
    consumer?.stdin?.end();
    report();
    return;
  }
  const stopDelivery = () => {
    if (!accepting) return;
    accepting = false;
    backpressured = false;
    clearFlushTimer();
    pending.length = 0;
    pendingBytes = 0;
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
    pending.push(chunk);
    pendingBytes += chunk.length;
    if (backpressured) return;
    if (pendingBytes >= batchBytes || (stopSourceWithTarget && delivered === 0)) {
      flushPending();
    } else if (flushTimer === null) {
      flushTimer = setTimeout(flushPending, flushDelayMs);
    }
  });
  producer.stdout.on('end', () => {
    flushPending();
    if (accepting && consumer?.stdin && !consumer.stdin.destroyed) consumer.stdin.end();
  });
  producer.stdout.on('error', () => {
    clearFlushTimer();
    pending.length = 0;
    pendingBytes = 0;
  });
  producer.on('close', report);
  if (!consumer?.stdin) {
    producer.kill();
    return;
  }
  consumer.stdin.on('drain', () => {
    if (!accepting) return;
    backpressured = false;
    if (pendingBytes > 0 && !flushPending()) return;
    producer.stdout.resume();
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
