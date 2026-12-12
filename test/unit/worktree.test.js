import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { diffWorktree, snapshotWorktree } from "../../src/worktree.js";

// git is to read only what each test's own repository says. A global or system configuration
// with an excludes file, autocrlf or signing would change what the tests measure.
process.env.GIT_CONFIG_GLOBAL = process.platform === "win32" ? "NUL" : "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";

const GIT = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]);
const change = (path, additions, deletions, binary = false) => ({ path, additions, deletions, binary, toolNames: [] });

/** A new empty directory, removed when the test ends. */
function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), "codex-bridge-worktree-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = (name) => join(dir, name);
  return {
    dir,
    file,
    write(name, content) {
      mkdirSync(dirname(file(name)), { recursive: true });
      writeFileSync(file(name), content);
    },
    read: (name) => readFileSync(file(name), "utf8"),
    git(...args) {
      const result = spawnSync("git", [...GIT, ...args], { cwd: dir, encoding: "utf8" });
      assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
      return result.stdout;
    },
  };
}

/** A sandbox that is a git repository. `commit` puts everything written so far into a commit. */
function repository(t) {
  const box = sandbox(t);
  box.git("init", "-q");
  box.commit = () => {
    box.git("add", "-A");
    box.git("commit", "-q", "-m", "init");
  };
  return box;
}

