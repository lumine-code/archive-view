const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pipeline } = require("node:stream/promises");

describe("archive entry lifetime", () => {
  let view, archive, decoder, FileView, DirectoryView, temp, directories;
  const fixture = path.join(__dirname, "fixtures", "nested.tar");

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
    spyOn(temp, "mkdir").and.callFake((_prefix, callback) => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lumine-archive-view-"));
      directories.push(directory);
      callback(null, directory);
    });
  }

  function writeEntry(contents) {
    return spyOn(decoder, "pipeFile").and.callFake((_path, _entry, output, { signal }) =>
      pipeline([Buffer.from(contents)], output, { signal }),
    );
  }

  function holdEntry(firstChunk) {
    const entered = deferred();
    const tail = deferred();
    spyOn(decoder, "pipeFile").and.callFake((_path, _entry, output, { signal }) =>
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

  beforeEach(async () => {
    jasmine.useRealClock();
    directories = [];
    await lumine.packages.activatePackage("archive-view");
    archive = require("../lib/archive");
    decoder = await archive.load();
    FileView = require("../lib/file-view");
    DirectoryView = require("../lib/directory-view");
    temp = require("@lumine-code/fs-temp");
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

  it("ignores a late decoder failure from a retired nested entry", async () => {
    const entry = firstFile(view.entries);
    const loading = deferred();
    spyOn(archive, "load").and.returnValue(loading.promise);
    const mkdir = spyOn(temp, "mkdir");
    const open = spyOn(lumine.workspace, "open");
    const errors = spyOn(console, "error");
    const extraction = entry.openFile();
    view.entries[0].destroy();
    loading.reject(new Error("Old archive failed"));
    expect(await extraction).toBe(false);
    expect(mkdir).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalled();
    expect(entry.destroyed).toBe(true);
  });

  it("rejects a name outside the extraction directory before opening a destination", async () => {
    const entry = firstFile(view.entries);
    spyOn(entry.entry, "getName").and.returnValue("../outside");
    const mkdir = spyOn(temp, "mkdir");
    const pipe = spyOn(decoder, "pipeFile");
    const errors = spyOn(entry, "logError");

    expect(await entry.openFile()).toBe(false);
    expect(mkdir).not.toHaveBeenCalled();
    expect(pipe).not.toHaveBeenCalled();
    expect(errors).toHaveBeenCalledTimes(1);
    expect(errors.calls.mostRecent().args[1].message).toBe("Invalid archive entry filename");
  });

  it("aborts an earlier extraction immediately even when replacement is later cancelled", async () => {
    const entry = firstFile(view.entries);
    const { entered, finish } = holdEntry();
    recordExtractionDirectory();
    const extraction = entry.openFile();
    const { signal } = await entered;
    const controller = new AbortController();
    const replacement = view.replaceArchive(
      path.join(__dirname, "fixtures", "multiple-entries.zip"),
      { signal: controller.signal },
    );
    expect(signal.aborted).toBe(true);
    controller.abort();
    await expectAsync(replacement).toBeRejectedWith(
      jasmine.objectContaining({ name: "AbortError" }),
    );
    finish("old content");
    expect(await extraction).toBe(false);
    expect(entry.destroyed).toBe(false);
    expect(fs.existsSync(directories[0])).toBe(false);
  });

  it("aborts a retired entry during streaming and removes the partial output", async () => {
    const entry = firstFile(view.entries);
    const { entered, finish } = holdEntry("first chunk");
    recordExtractionDirectory();
    const open = spyOn(lumine.workspace, "open");
    const errors = spyOn(console, "error");
    const extraction = entry.openFile();
    const { output, signal } = await entered;
    try {
      await conditionPromise(() => output.bytesWritten > 0);
      expect(fs.readFileSync(output.path, "utf8")).toBe("first chunk");
      entry.destroy();
      expect(signal.aborted).toBe(true);
    } finally {
      finish("last chunk");
    }
    expect(await extraction).toBe(false);
    expect(open).not.toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalled();
    expect(fs.existsSync(directories[0])).toBe(false);
  });

  it("opens extracted data beside the archive after focus returns to the main window", async () => {
    const workspace = lumine.workspace;
    jasmine.attachToDOM(workspace.getElement());
    const pane = workspace.paneForItem(view);
    const auxiliary = await workspace.detachPane(pane);
    expect(pane.getContainer().getWindow()).toBe(auxiliary);
    const entry = firstFile(view.entries);
    const { entered, finish } = holdEntry();
    recordExtractionDirectory();
    const open = spyOn(workspace, "open").and.resolveTo({});
    const extraction = entry.openFile();
    await entered;
    workspace.getMainWindow().getEditorContainer().getActivePane().activate();
    finish("extracted content");

    expect(await extraction).toBe(true);
    const [extractedPath, options] = open.calls.mostRecent().args;
    expect(options.pane).toBe(pane);
    expect(fs.readFileSync(extractedPath, "utf8")).toBe("extracted content");
  });

  it("cancels a streaming extraction when its pane changes windows", async () => {
    const workspace = lumine.workspace;
    jasmine.attachToDOM(workspace.getElement());
    const pane = workspace.paneForItem(view);
    const entry = firstFile(view.entries);
    const { entered, finish } = holdEntry();
    recordExtractionDirectory();
    const extraction = entry.openFile();
    const { signal } = await entered;
    try {
      const auxiliary = await workspace.detachPane(pane);
      expect(workspace.paneForItem(view)).toBe(pane);
      expect(pane.getContainer().getWindow()).toBe(auxiliary);
      expect(signal.aborted).toBe(true);
    } finally {
      finish("cancelled content");
    }

    expect(await extraction).toBe(false);
    expect(fs.existsSync(directories[0])).toBe(false);
  });

  it("cancels an unfinished workspace open and removes its file when the archive leaves its pane", async () => {
    const workspace = lumine.workspace;
    const pane = workspace.paneForItem(view);
    const entry = firstFile(view.entries);
    writeEntry("cancelled content");
    recordExtractionDirectory();
    const opening = deferred();
    const open = spyOn(workspace, "open").and.returnValue(opening.promise);
    const extraction = entry.openFile();
    try {
      await conditionPromise(() => open.calls.any(), "archive extraction awaiting workspace open");
      const [extractedPath, { signal }] = open.calls.mostRecent().args;
      expect(fs.existsSync(extractedPath)).toBe(true);
      pane.moveItemToPane(view, pane.splitRight());
      expect(signal.aborted).toBe(true);
    } finally {
      opening.resolve();
    }

    expect(await extraction).toBe(false);
    expect(fs.existsSync(directories[0])).toBe(false);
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
      expect(await entry.openFile()).toBe(true);
      const opened = pane.getActiveItem();
      expect(opened.getText()).toBe(contents);
      expect(fs.readFileSync(opened.getPath(), "utf8")).toBe(contents);
      expect(pane.getItems()).not.toContain(view);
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

  it("rejects direct actions on destroyed entries", async () => {
    const entry = firstFile(view.entries);
    const read = spyOn(decoder, "pipeFile");
    entry.destroy();
    expect(await entry.openFile()).toBe(false);
    entry.select();
    expect(read).not.toHaveBeenCalled();
    expect(view.selectedFile).not.toBe(entry);
  });

  it("retargets descendant extraction and icon paths when the archive moves", async () => {
    const entry = firstFile(view.entries);
    const nextPath = path.join(path.dirname(fixture), "renamed.tar");
    const directory = view.entries[0];
    directory.setArchivePath(nextPath);
    expect(entry.archivePath).toBe(nextPath);
    expect(entry.name.dataset.path).toBe(path.join(nextPath, entry.entry.getPath()));
    expect(directory.entrySpan.dataset.path).toBe(path.join(nextPath, directory.entry.getPath()));
    directory.setArchivePath(fixture);
  });

  it("disposes a partially constructed directory and its completed children", () => {
    const make = (name, directory = false, children = []) => ({
      children,
      getName: () => name,
      getPath: () => name,
      isDirectory: () => directory,
    });
    const disposed = [];
    let count = 0;
    spyOn(lumine.icons, "applyTo").and.callFake(() => {
      if (++count === 3) throw new Error("Cannot construct third icon");
      const index = count;
      return { dispose: () => disposed.push(index) };
    });
    expect(
      () =>
        new DirectoryView(
          view,
          0,
          fixture,
          make("folder", true, [make("one.txt"), make("two.txt")]),
        ),
    ).toThrowError("Cannot construct third icon");
    expect(disposed.sort()).toEqual([1, 2]);
  });
});
