// What a run changed in the files of its working directory, for the `fileChanges` of a result.
//
//   const before = await snapshotWorktree(cwd);   // before the agent starts
//   ...
//   const { changes, notes } = await diffWorktree(before);
//
// Codex's protocol does not say which files a run wrote: a file created by a shell command shows
// up as a `commandExecution` item and nothing else (measured on Codex 0.171.0). So the files are
// found on disk. Everything is stat'ed before the run and again after it, and what differs is
// compared by content, because a timestamp alone does not mean a change.
//
// Nothing here writes into the measured directory. git is only asked what it knows (`rev-parse`,
// `ls-files`, `cat-file`).

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { closeSync, createReadStream, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, statSync } from "node:fs";
import { resolve } from "node:path";

const DEFAULT_MAX_FILES = 50000;
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_FILE_BYTES = 5 * 1024 * 1024;
/**
 * Old content is read from git in groups of about this many bytes, so that a run which changes thousands of files does not
 * hold all of it at once.
 */
const GIT_GROUP_BYTES = 64 * 1024 * 1024;
/** git calls a file binary when it finds a NUL in this many bytes. So does this module. */
const BINARY_SNIFF_BYTES = 8000;
/** The walk does not go into these. `.git` is skipped whatever it is: in a linked worktree it is a file. */
const NOT_WALKED = new Set([".git", "node_modules", ".hg", ".svn"]);
const EMPTY = Buffer.alloc(0);

// A file is named here by a latin1 string of the bytes of its absolute path, which maps every byte
// to one character, so a name that is not valid UTF-8 still names its file. `onDisk` turns one back
// into bytes for the filesystem and `shown` into the string a result carries.
const onDisk = (file) => Buffer.from(file, "latin1");
const shown = (file) => onDisk(file).toString("utf8");

/** Runs git in `root`. `error` is set when git could not be run at all, `status` is its exit status. */
function runGit(root, args, input) {
  return spawnSync("git", args, {
    cwd: root,
    input,
    maxBuffer: 4 * GIT_GROUP_BYTES,
    // `git status` refreshes .git/index as a side effect. The commands here do not (measured with
    // git 2.51), and this tells any git version not to.
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  });
}

/** git's output for `args`, or null when git could not answer: no git, no repository, a broken one. */
function gitOutput(root, args, input) {
  const result = runGit(root, args, input);
  return result.error || result.status !== 0 ? null : result.stdout;
}