// Filesystem timestamps have any resolution, from a nanosecond to two seconds. These move a
// file's time clear of the present, so that a write made in a test always carries another one.
const past = (file) => utimesSync(file, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
const touched = (file) => utimesSync(file, new Date(Date.now() + 60_000), new Date(Date.now() + 60_000));

/** What every file under `folder` holds and when it was last written. */
function fingerprint(folder, root = folder) {
  return readdirSync(folder, { withFileTypes: true })
    .flatMap((entry) => {
      const file = join(folder, entry.name);
      if (entry.isDirectory()) return fingerprint(file, root);
      return [`${relative(root, file)} ${statSync(file).mtimeMs} ${createHash("sha256").update(readFileSync(file)).digest("hex")}`];
    })
    .sort()
    .join("\n");
}

test("a clean tracked file counts the lines added and the lines removed", async (t) => {
  const box = repository(t);
  box.write("tracked.txt", "one\ntwo\nthree\nfour\n");
  box.commit();
  const before = await snapshotWorktree(box.dir);

  box.write("tracked.txt", "one\nthree\nfour\nfive\nsix\nseven\n");

  assert.deepEqual(before.notes, []);
  assert.equal(before.truncated, false);
  assert.deepEqual(await diffWorktree(before), { changes: [change(box.file("tracked.txt"), 3, 1)], notes: [] });
});

test("a file a shell command creates is listed as new, with its lines", async (t) => {
  const box = repository(t);
  box.write("main.py", "print(0)\n");
  box.commit();
  const before = await snapshotWorktree(box.dir);

  execFileSync("sh", ["-c", "printf 'print(1)\\nprint(2)\\n' > hello.py"], { cwd: box.dir });

  assert.deepEqual(await diffWorktree(before), { changes: [change(box.file("hello.py"), 2, 0)], notes: [] });
});

test("a deleted file counts its lines as removed, tracked or not", async (t) => {
  const box = repository(t);
  box.write("tracked.txt", "a\nb\n");
  box.commit();
  box.write("untracked.txt", "one line, with no newline at the end");
  const before = await snapshotWorktree(box.dir);

  unlinkSync(box.file("tracked.txt"));
  unlinkSync(box.file("untracked.txt"));

  assert.deepEqual(await diffWorktree(before), {
    changes: [change(box.file("tracked.txt"), 0, 2), change(box.file("untracked.txt"), 0, 1)],
    notes: [],
  });
});

test("a file already modified before the run is measured from what it held then, not from the commit", async (t) => {
  const box = repository(t);
  box.write("dirty.txt", "base\n");
  box.commit();
  box.write("dirty.txt", "base\nlocal\n");
  const before = await snapshotWorktree(box.dir);

  box.write("dirty.txt", "base\nlocal\nmore\n");

  assert.deepEqual(await diffWorktree(before), { changes: [change(box.file("dirty.txt"), 1, 0)], notes: [] });
});

test("an untracked file that was there before the run is measured from what it held then", async (t) => {
  const box = repository(t);
  box.write("untracked.txt", "x\n");
  const before = await snapshotWorktree(box.dir);

  box.write("untracked.txt", "x\ny\n");

  assert.deepEqual(await diffWorktree(before), { changes: [change(box.file("untracked.txt"), 1, 0)], notes: [] });
});

test("an ignored file is not listed", async (t) => {
  const box = repository(t);
  box.write(".gitignore", "ignored.txt\nbuild/\n");
  box.write("tracked.txt", "one\n");
  box.commit();
  box.write("ignored.txt", "old\n");
  box.write("build/out.txt", "old\n");
  const before = await snapshotWorktree(box.dir);

  box.write("tracked.txt", "one\ntwo\n");
  box.write("ignored.txt", "changed\n");
  box.write("build/out.txt", "changed\n");
  box.write("build/new.txt", "new\n");

  assert.deepEqual(await diffWorktree(before), { changes: [change(box.file("tracked.txt"), 1, 0)], notes: [] });
});

test("a file touched but not changed is not listed", async (t) => {
  const box = repository(t);
  box.write("tracked.txt", "one\ntwo\n");
  box.commit();
  const before = await snapshotWorktree(box.dir);

  touched(box.file("tracked.txt"));

  assert.deepEqual(await diffWorktree(before), { changes: [], notes: [] });
});

test("a file changed and changed back is not listed", async (t) => {
  const box = repository(t);
  box.write("tracked.txt", "one\ntwo\n");
  box.commit();
  const before = await snapshotWorktree(box.dir);

  box.write("tracked.txt", "changed\n");
  box.write("tracked.txt", "one\ntwo\n");
  // Make it a candidate by time whatever the clock did, so that it is the content that clears it.
  touched(box.file("tracked.txt"));

  assert.deepEqual(await diffWorktree(before), { changes: [], notes: [] });
});

test("a rewrite that keeps the size is caught", async (t) => {
  const box = repository(t);
  box.write("same.txt", "one\ntwo\n");
  box.commit();
  past(box.file("same.txt"));
  const before = await snapshotWorktree(box.dir);

  box.write("same.txt", "ONE\nTWO\n");

  assert.deepEqual(await diffWorktree(before), { changes: [change(box.file("same.txt"), 2, 2)], notes: [] });
});

test("lines that moved count as nothing, a line rewritten counts as one of each", async (t) => {
  const box = repository(t);
  box.write("lines.txt", "a\nb\nc\n");
  box.commit();
  const before = await snapshotWorktree(box.dir);

  box.write("lines.txt", "c\nb\na\nx\n");

  assert.deepEqual(await diffWorktree(before), { changes: [change(box.file("lines.txt"), 1, 0)], notes: [] });

  const second = await snapshotWorktree(box.dir);
  box.write("lines.txt", "c\nB\na\nx\n");

  assert.deepEqual(await diffWorktree(second), { changes: [change(box.file("lines.txt"), 1, 1)], notes: [] });

  const third = await snapshotWorktree(box.dir);
  box.write("lines.txt", "c\nB\na\nx");

  // The last line without its newline is another line, as git counts it.
  assert.deepEqual(await diffWorktree(third), { changes: [change(box.file("lines.txt"), 1, 1)], notes: [] });
});

test("a binary file counts as 0 added and 0 removed", async (t) => {
  const box = repository(t);
  box.write("gone.png", PNG);
  box.write("image.png", PNG);
  box.write("notes.txt", "text\n");
  box.commit();
  past(box.file("image.png"));
  const before = await snapshotWorktree(box.dir);

  box.write("image.png", Buffer.from([...PNG.subarray(0, 7), 9])); // same size, other bytes
  box.write("new.png", PNG);
  unlinkSync(box.file("gone.png"));
  box.write("notes.txt", Buffer.concat([PNG, Buffer.from("no longer text\n")])); // text that became binary

  assert.deepEqual(await diffWorktree(before), {
    changes: [
      change(box.file("gone.png"), 0, 0, true),
      change(box.file("image.png"), 0, 0, true),
      change(box.file("new.png"), 0, 0, true),
      change(box.file("notes.txt"), 0, 0, true),
    ],
    notes: [],
  });
});

test("a NUL past the first 8000 bytes does not make a file binary", async (t) => {
  const box = repository(t);
  box.write("tracked.txt", "one\n");
  box.commit();
  const before = await snapshotWorktree(box.dir);

  box.write("late-nul.txt", `${"a".repeat(8100)}\0\nb\n`);

  assert.deepEqual(await diffWorktree(before), { changes: [change(box.file("late-nul.txt"), 2, 0)], notes: [] });
});

test("each change has a toolNames of its own, for the caller to fill", async (t) => {
  const box = repository(t);
  box.write("a.txt", "1\n");
  box.write("b.txt", "1\n");
  box.commit();
  const before = await snapshotWorktree(box.dir);

  box.write("a.txt", "1\n2\n");
  box.write("b.txt", "1\n2\n");

  const { changes } = await diffWorktree(before);
  assert.deepEqual(changes.map((one) => one.toolNames), [[], []]);
  changes[0].toolNames.push("shell");
  assert.deepEqual(changes.map((one) => one.toolNames), [["shell"], []]);
});

test("a subdirectory of a repository is the working directory: only paths under it, all absolute", async (t) => {
  const box = repository(t);
  box.write("lib/a.txt", "1\n2\n");
  box.write("other/b.txt", "x\n");
  box.commit();
  const lib = join(box.dir, "lib");
  const before = await snapshotWorktree(lib);

  assert.equal(before.root, lib);
  box.write("lib/a.txt", "1\n2\n3\n");
  box.write("other/b.txt", "changed\n");
  box.write("lib/deep/new.txt", "new\n");

  assert.deepEqual(await diffWorktree(before), {
    changes: [change(join(lib, "a.txt"), 1, 0), change(join(lib, "deep", "new.txt"), 1, 0)],
    notes: [],
  });
});

test("a directory that is not a repository is walked, and says so", async (t) => {
  const box = sandbox(t);
  box.write("a.txt", "one\n");
  box.write("b.txt", "to be removed\n");
  box.write("node_modules/dep/index.js", "x\n");
  const before = await snapshotWorktree(box.dir);

  box.write("a.txt", "one\ntwo\n");
  unlinkSync(box.file("b.txt"));
  box.write("c.txt", "new\n");
  box.write("node_modules/dep/index.js", "changed\n");

  assert.equal(before.saved, 2);
  assert.equal(before.truncated, false);
  assert.equal(before.notes.length, 1);
  assert.match(before.notes[0], /walking the directory/);
  assert.deepEqual(await diffWorktree(before), {
    changes: [change(box.file("a.txt"), 1, 0), change(box.file("b.txt"), 0, 1), change(box.file("c.txt"), 1, 0)],
    notes: [],
  });
});

test("a file over maxFileBytes is listed with null counts and a note", async (t) => {
  const box = repository(t);
  box.write("gone.txt", "one\ntwo\n");
  box.write("mod.txt", "one\ntwo\n");
  box.commit();
  const before = await snapshotWorktree(box.dir);

  box.write("mod.txt", "one\ntwo\nthree\n");
  unlinkSync(box.file("gone.txt"));
  box.write("new.txt", "one\ntwo\nthree\n");
  box.write("new.png", Buffer.concat([PNG, Buffer.alloc(6000)])); // binary and over the limit: 0 and 0 hold, so no note

  const { changes, notes } = await diffWorktree(before, { maxFileBytes: 4 });
  assert.deepEqual(changes, [
    change(box.file("gone.txt"), 0, null),
    change(box.file("mod.txt"), null, null),
    change(box.file("new.png"), 0, 0, true),
    change(box.file("new.txt"), null, 0),
  ]);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /over the limit of 4 bytes/);
  for (const name of ["gone.txt", "mod.txt", "new.txt"]) assert.ok(notes[0].includes(box.file(name)), `${name} is not named in: ${notes[0]}`);
});

