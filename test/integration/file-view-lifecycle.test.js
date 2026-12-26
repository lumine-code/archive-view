const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pipeline } = require("node:stream/promises");

describe("archive entry lifetime", () => {
  let mocks;
  let view, archive, decoder, FileView, DirectoryView, directories;
  const fixture = path.join(__dirname, "../../spec", "fixtures", "nested.tar");

  const firstFile = (entries) => {
    for (const entry of entries) {
      if (entry instanceof FileView) return entry;
      const child = firstFile(entry.entries || []);
      if (child) return child;
    }
  };
  const deferred = () => {
    let resolve, reject;
    const promise = new Promise((yes, no) => {
      resolve = yes;
      reject = no;
    });
    return { promise, resolve, reject };
  };

  function recordExtractionDirectory() {
    const create = fs.promises.mkdtemp;
    mocks.method(fs.promises, "mkdtemp", async (prefix, ...args) => {
      const directory = await create(prefix, ...args);
      if (prefix === path.join(os.tmpdir(), "lumine-archive-view-")) directories.push(directory);
      return directory;
    });
  }

  function writeEntry(contents) {
    return mocks.method(decoder, "pipeFile", (_path, _entry, output, { signal }) =>
      pipeline([Buffer.from(contents)], output, { signal }),
    );
  }

  function holdEntry(firstChunk) {
    const entered = deferred();
    const tail = deferred();
    mocks.method(decoder, "pipeFile", (_path, _entry, output, { signal }) =>
      pipeline(
        async function* () {
          if (firstChunk) yield Buffer.from(firstChunk);
          entered.resolve({ output, signal });
          yield Buffer.from(await tail.promise);
        },
        output,
        { signal },
      ),
    );
    return { entered: entered.promise, finish: tail.resolve };
  }

  beforeEach(async (t) => {
    mocks = t.mock;

    directories = [];
    await lumine.packages.activatePackage("archive-view");
    archive = require("../../lib/archive");
    decoder = await archive.load();
    FileView = require("../../lib/file-view");
    DirectoryView = require("../../lib/directory-view");
    view = await lumine.workspace.open(fixture);
    await conditionPromise(() => view.entries.length > 0);
  });

  afterEach(async () => {
    const file = view?.file;
    view?.destroy();
    if (file) await file.closed;
    await lumine.workspace.discardEditorWindows();
    await lumine.packages.deactivatePackage("archive-view");
    for (const directory of directories) {
      const target = path.resolve(directory);
      const parent = path.resolve(os.tmpdir());
      const same = (a, b) =>
        process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
      if (
        !same(path.dirname(target), parent) ||
        !path.basename(target).startsWith("lumine-archive-view-")
      ) {
        throw new Error("Unexpected extraction directory");
      }
      fs.rmSync(target, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  it("ignores a late decoder failure from a retired nested entry", async (t) => {
    const entry = firstFile(view.entries);
    const loading = deferred();
    t.mock.method(archive, "load", () => loading.promise);
    const mkdir = t.mock.method(fs.promises, "mkdtemp");
    const open = t.mock.method(lumine.workspace, "open", () => {});
    const errors = t.mock.method(console, "error", () => {});
    const extraction = entry.openFile();
    view.entries[0].destroy();
    loading.reject(new Error("Old archive failed"));
    assert.equal(await extraction, false);
    assert.equal(mkdir.mock.callCount(), 0);
    assert.equal(open.mock.callCount(), 0);
    assert.equal(errors.mock.callCount(), 0);
    assert.equal(entry.destroyed, true);
  });

  it("rejects a name outside the extraction directory before opening a destination", async (t) => {
    const entry = firstFile(view.entries);
    t.mock.method(entry.entry, "getName", () => "../outside");
    const mkdir = t.mock.method(fs.promises, "mkdtemp");
    const pipe = t.mock.method(decoder, "pipeFile", () => {});
    const errors = t.mock.method(entry, "logError", () => {});

    assert.equal(await entry.openFile(), false);
    assert.equal(mkdir.mock.callCount(), 0);
    assert.equal(pipe.mock.callCount(), 0);
    assert.equal(errors.mock.callCount(), 1);
    assert.equal(errors.mock.calls.at(-1).arguments[1].message, "Invalid archive entry filename");
  });

  it("aborts an earlier extraction immediately even when replacement is later cancelled", async () => {
    const entry = firstFile(view.entries);
    const { entered, finish } = holdEntry();
    recordExtractionDirectory();
    const extraction = entry.openFile();
    const { signal } = await entered;
    const controller = new AbortController();
    const replacement = view.replaceArchive(
      path.join(__dirname, "../../spec", "fixtures", "multiple-entries.zip"),
      { signal: controller.signal },
    );
    assert.equal(signal.aborted, true);
    controller.abort();
    await assert.rejects(replacement, { name: "AbortError" });
    finish("old content");
    assert.equal(await extraction, false);
    assert.equal(entry.destroyed, false);
    assert.equal(fs.existsSync(directories[0]), false);
  });

  it("keeps unchanged rows and focus while invalidating the previous extraction", async (t) => {
    window.attachToDOM(lumine.workspace.getElement());
    const folder = view.entries[0];
    folder.element.classList.add("collapsed");
    const entry = firstFile(view.entries.slice(1));
    entry.select();
    const revision = view.getPaneItemRevision();
    const changed = t.mock.fn();
    const subscription = view.onDidChangeMetadata(changed);
    const open = t.mock.method(lumine.workspace, "open", () => {});
    const { entered, finish } = holdEntry();
    recordExtractionDirectory();
    const extraction = entry.openFile();
    const { signal } = await entered;
    try {
      assert.equal(await view.refresh(), true);
      assert.equal(signal.aborted, true);
      assert.equal(view.getPaneItemRevision(), revision + 1);
      assert.equal(changed.mock.callCount(), 1);
      assert.equal(view.entries[0], folder);
      assert.equal(folder.element.classList.contains("collapsed"), true);
      assert.equal(view.selectedFile, entry);
      assert.equal(document.activeElement, entry.element);
    } finally {
      subscription.dispose();
      finish("retired revision");
    }
    assert.equal(await extraction, false);
    assert.equal(open.mock.callCount(), 0);
    assert.equal(fs.existsSync(directories[0]), false);
  });

  it("rebuilds the tree when the same files change order", async (t) => {
    const [first, second] = view.entries;
    t.mock.method(view, "readArchiveEntries", async () => [second.entry, first.entry]);
    assert.equal(await view.refresh(), true);
    assert.equal(first.destroyed, true);
    assert.equal(view.entries[0].entry, second.entry);
  });

  for (const [description, retire] of [
    ["keeps a streaming file alive when its row leaves the window", false],
    ["aborts a streaming file outside the window when the listing is replaced", true],
  ])
    it(description, async (t) => {
      window.attachToDOM(lumine.workspace.getElement());
      const records = Array.from({ length: 600 }, (_, index) => ({
        getName: () => `entry-${index}.txt`,
        getPath: () => `entry-${index}.txt`,
        isDirectory: () => false,
      }));
      view.createTreeEntries(records);
      const entry = view.entries[1];
      const original = entry.element;
      const { entered, finish } = holdEntry();
      recordExtractionDirectory();
      const open = t.mock.method(lumine.workspace, "open", async () => ({}));
      const extraction = entry.openFile();
      const { signal } = await entered;
      try {
        view.element.scrollTop = view.element.scrollHeight;
        await conditionPromise(() => !original.isConnected);
        assert.equal(entry.destroyed, false);
        assert.equal(signal.aborted, false);
        if (retire) {
          view.createTreeEntries([]);
          assert.equal(entry.destroyed, true);
          assert.equal(signal.aborted, true);
        }
      } finally {
        finish("continued");
      }
      assert.equal(await extraction, !retire);
      assert.equal(open.mock.callCount(), retire ? 0 : 1);
      if (retire) assert.equal(fs.existsSync(directories[0]), false);
      else assert.equal(fs.readFileSync(open.mock.calls[0].arguments[0], "utf8"), "continued");
    });

  it("aborts a retired entry during streaming and removes the partial output", async (t) => {
    const entry = firstFile(view.entries);
    const { entered, finish } = holdEntry("first chunk");
    recordExtractionDirectory();
    const open = t.mock.method(lumine.workspace, "open", () => {});
    const errors = t.mock.method(console, "error", () => {});
    const extraction = entry.openFile();
    const { output, signal } = await entered;
    try {
      await conditionPromise(() => output.bytesWritten > 0);
      assert.equal(fs.readFileSync(output.path, "utf8"), "first chunk");
      entry.destroy();
      assert.equal(signal.aborted, true);
    } finally {
      finish("last chunk");
    }
    assert.equal(await extraction, false);
    assert.equal(open.mock.callCount(), 0);
    assert.equal(errors.mock.callCount(), 0);
    assert.equal(fs.existsSync(directories[0]), false);
  });

  it("opens extracted data beside the archive after focus returns to the main window", async (t) => {
    const workspace = lumine.workspace;
    window.attachToDOM(workspace.getElement());
    const pane = workspace.paneForItem(view);
    const auxiliary = await workspace.detachPane(pane);
    assert.equal(pane.getContainer().getWindow(), auxiliary);
    const entry = firstFile(view.entries);
    const { entered, finish } = holdEntry();
    recordExtractionDirectory();
    const open = t.mock.method(workspace, "open", async () => ({}));
    const extraction = entry.openFile();
    await entered;
    workspace.getMainWindow().getEditorContainer().getActivePane().activate();
    finish("extracted content");

    assert.equal(await extraction, true);
    const [extractedPath, options] = open.mock.calls.at(-1).arguments;
    assert.equal(options.pane, pane);
    assert.equal(fs.readFileSync(extractedPath, "utf8"), "extracted content");
  });

  it("cancels a streaming extraction when its pane changes windows", async () => {
    const workspace = lumine.workspace;
    window.attachToDOM(workspace.getElement());
    const pane = workspace.paneForItem(view);
    const entry = firstFile(view.entries);
    const { entered, finish } = holdEntry();
    recordExtractionDirectory();
    const extraction = entry.openFile();
    const { signal } = await entered;
    try {
      const auxiliary = await workspace.detachPane(pane);
      assert.equal(workspace.paneForItem(view), pane);
      assert.equal(pane.getContainer().getWindow(), auxiliary);
      assert.equal(signal.aborted, true);
    } finally {
      finish("cancelled content");
    }

    assert.equal(await extraction, false);
    assert.equal(fs.existsSync(directories[0]), false);
  });

  it("cancels an unfinished workspace open and removes its file when the archive leaves its pane", async (t) => {
    const workspace = lumine.workspace;
    const pane = workspace.paneForItem(view);
    const entry = firstFile(view.entries);
    writeEntry("cancelled content");
    recordExtractionDirectory();
    const opening = deferred();
    const open = t.mock.method(workspace, "open", () => opening.promise);
    const extraction = entry.openFile();
    try {
      await conditionPromise(
        () => open.mock.callCount() > 0,
        "archive extraction awaiting workspace open",
      );
      const [extractedPath, { signal }] = open.mock.calls.at(-1).arguments;
      assert.equal(fs.existsSync(extractedPath), true);
      pane.moveItemToPane(view, pane.splitRight());
      assert.equal(signal.aborted, true);
    } finally {
      opening.resolve();
    }

    assert.equal(await extraction, false);
    assert.equal(fs.existsSync(directories[0]), false);
  });

  it("keeps the extraction when the opened file replaces its pending archive", async () => {
    const workspace = lumine.workspace;
    const pane = workspace.paneForItem(view);
    const entry = firstFile(view.entries);
    const contents = "replacement content";
    pane.setPendingItem(view);
    writeEntry(contents);
    recordExtractionDirectory();
    try {
      assert.equal(await entry.openFile(), true);
      const opened = pane.getActiveItem();
      assert.equal(opened.getText(), contents);
      assert.equal(fs.readFileSync(opened.getPath(), "utf8"), contents);
      assert.ok(!pane.getItems().includes(view));
    } finally {
      for (const item of pane.getItems()) {
        if (
          item !== view &&
          directories.some((directory) => item.getPath?.()?.startsWith(directory))
        )
          await pane.destroyItem(item, true);
      }
    }
  });

  it("rejects direct actions on destroyed entries", async (t) => {
    const entry = firstFile(view.entries);
    const read = t.mock.method(decoder, "pipeFile", () => {});
    entry.destroy();
    assert.equal(await entry.openFile(), false);
    entry.select();
    assert.equal(read.mock.callCount(), 0);
    assert.notEqual(view.selectedFile, entry);
  });

  it("retargets descendant extraction and icon paths when the archive moves", () => {
    const entry = firstFile(view.entries);
    const nextPath = path.join(path.dirname(fixture), "renamed.tar");
    const directory = view.entries[0];
    directory.setArchivePath(nextPath);
    assert.equal(entry.archivePath, nextPath);
    assert.equal(entry.name.dataset.path, path.join(nextPath, entry.entry.getPath()));
    assert.equal(directory.entrySpan.dataset.path, path.join(nextPath, directory.entry.getPath()));
    directory.setArchivePath(fixture);
  });

  it("disposes a partially constructed directory and its completed children", (t) => {
    const make = (name, directory = false, children = []) => ({
      children,
      getName: () => name,
      getPath: () => name,
      isDirectory: () => directory,
    });
    const disposed = [];
    let count = 0;
    t.mock.method(lumine.icons, "applyTo", () => {
      if (++count === 3) throw new Error("Cannot construct third icon");
      const index = count;
      return { dispose: () => disposed.push(index) };
    });
    assert.throws(
      () =>
        new DirectoryView(
          view,
          0,
          fixture,
          make("folder", true, [make("one.txt"), make("two.txt")]),
        ),
      { message: "Cannot construct third icon" },
    );
    assert.deepEqual(disposed.sort(), [1, 2]);
  });
});