/** The files git lists under `dir`: the tracked ones and the untracked ones it does not ignore. Null when git cannot say. */
function gitPaths(root, dir) {
  const out = gitOutput(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
  return out === null ? null : out.toString("latin1").split("\0").filter(Boolean).map((path) => `${dir}/${path}`);
}

/**
 * What git's index says about the files under `dir`. `tracked` maps each file in the index to the
 * blob it holds there, `listed` are the files to measure (those in the index, those git reports as
 * modified, and the untracked ones it does not ignore), and `dirty` is what git reports as
 * modified or untracked. Null when git cannot say.
 *
 * The blob ids are read now and not looked up by path after the run: an agent that runs `git add`
 * or commits while it works would make `git cat-file blob :<path>` answer with the new content,
 * and the change would go missing.
 */
function gitIndex(root, dir) {
  const under = (out) => out.toString("latin1").split("\0").filter(Boolean).map((path) => `${dir}/${path}`);
  const staged = gitOutput(root, ["ls-files", "--stage", "-z"]);
  const untracked = gitOutput(root, ["ls-files", "--others", "--exclude-standard", "-z"]);
  const modified = gitOutput(root, ["ls-files", "--modified", "-z"]);
  if (staged === null || untracked === null || modified === null) return null;
  const tracked = new Map();
  for (const entry of staged.toString("latin1").split("\0")) {
    // "<mode> <object> <stage>\t<path>". A file in conflict is listed once per side and at no
    // stage 0, so it has no blob here and is saved below like an untracked one.
    const tab = entry.indexOf("\t");
    const [blob, stage] = entry.slice(0, tab).split(" ").slice(1);
    if (stage === "0") tracked.set(`${dir}/${entry.slice(tab + 1)}`, blob);
  }
  const others = under(untracked);
  const dirty = new Set([...others, ...under(modified)]);
  return { tracked, dirty, listed: [...new Set([...tracked.keys(), ...dirty])] };
}

/** The sentence that goes with a directory that had to be walked. `failure` is why git could not list it. */
function walkNote(root, failure) {
  const walked = `so its files were found by walking the directory. ${[...NOT_WALKED].join(", ")} are skipped.`;
  if (failure.error) return `git could not be run for ${root} (${failure.error.code}), ${walked}`;
  const said = failure.stderr.toString().trim().split("\n")[0];
  // The usual case, a directory that is simply not in a repository, needs no quotation.
  return said.includes("not a git repository")
    ? `${root} is not in a git repository, ${walked}`
    : `git could not read ${root} as a repository (${said}), ${walked}`;
}

/** The files under `dir` and below it, in name order, found without git. */
function walk(dir, maxFiles) {
  const paths = [];
  const unreadable = [];
  let truncated = false;
  const visit = (folder) => {
    let entries;
    try {
      // Names as bytes: one that is not valid UTF-8 would not survive as a string.
      entries = readdirSync(onDisk(folder), { withFileTypes: true, encoding: "buffer" });
    } catch {
      unreadable.push(folder);
      return;
    }
    // In name order, so that where the list is cut does not depend on the order the directory hands out.
    entries.sort((a, b) => Buffer.compare(a.name, b.name));
    for (const entry of entries) {
      const name = entry.name.toString("latin1");
      if (NOT_WALKED.has(name)) continue;
      const file = `${folder}/${name}`;
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile() || entry.isSymbolicLink()) {
        if (paths.length < maxFiles) paths.push(file);
        else truncated = true;
      }
    }
  };
  visit(dir);
  return { paths, truncated, unreadable };
}

/**
 * The file at `file` as it is now: `size` and `mtimeMs` of its content, and for a symlink the
 * path it points at (`link`, else null). A symlink is measured through what it points at, and
 * `link` is kept apart from the content: when the link changes the file is a change whatever the
 * content does. Null when there is no regular file at the path, a dangling link included.
 */
function inspect(file) {
  try {
    const status = lstatSync(onDisk(file), { throwIfNoEntry: false });
    const content = status?.isSymbolicLink() ? statSync(onDisk(file), { throwIfNoEntry: false }) : status;
    if (!content?.isFile()) return null;
    const link = status.isSymbolicLink() ? readlinkSync(onDisk(file)).toString("latin1") : null;
    return { size: content.size, mtimeMs: content.mtimeMs, link };
  } catch {
    return null; // a link that points back at itself, a directory that cannot be searched
  }
}

const readFile = (file) => {
  try {
    return readFileSync(onDisk(file));
  } catch {
    return null;
  }
};

/** The first bytes of the file, or nothing when it cannot be opened. */
function readHead(file) {
  try {
    const fd = openSync(onDisk(file), "r");
    try {
      const bytes = Buffer.alloc(BINARY_SNIFF_BYTES);
      return bytes.subarray(0, readSync(fd, bytes, 0, bytes.length, 0));
    } finally {
      closeSync(fd);
    }
  } catch {
    return EMPTY;
  }
}

const hasNul = (bytes) => bytes !== null && bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0);

/**
 * The lines of a file as text: one character per byte, so two lines are equal exactly when their
 * bytes are. A last line with no newline after it is marked with a NUL, which no text diffed here
 * holds (a binary file is never diffed as lines): git counts it as a line of its own.
 */
const linesOf = (bytes) => {
  const lines = bytes.toString("latin1").split("\n");
  const last = lines.pop();
  if (last !== "") lines.push(`\0${last}`);
  return lines;
};