test("a file over maxFileBytes that was only touched is not listed", async (t) => {
  // lock.txt has its old content in git's index, untracked.txt only in the snapshot.
  const box = repository(t);
  box.write("lock.txt", "a\nb\nc\n");
  box.commit();
  box.write("untracked.txt", "a\nb\nc\n");
  const before = await snapshotWorktree(box.dir);

  touched(box.file("lock.txt"));
  touched(box.file("untracked.txt"));

  assert.deepEqual(await diffWorktree(before, { maxFileBytes: 3 }), { changes: [], notes: [] });
});

test("a file list cut at maxFiles says so, and nothing is claimed about files it may only have cut off", async (t) => {
  const box = repository(t);
  for (const name of ["a.txt", "b.txt", "c.txt"]) box.write(name, "one\n");
  box.commit();
  const before = await snapshotWorktree(box.dir, { maxFiles: 2 });

  assert.equal(before.files.size, 2);
  assert.equal(before.truncated, true);
  assert.equal(before.notes.length, 1);
  assert.match(before.notes[0], /cut at 2 files/);

  box.write("a.txt", "one\ntwo\n");
  unlinkSync(box.file("b.txt"));
  box.write("d.txt", "new\n");

  const { changes, notes } = await diffWorktree(before);
  assert.deepEqual(changes, [change(box.file("a.txt"), 1, 0), change(box.file("b.txt"), 0, 1)]);
  assert.ok(notes.some((note) => /cut at 2 files before the run/.test(note)), notes.join("\n"));
});

