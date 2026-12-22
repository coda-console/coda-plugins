// What a running command prints, shown as it runs: the end of it, whole each time, by session and tool. The first of it is said at
// once, then at most once an interval, the last of it after it pauses; nothing is said of a tool that has ended. It knows nothing
// of an agent or a protocol and imports nothing: a plugin's entry can import only what is in its own directory, so another agent
// plugin that needs these rules carries a copy of this file as it is.
export const NOTICE = '…（前面的输出跑完后可看）\n';

// The last `limit` bytes of `text` at most, the notice of what was cut included: from the start of a line where there is one after
// the cut, never from within a character.
export function endOf(text, limit) {
  if (Buffer.byteLength(text) <= limit) return text;
  const room = limit - Buffer.byteLength(NOTICE), bytes = Buffer.from(text.slice(-room - 1));
  let start = bytes.length - room;
  while ((bytes[start] & 0xc0) === 0x80) start++;
  // The byte before the cut is looked at too: what follows a line's end is a line's start already.
  const line = bytes.indexOf(0x0a, start - 1) + 1;
  return NOTICE + bytes.toString('utf8', line && line < bytes.length ? line : start);
}

export class OutputTails {
  // `say(session, tool, text)`: the end of a tool's output so far, to stand in place of what was said before.
  constructor(say, { limit = 16 * 1024, interval = 1000, clock = globalThis } = {}) {
    this.say = say; this.limit = limit; this.interval = interval; this.clock = clock;
    // By session, by tool: the output kept, whether some of it is still to be said, whether any was, and the timer of the interval
    // now running; or that the tool ended.
    this.sessions = new Map();
  }
  // More of a tool's output.
  append(session, tool, text) { this.put(session, tool, this.of(session, tool).kept + text); }
  // All of a tool's output so far, or the end of it.
  replace(session, tool, text) { this.put(session, tool, text); }
  // A tool told of as new: what was kept of one by its name is not its.
  start(session, tool) {
    this.clock.clearTimeout(this.sessions.get(session)?.get(tool)?.timer);
    this.sessions.get(session)?.delete(tool);
  }
  // A tool ended: what was not said yet never is, nor what comes later. Whether any of its output had been said.
  end(session, tool) {
    const { timer, said } = this.of(session, tool);
    this.clock.clearTimeout(timer);
    this.sessions.get(session).set(tool, { kept: '', ended: true });
    return said === true;
  }
  // A session is over (all of them without one).
  clear(session) {
    for (const each of session === undefined ? [...this.sessions.keys()] : [session]) {
      for (const { timer } of this.sessions.get(each)?.values() ?? []) this.clock.clearTimeout(timer);
      this.sessions.delete(each);
    }
  }
  of(session, tool) {
    if (!this.sessions.has(session)) this.sessions.set(session, new Map());
    const tools = this.sessions.get(session);
    if (!tools.has(tool)) tools.set(tool, { kept: '' });
    return tools.get(tool);
  }
  put(session, tool, text) {
    const each = this.of(session, tool);
    // More than is shown is kept, so that it is not cut at every addition.
    const kept = text.length > 4 * this.limit ? text.slice(-2 * this.limit) : text;
    if (each.ended || kept === each.kept) return;
    each.kept = kept; each.fresh = true;
    if (!each.timer) this.tell(session, tool, each);
  }
  tell(session, tool, each) {
    each.timer = null;
    if (!each.fresh) return;
    each.fresh = false; each.said = true;
    each.timer = this.clock.setTimeout(() => this.tell(session, tool, each), this.interval);
    this.say(session, tool, endOf(each.kept, this.limit));
  }
}