/**
 * Lines added and lines removed between two files, each line counted as often as it appears.
 *  - Exact for lines added, lines removed and lines left alone, wherever they sit and however
 *    often they repeat: "a, a, b" against "a, b, b" is one removed and one added.
 *  - Lines that merely moved are not a change. Reversing a whole file counts as nothing.
 *  - A line rewritten where it is is one removed and one added, as `git diff --numstat` has it.
 *    So is a newline added after the last line.
 * It is not a minimal edit script: two texts can differ and still count as 0 added and 0 removed.
 */
function lineDiff(oldBytes, newBytes) {
  const counts = new Map();
  for (const line of linesOf(oldBytes)) counts.set(line, (counts.get(line) ?? 0) - 1);
  for (const line of linesOf(newBytes)) counts.set(line, (counts.get(line) ?? 0) + 1);
  let additions = 0;
  let deletions = 0;
  for (const count of counts.values()) {
    if (count > 0) additions += count;
    else deletions -= count;
  }
  return { additions, deletions };
}

/** `git cat-file --batch` answers each id with "<id> blob <size>\n<content>\n", or with "<id> missing\n". */
function parseBlobs(out, ids) {
  const blobs = new Map();
  let offset = 0;
  for (const id of ids) {
    const endOfLine = out.indexOf(10, offset);
    const size = Number(out.toString("ascii", offset, endOfLine).split(" ")[2]);
    if (Number.isInteger(size)) {
      blobs.set(id, out.subarray(endOfLine + 1, endOfLine + 1 + size));
      offset = endOfLine + size + 2;
    } else {
      offset = endOfLine + 1;
    }
  }
  return blobs;
}

/**
 * The blobs in `wanted` (blob id to its size in bytes), read from git in groups that fit `GIT_GROUP_BYTES`. A blob git
 * no longer has is left out.
 */
function readBlobs(root, wanted) {
  const blobs = new Map();
  const ids = [...wanted.keys()];
  for (let start = 0; start < ids.length; ) {
    let end = start;
    let bytes = 0;
    while (end < ids.length && (end === start || bytes + wanted.get(ids[end]) <= GIT_GROUP_BYTES)) bytes += wanted.get(ids[end++]);
    const out = gitOutput(root, ["cat-file", "--batch"], `${ids.slice(start, end).join("\n")}\n`);
    if (out !== null) parseBlobs(out, ids.slice(start, end)).forEach((blob, id) => blobs.set(id, blob));
    start = end;
  }
  return blobs;
}

/**
 * Whether the file on disk still holds the content `old` records, read as a stream: the file is
 * too big to diff, so all that can be said of it is whether it changed. For a blob git need not be
 * asked: git names a blob by the hash of its content behind "blob <size>\0".
 */
async function sameOnDisk(file, old, size) {
  try {
    if (old.content) return (await digestFile(file)) === createHash("sha1").update(old.content).digest("hex");
    // 64 hex digits is a repository made with sha256. 40 is the usual sha1.
    return (await digestFile(file, `blob ${size}\0`, old.blob.length === 64 ? "sha256" : "sha1")) === old.blob;
  } catch {
    return false;
  }
}

async function digestFile(file, prefix = "", algorithm = "sha1") {
  const hash = createHash(algorithm).update(prefix);
  for await (const chunk of createReadStream(onDisk(file))) hash.update(chunk);
  return hash.digest("hex");
}

/**
 * One file that may have changed, as a change, or null when its content did not in fact change.
 * `oldBytes` is the old content when someone has it (the snapshot or git), else null.
 */