test("when saving stops at maxBytes, a file not saved has no old content if it changes", async (t) => {
  const box = sandbox(t);
  box.write("a-small.txt", "x\n");
  box.write("z-big.txt", "0123456789\n");
  const before = await snapshotWorktree(box.dir, { maxBytes: 5 });

  assert.equal(before.saved, 1);
  assert.equal(before.truncated, false);
  assert.ok(before.notes.some((note) => /Stopped saving file contents at 2 bytes/.test(note)), before.notes.join("\n"));

  box.write("a-small.txt", "x\ny\n");
  box.write("z-big.txt", "9876543210\n");

  const { changes, notes } = await diffWorktree(before);
  assert.deepEqual(changes, [change(box.file("a-small.txt"), 1, 0), change(box.file("z-big.txt"), null, null)]);
  assert.equal(notes.length, 1);
  assert.ok(notes[0].includes(box.file("z-big.txt")) && /old content is not available/.test(notes[0]), notes[0]);
});

test("the measured repository is left as it was, .git included", async (t) => {
  const box = repository(t);
  box.write("tracked.txt", "one\n");
  box.write("untracked.txt", "x\n");
  box.commit();
  box.write("tracked.txt", "one\ndirty\n"); // a modified file makes git compare the work tree with its index
  const gitDir = join(box.dir, ".git");
  const was = fingerprint(gitDir);

  const before = await snapshotWorktree(box.dir);
  box.write("tracked.txt", "one\nmore\n");
  box.write("new.txt", "new\n");
  await diffWorktree(before);

  assert.equal(fingerprint(gitDir), was);
});

test("a change the agent commits during the run is still measured against what the file held before", async (t) => {
  const box = repository(t);
  box.write("tracked.txt", "one\ntwo\nthree\nfour\n");
  box.commit();
  const before = await snapshotWorktree(box.dir);

  box.write("tracked.txt", "one\nthree\nfour\nfive\nsix\nseven\n");
  box.commit();

  assert.deepEqual(await diffWorktree(before), { changes: [change(box.file("tracked.txt"), 3, 1)], notes: [] });
});

