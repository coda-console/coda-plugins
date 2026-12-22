// What a foreground command has printed so far, read from the file OpenCode writes as it runs (`info.file` of `shell.created`,
// checked with 2.4.3; ACP says none of it before the command ends): first an interval after it began, so that a short command is
// never read, then once an interval, only its end and only when it changed. One that cannot be read says nothing.
import { open, stat } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';
import { OutputTails } from './output-tail.mjs';

const LIMIT = 16 * 1024, INTERVAL = 1000;

// The end of `file` and its state, nothing when that is still `seen`. A character more than the limit is read, so that OutputTails
// knows of what was cut and cuts off a character the read began within; one still being written at the end waits for its rest.
export async function readEnd(file, seen) {
  const { size, mtimeMs } = await stat(file), state = `${size}:${mtimeMs}`;
  if (state === seen) return;
  const from = Math.max(0, size - LIMIT - 4), handle = await open(file);
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(size - from), 0, size - from, from);
    return { state, text: new StringDecoder('utf8').write(buffer.subarray(0, bytesRead)) };
  } finally { await handle.close(); }
}

export class ShellOutputs {
  // `say(id, text)`: the end of a shell's output so far, in place of what was said before.
  constructor(say, { clock = globalThis, read = readEnd } = {}) {
    this.clock = clock; this.read = read;
    // The shells being read, each with the timer of its next reading.
    this.timers = new Map();
    this.tails = new OutputTails((session, id, text) => say(id, text), { limit: LIMIT, interval: INTERVAL, clock });
  }
  // `shell`: its `id`, `session` and `outputFile`; `seen`: the state of the file last read.
  watch(shell, seen) { this.timers.set(shell, this.clock.setTimeout(() => void this.look(shell, seen), INTERVAL)); }
  async look(shell, seen) {
    const end = await this.read(shell.outputFile, seen).catch(() => undefined);
    if (!this.timers.has(shell)) return;
    if (end) this.tails.replace(shell.session, shell.id, end.text);
    this.watch(shell, end?.state ?? seen);
  }
  // Nothing more is read or said of it, not what a reading under way finds either.
  stop(shell) {
    if (!this.timers.has(shell)) return;
    this.clock.clearTimeout(this.timers.get(shell));
    this.timers.delete(shell);
    this.tails.end(shell.session, shell.id);
  }
}