async function measure(file, old, now, oldBytes, limit, noCounts) {
  const change = (additions, deletions, binary = false) => ({ path: shown(file), additions, deletions, binary, toolNames: [] });
  // A file too big to diff is not read whole. Its first bytes are, to tell text from binary.
  const newBytes = now && now.size <= limit ? readFile(file) : null;
  const binary = hasNul(oldBytes) || hasNul(newBytes) || hasNul(now && now.size > limit ? readHead(file) : null);
  const withoutCounts = (reason) => noCounts(reason, file);
  const tooBigReason = `over the limit of ${limit} bytes`;
  const noOldReason = "the old content is not available";
  const noNewReason = "the new content could not be read";

  if (!old || !now) {
    // New: additions is the number of its lines. Removed: deletions is the number of its lines.
    const bytes = now ? newBytes : oldBytes;
    if (binary) return change(0, 0, true);
    if (!bytes) {
      withoutCounts((now ?? old).size > limit ? tooBigReason : now ? noNewReason : noOldReason);
      return change(now ? null : 0, now ? 0 : null);
    }
    const lines = linesOf(bytes).length;
    return now ? change(lines, 0) : change(0, lines);
  }

  if (old.link !== now.link) return change(null, null); // a link that now points somewhere else

  if (old.size === now.size) {
    // Same size, so it may only have been touched, or changed and changed back. Only the content
    // can tell. Old content too big to have been read is still known when the snapshot holds it
    // or git has its blob. A symlink's blob is not its content: it is the path the link points at.
    if (oldBytes && newBytes) {
      if (oldBytes.equals(newBytes)) return null;
    } else if (oldBytes || (old.link === null && old.blob)) {
      if (await sameOnDisk(file, old, now.size)) return null;
    }
  }

  if (binary) return change(0, 0, true);

  const tooBig = old.size > limit || now.size > limit;
  if (tooBig || !oldBytes || !newBytes) {
    withoutCounts(tooBig ? tooBigReason : oldBytes ? noNewReason : noOldReason);
    return change(null, null);
  }
  const { additions, deletions } = lineDiff(oldBytes, newBytes);
  return change(additions, deletions);
}

/**
 * What is in `cwd` right now, to hand to `diffWorktree` after a run.
 *
 *   root        `cwd`, absolute
 *   files       Map from absolute path to { size, mtimeMs, link, blob, content }
 *   saved       how many files' contents are held in memory, up to `maxBytes`
 *   notes       sentences for the warnings of the result
 *   truncated   true when the list of files was cut at `maxFiles`
 *
 * `git` says whether the files were listed through git, and `maxFiles` is the limit; `diffWorktree`
 * lists the files again the same way.
 *
 * The content held is that of the files git reports as modified or untracked, of symlinks, and of
 * every file when git is not there to answer. The rest git can give back after the run.
 */
export async function snapshotWorktree(cwd, { maxFiles = DEFAULT_MAX_FILES, maxBytes = DEFAULT_MAX_BYTES } = {}) {
  const root = resolve(cwd);
  const dir = Buffer.from(root).toString("latin1");
  const notes = [];
  const probe = runGit(root, ["rev-parse", "--show-toplevel"]);
  const index = probe.status === 0 ? gitIndex(root, dir) : null;

  let paths;
  let truncated = false;
  if (index) {
    paths = index.listed;
    truncated = paths.length > maxFiles;
    paths = paths.slice(0, maxFiles);
  } else {
    const walked = walk(dir, maxFiles);
    paths = walked.paths;
    truncated = walked.truncated;
    notes.push(walkNote(root, probe.status === 0 ? { stderr: "its index could not be read" } : probe));
    if (walked.unreadable.length > 0) notes.push(`Could not list ${walked.unreadable.map(shown).join(", ")}.`);
  }
  if (truncated) notes.push(`The file list was cut at ${maxFiles} files, so files beyond that are not measured.`);

  const files = new Map();
  let saved = 0;
  let held = 0;
  let saving = true;
  for (const file of paths) {
    // Git still lists a tracked file that is gone from the work tree. There is nothing there to measure.
    const entry = inspect(file);
    if (!entry) continue;
    files.set(file, { ...entry, blob: index?.tracked.get(file) ?? null });
    // Git can give back the old content of a file that is clean in its index. Of the others it
    // cannot, and that goes for a symlink too: its blob in the index is the path it points at,
    // not the content.
    if ((!index || index.dirty.has(file) || entry.link !== null) && saving) {
      if (held + entry.size > maxBytes) {
        saving = false;
        notes.push(`Stopped saving file contents at ${held} bytes, so a file changed beyond that may have no old content to compare with.`);
      } else {
        // One that cannot be read gets no content, and a change to it then gets no line counts and a note.
        const content = readFile(file);
        if (content) {
          files.get(file).content = content;
          held += entry.size;
          saved += 1;
        }
      }
    }
  }
  return { root, files, saved, notes, truncated, git: Boolean(index), maxFiles };
}