test("a file left in conflict is measured from the content an editor sees", async (t) => {
  const box = repository(t);
  box.write("merge.txt", "base\n");
  box.commit();
  box.git("checkout", "-q", "-b", "theirs");
  box.write("merge.txt", "theirs\n");
  box.commit();
  box.git("checkout", "-q", "-");
  box.write("merge.txt", "ours\n");
  box.commit();
  spawnSync("git", [...GIT, "merge", "theirs"], { cwd: box.dir });
  const conflicted = box.read("merge.txt");
  assert.match(conflicted, /<<<<<<< HEAD/);
  const before = await snapshotWorktree(box.dir);

  box.write("merge.txt", "resolved\n");

  const lines = conflicted.split("\n").length - 1;
  assert.deepEqual(await diffWorktree(before), { changes: [change(box.file("merge.txt"), 1, lines)], notes: [] });
});

test("a symlink is measured through the file it points at", async (t) => {
  const box = repository(t);
  box.write("target.txt", "one\ntwo\n");
  symlinkSync("target.txt", box.file("link.txt"));
  box.commit();
  const before = await snapshotWorktree(box.dir);

  box.write("target.txt", "one\ntwo\nthree\n");

  assert.deepEqual(await diffWorktree(before), {
    changes: [change(box.file("link.txt"), 1, 0), change(box.file("target.txt"), 1, 0)],
    notes: [],
  });
});

test("a symlink pointed somewhere else is a change without line counts", async (t) => {
  const box = repository(t);
  box.write("a.txt", "same\n");
  box.write("b.txt", "same\n");
  // What the link finds is the same size at the same time on either side. Only the link differs.
  const sameTime = new Date("2026-01-01T00:00:00Z");
  utimesSync(box.file("a.txt"), sameTime, sameTime);
  utimesSync(box.file("b.txt"), sameTime, sameTime);
  symlinkSync("a.txt", box.file("link.txt"));
  box.commit();
  const before = await snapshotWorktree(box.dir);

  unlinkSync(box.file("link.txt"));
  symlinkSync("b.txt", box.file("link.txt"));

  assert.deepEqual(await diffWorktree(before), { changes: [change(box.file("link.txt"), null, null)], notes: [] });
});

test("a symlink created or removed counts the lines of what it points at", async (t) => {
  const box = repository(t);
  box.write("a.txt", "one\ntwo\n");
  box.write("b.txt", "three\n");
  symlinkSync("a.txt", box.file("old.txt"));
  box.commit();
  const before = await snapshotWorktree(box.dir);

  symlinkSync("b.txt", box.file("new.txt"));
  unlinkSync(box.file("old.txt"));

  assert.deepEqual(await diffWorktree(before), {
    changes: [change(box.file("new.txt"), 1, 0), change(box.file("old.txt"), 0, 2)],
    notes: [],
  });
});

test("a file that becomes ignored during the run is not reported as deleted", async (t) => {
  const box = repository(t);
  box.write(".gitignore", "");
  box.write("debug.log", "debug\n");
  box.commit();
  box.write("cache.log", "old\n");
  const before = await snapshotWorktree(box.dir);

  box.write(".gitignore", "*.log\n");
  box.write("cache.log", "old\nnew\n");

  assert.deepEqual(await diffWorktree(before), {
    changes: [change(box.file(".gitignore"), 1, 0), change(box.file("cache.log"), 1, 0)],
    notes: [],
  });
});

