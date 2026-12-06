// The story, kept. Every line the cast writes on the chain goes into one file that only ever
// grows, one JSON entry per line of the file: the question the model was asked, the line it
// wrote, who spoke, and the transaction and blocks it was computed in (terminal.cjs writes
// them; deploy/terminal/README.md lists the fields).
//
// Each entry names the sha256 of the entry before it (`prev`, over that entry's exact bytes),
// so the sha256 of the last entry is a fingerprint of the whole file: two copies that end with
// the same fingerprint hold the same story, and a changed, missing or reordered entry shows up
// in `check`. The log of readers' picks is kept the same way (terminal.cjs, picks.cjs).

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const CHUNK = 1 << 20;

function read(fd, from, length) {
  const buf = Buffer.alloc(length);
  for (let got = 0; got < length; ) {
    const n = fs.readSync(fd, buf, got, length - got, from + got);
    if (!n) return buf.subarray(0, got);
    got += n;
  }
  return buf;
}

/** Where the last whole entry of `buf` is: [start, end), `end` just past its newline. `whole`
 *  is false if it may have begun before `buf` does. */
function lastEntry(buf) {
  const end = buf.lastIndexOf(10) + 1;
  const before = end > 1 ? buf.lastIndexOf(10, end - 2) : -1;
  return { start: before + 1, end, whole: before >= 0 };
}

class Transcript {
  /** The record at `file`, carrying on from its last entry (the file is made by the first). */
  constructor(file, now = Date.now) {
    this.file = file;
    this.now = now;
    this.bytes = 0;
    this.head = null;
    if (!fs.existsSync(file)) return;
    const fd = fs.openSync(file, "r+");
    try {
      const size = fs.fstatSync(fd).size;
      // Entries are a few KB at most, so the last one is in the file's last MiB; if it isn't,
      // the whole file is read.
      let from = Math.max(0, size - CHUNK);
      let buf = read(fd, from, size - from);
      let last = lastEntry(buf);
      if (from > 0 && !last.whole) {
        from = 0;
        buf = read(fd, 0, size);
        last = lastEntry(buf);
      }
      // A stop in the middle of a write leaves part of an entry at the end. Nobody has been
      // given it (only whole entries are served), so it's dropped.
      if (from + last.end < size) fs.ftruncateSync(fd, from + last.end);
      this.bytes = from + last.end;
      if (last.end > 0) this.head = sha256(buf.subarray(last.start, last.end - 1));
    } finally {
      fs.closeSync(fd);
    }
  }

  /** Adds an entry, stamped with the time and the entry before it. False if it couldn't be
   *  written (the story goes on without it; the next entry follows the last one that was). */
  add(entry) {
    const line = JSON.stringify({ at: new Date(this.now()).toISOString(), ...entry, prev: this.head });
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.appendFileSync(this.file, line + "\n");
    } catch (e) {
      // Part of it may be in the file: take the file back to its last whole entry, so the next
      // one doesn't run on from the middle of this one.
      try {
        if (fs.existsSync(this.file)) fs.truncateSync(this.file, this.bytes);
      } catch (_) {}
      console.error(`couldn't add to ${this.file}: ${e.message}`);
      return false;
    }
    this.head = sha256(line);
    this.bytes += Buffer.byteLength(line) + 1;
    return true;
  }

  /** How long the record is and its fingerprint (the sha256 of its last entry). */
  info() {
    return { bytes: this.bytes, head: this.head };
  }
}

/** Reads a copy of the record from its first entry to its last: what it holds, and anything
 *  wrong with it. One changed, missing or moved entry is one problem, at the entry after it. */
function check(file) {
  const out = { problems: [], entries: 0, lines: 0, passes: 0, first: null, last: null, bytes: 0, head: null };
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    let rest = Buffer.alloc(0);
    for (let at = 0; at < size; ) {
      const buf = read(fd, at, Math.min(CHUNK, size - at));
      if (!buf.length) break;
      at += buf.length;
      const data = rest.length ? Buffer.concat([rest, buf]) : buf;
      let from = 0;
      for (let nl; (nl = data.indexOf(10, from)) >= 0; from = nl + 1) {
        const raw = data.subarray(from, nl);
        out.entries += 1;
        let e = null;
        try {
          e = JSON.parse(raw.toString("utf8"));
        } catch (_) {}
        if (!e || typeof e !== "object") out.problems.push(`entry ${out.entries} isn't JSON`);
        else {
          if (e.prev !== out.head) out.problems.push(`entry ${out.entries} doesn't follow the entry before it`);
          if (e.type === "line") {
            out.lines += 1;
            if (out.first === null) out.first = e.n;
            out.last = e.n;
          } else if (e.type === "pass") out.passes += 1;
        }
        out.head = sha256(raw);
        out.bytes += raw.length + 1;
      }
      rest = Buffer.from(data.subarray(from));
    }
    if (rest.length) out.problems.push("the copy ends in the middle of an entry");
  } finally {
    fs.closeSync(fd);
  }
  return out;
}

/** Calls `fn(entry, hash)` for each whole entry of a record, oldest first: all of them, or
 *  with `tail` only those that begin in its last `tail` bytes. `hash` is the sha256 of the
 *  entry's bytes (what the next entry's `prev` names). Anything that isn't an entry is skipped. */
function each(file, fn, tail = Infinity) {
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    let at = Math.max(0, size - tail);
    // Not from the start: what comes first is the end of an entry that began earlier.
    let skip = at > 0;
    let rest = Buffer.alloc(0);
    while (at < size) {
      const buf = read(fd, at, Math.min(CHUNK, size - at));
      if (!buf.length) break;
      at += buf.length;
      const data = rest.length ? Buffer.concat([rest, buf]) : buf;
      let from = 0;
      for (let nl; (nl = data.indexOf(10, from)) >= 0; from = nl + 1) {
        if (skip) {
          skip = false;
          continue;
        }
        const raw = data.subarray(from, nl);
        let e = null;
        try {
          e = JSON.parse(raw.toString("utf8"));
        } catch (_) {}
        if (e && typeof e === "object") fn(e, sha256(raw));
      }
      rest = Buffer.from(data.subarray(from));
    }
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = { Transcript, check, each };