/**
 * What changed under `before.root` since `before` was taken.
 *
 *   changes   [{ path, additions, deletions, binary, toolNames }], sorted by path. `path` is
 *             absolute. `additions` and `deletions` count lines and are null when they could not
 *             be measured. They are 0 and `binary` is true for a binary file. `toolNames` is
 *             always empty here, and each change has one of its own.
 *   notes     sentences for the warnings of the result
 *
 * Send `before.notes` to the warnings too: they are not repeated here.
 */
export async function diffWorktree(before, { maxFileBytes = DEFAULT_MAX_FILE_BYTES } = {}) {
  const { root } = before;
  const dir = Buffer.from(root).toString("latin1");
  const notes = [];
  const filesWithoutCounts = new Map(); // why line counts are missing, and for which files
  const noCounts = (reason, file) => filesWithoutCounts.set(reason, [...(filesWithoutCounts.get(reason) ?? []), shown(file)]);

  // Listed the way it was before the run, so that the same files are in both lists.
  const listed = before.git ? gitPaths(root, dir) : null;
  if (listed === null && before.git) {
    notes.push(`git could no longer read ${root} as a repository, so its files were found by walking the directory.`);
  }
  const paths = listed ?? walk(dir, before.maxFiles).paths;
  // When the list was cut before the run too, that note from the snapshot already covers it.
  if (listed && listed.length > before.maxFiles && !before.truncated) {
    notes.push(`The file list was cut at ${before.maxFiles} files after the run, so files beyond that are not measured.`);
  }

  const after = new Map();
  for (const file of paths.slice(0, before.maxFiles)) {
    const entry = inspect(file);
    if (entry) after.set(file, entry);
  }
  // A file that was listed before and not now was not necessarily deleted: with git it may only
  // have become ignored. It is still measured while it is still on disk.
  for (const file of before.files.keys()) {
    if (!after.has(file)) {
      const entry = inspect(file);
      if (entry) after.set(file, entry);
    }
  }

  const candidates = [];
  let beyondCut = false;
  for (const file of new Set([...before.files.keys(), ...after.keys()])) {
    const old = before.files.get(file);
    const now = after.get(file);
    // New, gone, or different in size, time or link. Only a candidate: the content decides.
    if (old && now && old.size === now.size && old.mtimeMs === now.mtimeMs && old.link === now.link) continue;
    // Before the run the list was cut, so a file that is in no list before may only have been beyond the cut.
    if (!old && before.truncated) {
      beyondCut = true;
      continue;
    }
    candidates.push([file, old, now]);
  }
  if (beyondCut) {
    const cut = `the list was cut at ${before.maxFiles} files before the run`;
    notes.push(`Files found only after the run are not reported: ${cut}, and they may just have been beyond the cut.`);
  }

  const wanted = new Map(); // blob id to the bytes it holds
  for (const [, old] of candidates) {
    if (old && old.link === null && old.blob && !old.content && old.size <= maxFileBytes) wanted.set(old.blob, old.size);
  }
  const blobs = readBlobs(root, wanted);

  const changes = [];
  for (const [file, old, now] of candidates) {
    // What the snapshot saved, else the blob read from git. A symlink's blob is left alone.
    const oldBytes = (old && (old.content ?? (old.link === null ? blobs.get(old.blob) : undefined))) ?? null;
    const change = await measure(file, old, now, oldBytes, maxFileBytes, noCounts);
    if (change) changes.push(change);
  }
  // A run can leave thousands of files without counts. That is one sentence per reason, not one per file.
  for (const [reason, names] of filesWithoutCounts) {
    const which = names.length === 1 ? names[0] : `${names.length} files, among them ${names.slice(0, 3).join(", ")}`;
    notes.push(`No line counts for ${which}: ${reason}.`);
  }
  changes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { changes, notes };
}