test("a file whose old content nobody has any more is listed with null counts and a note", async (t) => {
  const box = repository(t);
  box.write("tracked.txt", "one\n");
  box.commit();
  const before = await snapshotWorktree(box.dir);

  box.write("tracked.txt", "one\ntwo\n");
  const blob = box.git("rev-parse", ":tracked.txt").trim();
  unlinkSync(join(box.dir, ".git", "objects", blob.slice(0, 2), blob.slice(2)));

  const { changes, notes } = await diffWorktree(before);
  assert.deepEqual(changes, [change(box.file("tracked.txt"), null, null)]);
  assert.equal(notes.length, 1);
  assert.ok(notes[0].includes(box.file("tracked.txt")) && /old content is not available/.test(notes[0]), notes[0]);
});

test("a file whose name is not valid UTF-8 is measured like any other", async (t) => {
  // Once through git, once through the walk.
  for (const withGit of [true, false]) {
    const box = withGit ? repository(t) : sandbox(t);
    const name = Buffer.from("odd\xff name.txt");
    const file = Buffer.concat([Buffer.from(box.dir), Buffer.from("/"), name]);
    writeFileSync(file, "one\ntwo\n");
    if (withGit) box.commit();
    const before = await snapshotWorktree(box.dir);

    writeFileSync(file, "one\n");

    const expected = change(join(box.dir, name.toString("utf8")), 0, 1);
    assert.deepEqual(await diffWorktree(before), { changes: [expected], notes: [] });
  }
});

test("a directory that becomes a repository during the run is still measured the way it was before", async (t) => {
  const box = sandbox(t);
  box.write("a.txt", "one\n");
  box.write("cache.log", "old\n");
  const before = await snapshotWorktree(box.dir);

  box.git("init", "-q");
  box.write(".gitignore", "*.log\n");
  box.write("a.txt", "one\ntwo\n");

  assert.deepEqual(await diffWorktree(before), {
    changes: [change(box.file(".gitignore"), 1, 0), change(box.file("a.txt"), 1, 0)],
    notes: [],
  });
});

test("when git cannot be run at all, the files are walked and the note says so", async (t) => {
  const box = sandbox(t);
  box.write("a.txt", "one\n");
  const realPath = process.env.PATH;
  const noBinaries = join(box.dir, "no-bin");
  mkdirSync(noBinaries);
  process.env.PATH = noBinaries;
  t.after(() => {
    process.env.PATH = realPath;
  });
  const before = await snapshotWorktree(box.dir);

  assert.equal(before.notes.length, 1);
  assert.match(before.notes[0], /git could not be run .* \(ENOENT\)/);

  box.write("a.txt", "one\ntwo\n");

  assert.deepEqual(await diffWorktree(before), { changes: [change(box.file("a.txt"), 1, 0)], notes: [] });
});

test("when git cannot read the index, the files are walked and the note quotes git", async (t) => {
  const box = repository(t);
  box.write("a.txt", "one\n");
  box.commit();
  box.write("bad-index", "not an index");
  process.env.GIT_INDEX_FILE = box.file("bad-index");
  t.after(() => {
    delete process.env.GIT_INDEX_FILE;
  });
  const before = await snapshotWorktree(box.dir);

  assert.equal(before.notes.length, 1);
  assert.match(before.notes[0], /git could not read .* as a repository \(.+\), so its files were found by walking the directory/);

  box.write("a.txt", "one\ntwo\n");

  assert.deepEqual(await diffWorktree(before), { changes: [change(box.file("a.txt"), 1, 0)], notes: [] });
});

test("when git cannot read the repository after the run, the files are walked and the note says why", async (t) => {
  const box = repository(t);
  box.write("tracked.txt", "one\n");
  box.commit();
  const before = await snapshotWorktree(box.dir);

  rmSync(join(box.dir, ".git"), { recursive: true });
  box.write("tracked.txt", "one\ntwo\n");

  const { changes, notes } = await diffWorktree(before);
  assert.deepEqual(changes, [change(box.file("tracked.txt"), null, null)]);
  assert.ok(notes.some((note) => /walking the directory/.test(note)), notes.join("\n"));
  assert.ok(notes.some((note) => /old content is not available/.test(note)), notes.join("\n"));
});
