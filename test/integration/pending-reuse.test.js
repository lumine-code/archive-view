const { mock, describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("Archive pending item reuse", () => {
  let mocks;
  let workspace, pane, archive, ArchiveEditorView, view, directory;
  let firstPath, secondPath, thirdPath, zipPath, watchers, watchBehavior;

  function deferred() {
    const gate = Promise.withResolvers();
    // A staged observation can be disposed before its owner starts awaiting it.
    gate.promise.catch(() => {});
    return gate;
  }

  function fileEntry(name) {
    return {
      path: name,
      getName: () => name,
      getPath: () => name,
      isDirectory: () => false,
    };
  }

  function watch(filePath) {
    if (watchBehavior?.path === filePath && watchBehavior.error) throw watchBehavior.error;
    const { Disposable } = require("lumine");
    const readyGate = watchBehavior?.path === filePath ? watchBehavior.readyGate : null;
    const closed = deferred();
    const changes = new Set();
    const invalidations = new Set();
    const errors = new Set();
    const handle = {
      path: filePath,
      ready: readyGate?.promise || Promise.resolve(),
      closed: closed.promise,
      isDisposed: false,
      onDidChange(callback) {
        changes.add(callback);
        return new Disposable(() => changes.delete(callback));
      },
      onDidInvalidate(callback) {
        invalidations.add(callback);
        return new Disposable(() => invalidations.delete(callback));
      },
      onDidError(callback) {
        errors.add(callback);
        return new Disposable(() => errors.delete(callback));
      },
      change() {
        for (const callback of [...changes]) callback([{ action: "updated", path: filePath }]);
      },
      invalidate() {
        for (const callback of [...invalidations])
          callback({ path: filePath, reason: "recovered" });
      },
      dispose: mock.fn(() => {
        handle.isDisposed = true;
        const error = new Error("Observation was disposed");
        error.name = "AbortError";
        readyGate?.reject(error);
        closed.resolve();
      }),
    };
    watchers.push(handle);
    return handle;
  }

  beforeEach(async (t) => {
    mocks = t.mock;

    workspace = lumine.workspace;
    lumine.config.set("core.allowPendingPaneItems", true);
    lumine.config.set("core.closeDeletedFileTabs", false);
    watchers = [];
    watchBehavior = null;
    t.mock.method(lumine.fileWatchClient, "watchFile", watch);
    await lumine.packages.activatePackage("archive-view");
    // Activation can swap the package's module generation between specs.
    ArchiveEditorView = require("../../lib/archive-editor-view");
    archive = require("../../lib/archive");
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "archive-pending-reuse-"));
    firstPath = path.join(__dirname, "../../spec", "fixtures", "nested.tar");
    secondPath = path.join(directory, "nested2.tar");
    thirdPath = path.join(directory, "nested3.tar");
    zipPath = path.join(directory, "different.zip");
    fs.copyFileSync(firstPath, secondPath);
    fs.copyFileSync(firstPath, thirdPath);
    fs.copyFileSync(
      path.join(__dirname, "../../spec", "fixtures", "multiple-entries.zip"),
      zipPath,
    );
    view = await workspace.open(firstPath, { pending: true });
    pane = workspace.paneForItem(view);
    await view.refresh();
    await conditionPromise(() => view.entries.length > 0);
  });

  afterEach(async () => {
    for (const item of workspace.getPaneItems()) {
      if (item instanceof ArchiveEditorView && !item.destroyed) item.destroy();
    }
    await Promise.all(
      watchers.filter((handle) => handle.isDisposed).map((handle) => handle.closed),
    );
    for (const filePath of [secondPath, thirdPath, zipPath]) {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    }
    if (directory) fs.rmdirSync(directory);
  });

  function controlListings() {
    const listings = [];
    mocks.method(archive, "list", (filePath, options, callback) => {
      listings.push({ filePath, options, callback });
    });
    return listings;
  }

  async function startOpen(filePath, listings, options = {}) {
    const result = workspace.open(filePath, { pending: true, pane, ...options });
    const outcome = result.then(
      (item) => ({ item }),
      (error) => ({ error }),
    );
    await conditionPromise(() => listings.some((listing) => listing.filePath === filePath));
    return {
      result,
      outcome,
      listing: listings.findLast((listing) => listing.filePath === filePath),
    };
  }

  function snapshot() {
    return {
      path: view.getPath(),
      uri: view.getURI(),
      title: view.getTitle(),
      summary: view.getSummary(),
      state: view.getFileState(),
      file: view.file,
      entries: [...view.entries],
      contents: view.refs.tree.innerHTML,
      selection: view.selectedFile,
      scrollTop: view.element.scrollTop,
    };
  }

  function expectUnchanged(previous) {
    assert.equal(view.getPath(), previous.path);
    assert.equal(view.getURI(), previous.uri);
    assert.equal(view.getTitle(), previous.title);
    assert.equal(view.getSummary(), previous.summary);
    assert.equal(view.getFileState(), previous.state);
    assert.equal(view.file, previous.file);
    assert.deepEqual(view.entries, previous.entries);
    assert.equal(view.refs.tree.innerHTML, previous.contents);
    assert.equal(view.selectedFile, previous.selection);
    assert.equal(view.element.scrollTop, previous.scrollTop);
    assert.equal(previous.file.isDisposed, false);
    assert.ok(!view.destroyed);
  }

  function showOtherTab() {
    const other = { element: document.createElement("div"), getTitle: () => "Another tab" };
    other.element.tabIndex = -1;
    pane.clearPendingItem();
    pane.activateItem(other);
    other.element.focus();
    return other;
  }

  it("returns focus to the selected file without scrolling away from a wide list", async () => {
    window.attachToDOM(workspace.getElement());
    workspace.getElement().style.cssText = "position:fixed;left:0;top:0;width:600px;height:340px";
    const rows = Array.from({ length: 200 }, (_, i) => fileEntry(`file-${i}.txt`));
    rows.push(fileEntry("long-name-".repeat(30) + ".txt"));
    view.createTreeEntries(rows);
    const root = lumine.views.getView(view);
    assert.equal(root.hasAttribute("data-retain-pane-layout"), true);
    assert.equal(root.hasAttribute("tabindex"), false);
    const file = view.entries[150];
    file.select();
    const { element } = view;
    element.scrollTop = 500;
    element.scrollLeft = 80;
    const width = element.scrollWidth;
    assert.ok(width > element.clientWidth);
    const other = showOtherTab();
    await new Promise(requestAnimationFrame);
    root.focus();
    assert.equal(document.activeElement, other.element);
    assert.equal(element.checkVisibility(), false);
    pane.activateItem(view);
    root.focus();
    assert.equal(document.activeElement, file.element);
    assert.equal(element.scrollHeight > element.clientHeight, true);
    assert.equal(element.scrollTop, 500);
    assert.equal(element.scrollLeft, 80);
    assert.equal(element.scrollWidth, width);
    await lumine.commands.dispatch(file.element, "core:move-down");
    assert.equal(view.selectedFile, view.entries[151]);
    assert.equal(document.activeElement, view.selectedFile.element);
    assert.ok(element.scrollTop > 500);
  });

  for (const retain of [true, false]) {
    it(`resets both scroll axes after a hidden replacement with layout retention ${retain ? "enabled" : "disabled"}`, async () => {
      window.attachToDOM(workspace.getElement());
      const root = lumine.views.getView(view);
      if (!retain) root.removeAttribute("data-retain-pane-layout");
      view.refs.tree.style.minHeight = "2000px";
      view.refs.tree.style.minWidth = "4000px";
      await lumine.commands.dispatch(view.element, "core:move-down");
      const old = view.selectedFile;
      view.element.scrollTop = 120;
      view.element.scrollLeft = 80;
      assert.equal(view.element.scrollTop, 120);
      assert.equal(view.element.scrollLeft, 80);
      const other = showOtherTab();
      await new Promise(requestAnimationFrame);
      assert.equal(await view.replaceArchive(secondPath), true);
      assert.equal(document.activeElement, other.element);
      assert.equal(view.selectedFile, null);
      assert.equal(old.destroyed, true);
      assert.equal(lumine.views.getView(view), root);
      pane.activateItem(view);
      root.focus();
      assert.equal(document.activeElement, view.element);
      assert.equal(view.element.scrollTop, 0);
      assert.equal(view.element.scrollLeft, 0);
      assert.equal(view.getPath(), secondPath);
    });
  }

  it("reuses the outer view and tree while committing the new archive's metadata and entries", async (t) => {
    window.attachToDOM(lumine.views.getView(workspace));
    const element = view.element;
    const tree = view.refs.tree;
    const oldEntries = [...view.entries];
    const oldFile = view.file;
    const changes = [];
    const paths = [];
    const titles = [];
    const opened = t.mock.fn();
    const subscription = workspace.onDidChangePaneItemURI((event) => changes.push(event));
    const openedSubscription = workspace.onDidOpen(opened);
    const pathSubscription = view.onDidChangePath((filePath) => paths.push(filePath));
    const titleSubscription = view.onDidChangeTitle(() => titles.push(view.getTitle()));
    lumine.commands.dispatch(element, "core:move-down");
    assert.notEqual(view.selectedFile, null);
    tree.style.minHeight = "1200px";
    element.style.height = "100px";
    element.scrollTop = 75;
    assert.ok(element.scrollTop > 0);

    const reused = await workspace.open(zipPath, { pending: true, pane });

    assert.ok(reused === view, "the preview keeps its outer view");
    assert.ok(view.element === element, "the preview keeps its host element");
    assert.ok(view.refs.tree === tree, "the preview keeps the tree");
    assert.notDeepEqual(view.entries, oldEntries);
    assert.equal(
      oldEntries.every((entry) => entry.element.parentNode === null),
      true,
    );
    assert.equal(view.getPath(), zipPath);
    assert.equal(view.getURI(), zipPath);
    assert.equal(view.getTitle(), "different.zip");
    assert.equal(view.getFileState(), "unmodified");
    assert.equal(view.getSummary(), "704 bytes with 4 files and 1 folder");
    assert.equal(view.selectedFile, null);
    assert.equal(tree.querySelector(".selected"), null);
    assert.equal(element.scrollTop, 0);
    assert.equal(view.file.path, zipPath);
    assert.notEqual(view.file, oldFile);
    await oldFile.closed;
    assert.equal(oldFile.isDisposed, true);
    assert.ok(pane.getPendingItem() === view, "the replacement remains pending");
    assert.deepEqual(paths, [zipPath]);
    assert.deepEqual(titles, ["different.zip"]);
    assert.equal(changes.length, 1);
    assert.ok(changes[0].item === view && changes[0].pane === pane, "URI change owner");
    assert.equal(changes[0].oldURI, firstPath);
    assert.equal(changes[0].newURI, zipPath);
    assert.ok(
      opened.mock.calls.some(
        ({ arguments: [event] }) =>
          event.uri === zipPath &&
          event.pane === pane &&
          event.item === view &&
          event.index === pane.getItems().indexOf(view),
      ),
      "the open event identifies the reused tab",
    );
    subscription.dispose();
    openedSubscription.dispose();
    pathSubscription.dispose();
    titleSubscription.dispose();
    const open = t.mock.method(workspace, "open", async () => undefined);
    await workspace.reopenItem();
    assert.equal(open.mock.callCount(), 1);
    assert.equal(open.mock.calls[0].arguments[0], firstPath);
  });

  it("allows the previous archive URI to be reopened from closed-item history", async () => {
    await workspace.open(zipPath, { pending: true, pane });
    const reopened = await workspace.reopenItem();
    assert.ok(reopened !== view, "reopening the old URI must not reuse the new preview");
    assert.equal(reopened instanceof ArchiveEditorView, true);
    assert.equal(reopened.getPath(), firstPath);
    await reopened.refresh();
    assert.equal(reopened.element.querySelectorAll(".file").length, 3);
  });

  it("publishes the new binding before path and metadata listeners reopen a reused archive", async () => {
    const observed = [];
    const inspect = (event) => {
      observed.push({
        event,
        previous: workspace.getPaneItemForURI(firstPath),
        next: workspace.getPaneItemForURI(zipPath),
        summary: view.getSummary(),
      });
    };
    const pathChange = view.onDidChangePath(() => inspect("path"));
    const metadata = view.onDidChangeMetadata(() => inspect("metadata"));
    try {
      assert.equal(await workspace.open(zipPath, { pending: true, pane }), view);
      assert.deepEqual(
        observed.map(({ event }) => event),
        ["path", "metadata"],
      );
      for (const result of observed) {
        assert.equal(result.previous, undefined);
        assert.equal(result.next, view);
        assert.equal(result.summary, view.getSummary());
      }
    } finally {
      pathChange.dispose();
      metadata.dispose();
    }
  });

  it("does not publish an obsolete path after a URI listener relocates the archive again", async () => {
    const paths = [];
    const changes = view.onDidChangePath((value) => paths.push(value));
    const next = view.onDidChangeURI(({ newURI }) => {
      if (newURI === secondPath) view.setPath(thirdPath);
    });
    try {
      view.setPath(secondPath);
      assert.deepEqual(paths, [thirdPath]);
      assert.equal(workspace.getPaneItemForURI(firstPath), undefined);
      assert.equal(workspace.getPaneItemForURI(secondPath), undefined);
      assert.equal(workspace.getPaneItemForURI(thirdPath), view);
      await conditionPromise(() => !view.currentRequest);
    } finally {
      next.dispose();
      changes.dispose();
    }
  });

  it("keeps the old document visible until the staged watcher and listing are both ready", async () => {
    const listings = controlListings();
    const previous = snapshot();
    const readyGate = deferred();
    watchBehavior = { path: secondPath, readyGate };
    const opened = workspace.open(secondPath, { pending: true, pane });
    const outcome = opened.then(
      (item) => ({ item }),
      (error) => ({ error }),
    );
    await conditionPromise(() => watchers.some((handle) => handle.path === secondPath));
    const preparedListing = listings.find((listing) => listing.filePath === secondPath);
    preparedListing?.callback(null, [fileEntry("new.txt")]);
    await flushMicrotasks();
    expectUnchanged(previous);
    readyGate.resolve();
    if (!preparedListing) {
      await conditionPromise(() => listings.some((listing) => listing.filePath === secondPath));
      listings
        .find((listing) => listing.filePath === secondPath)
        .callback(null, [fileEntry("new.txt")]);
    }
    assert.equal((await outcome).item, view);
    assert.equal(view.getPath(), secondPath);
    assert.equal(view.refs.tree.textContent, "new.txt");
    assert.ok(view.getSummary().includes("1 file and 0 folders"));
  });

  it("lets C win over B while retaining the same preview when B completes late", async () => {
    const listings = controlListings();
    const element = view.element;
    const tree = view.refs.tree;
    const b = await startOpen(secondPath, listings);
    const c = await startOpen(thirdPath, listings);
    c.listing.callback(null, [fileEntry("current.txt")]);
    assert.equal((await c.outcome).item, view);
    b.listing.callback(null, [fileEntry("stale.txt")]);
    assert.equal((await b.outcome).item, undefined);
    assert.equal(view.getPath(), thirdPath);
    assert.equal(view.element, element);
    assert.equal(view.refs.tree, tree);
    assert.equal(tree.textContent, "current.txt");
    assert.equal(
      watchers.filter((handle) => handle.path === secondPath).every((handle) => handle.isDisposed),
      true,
    );
    assert.equal(pane.getPendingItem(), view);
  });

  it("does not let an older same-path refresh overwrite a newer completed refresh", async () => {
    const listings = controlListings();
    const older = view.refresh();
    const newer = view.refresh();
    await conditionPromise(() => listings.length === 2);
    listings[1].callback(null, [fileEntry("current.txt")]);
    assert.equal(await newer, true);
    listings[0].callback(null, [fileEntry("stale.txt")]);
    assert.equal(await older, false);
    assert.equal(view.refs.tree.textContent, "current.txt");
    assert.equal(view.getPath(), firstPath);
  });

  it("keeps an old watcher refresh from superseding an explicit replacement", async () => {
    const listings = controlListings();
    const oldFile = view.file;
    const replacement = await startOpen(secondPath, listings);
    oldFile.change();
    oldFile.invalidate();
    await flushMicrotasks();
    assert.equal(listings.filter((listing) => listing.filePath === firstPath).length, 0);
    replacement.listing.callback(null, [fileEntry("new.txt")]);
    assert.equal((await replacement.outcome).item, view);
    assert.equal(view.getPath(), secondPath);
    assert.equal(view.refs.tree.textContent, "new.txt");
  });

  it("retries the staged listing when the replacement archive changes before commit", async () => {
    const previous = snapshot();
    const listings = controlListings();
    const replacement = await startOpen(secondPath, listings);
    watchers.find((handle) => handle.path === secondPath).change();
    replacement.listing.callback(null, [fileEntry("outdated.txt")]);
    await conditionPromise(
      () => listings.filter((listing) => listing.filePath === secondPath).length === 2,
    );
    expectUnchanged(previous);
    listings
      .findLast((listing) => listing.filePath === secondPath)
      .callback(null, [fileEntry("updated.txt")]);
    assert.equal((await replacement.outcome).item, view);
    assert.equal(view.refs.tree.textContent, "updated.txt");
    assert.equal(view.getPath(), secondPath);
  });

  it("retains the previous tree, watcher, selection and metadata when listing fails", async () => {
    lumine.commands.dispatch(view.element, "core:move-down");
    const previous = snapshot();
    const listings = controlListings();
    const replacement = await startOpen(secondPath, listings);
    replacement.listing.callback(new Error("Archive is corrupt"));
    assert.ok((await replacement.outcome).error.message.includes("Archive is corrupt"));
    expectUnchanged(previous);
    assert.equal(pane.getPendingItem(), view);
    assert.equal(
      watchers.filter((handle) => handle.path === secondPath).every((handle) => handle.isDisposed),
      true,
    );
    // A failed listing did not replace the preview. Reopen must not retry it.
    const open = mocks.method(workspace, "open", async () => undefined);
    await workspace.reopenItem();
    assert.equal(open.mock.callCount(), 0);
  });

  it("retains the previous archive when the requested file is missing", async () => {
    const previous = snapshot();
    const result = await workspace
      .open(path.join(directory, "missing.tar"), { pending: true, pane })
      .catch((error) => error);
    assert.equal(result instanceof Error, true);
    expectUnchanged(previous);
  });

  it("retains the previous archive when creating its replacement watcher fails", async () => {
    const previous = snapshot();
    watchBehavior = { path: secondPath, error: new Error("Watcher creation failed") };
    const result = await workspace
      .open(secondPath, { pending: true, pane })
      .catch((error) => error);
    assert.ok(result.message.includes("Watcher creation failed"));
    expectUnchanged(previous);
  });

  it("releases a rejected staged watcher and preserves the current archive", async () => {
    const previous = snapshot();
    const readyGate = deferred();
    watchBehavior = { path: secondPath, readyGate };
    const result = workspace.open(secondPath, { pending: true, pane }).catch((error) => error);
    await conditionPromise(() => watchers.some((handle) => handle.path === secondPath));
    readyGate.reject(new Error("Watcher could not become ready"));
    assert.ok((await result).message.includes("Watcher could not become ready"));
    expectUnchanged(previous);
    const stagedFile = watchers.find((handle) => handle.path === secondPath);
    await stagedFile.closed;
    assert.equal(stagedFile.isDisposed, true);
  });

  it("cleans staged entries when constructing a later entry fails", async (t) => {
    const previous = snapshot();
    const listings = controlListings();
    const applyTo = lumine.icons.applyTo.bind(lumine.icons);
    const iconDisposed = t.mock.fn();
    let stagedIcons = 0;
    t.mock.method(lumine.icons, "applyTo", (element, target, options) => {
      if (target.context === "archive-view" && target.path.startsWith(secondPath)) {
        if (++stagedIcons === 2) throw new Error("Cannot construct the next icon");
        return { dispose: iconDisposed };
      }
      return applyTo(element, target, options);
    });
    const replacement = await startOpen(secondPath, listings);
    replacement.listing.callback(null, [fileEntry("prepared.txt"), fileEntry("broken.txt")]);
    assert.ok((await replacement.outcome).error.message.includes("Cannot construct the next icon"));
    assert.equal(iconDisposed.mock.callCount(), 1);
    expectUnchanged(previous);
    assert.equal(
      watchers.filter((handle) => handle.path === secondPath).every((handle) => handle.isDisposed),
      true,
    );
  });

  it("rejects direct cancellation and ignores the cancelled listing", async () => {
    const previous = snapshot();
    const listings = controlListings();
    const controller = new AbortController();
    const result = view
      .replaceArchive(secondPath, { signal: controller.signal })
      .catch((error) => error);
    await conditionPromise(() => listings.some((listing) => listing.filePath === secondPath));
    controller.abort();
    assert.equal((await result).name, "AbortError");
    listings
      .find((listing) => listing.filePath === secondPath)
      .callback(null, [fileEntry("stale.txt")]);
    expectUnchanged(previous);
  });

  it("rejects an already-cancelled replacement before creating resources", async () => {
    const listings = controlListings();
    const previous = snapshot();
    const observationCount = watchers.length;
    const controller = new AbortController();
    controller.abort();
    const result = await view
      .replaceArchive(secondPath, { signal: controller.signal })
      .catch((error) => error);
    assert.equal(result.name, "AbortError");
    assert.equal(listings.length, 0);
    assert.equal(watchers.length, observationCount);
    expectUnchanged(previous);
  });

  for (const action of ["promotion", "move", "close", "destruction"]) {
    it(`cancels replacement on ${action} and ignores its late listing`, async () => {
      const listings = controlListings();
      const replacement = await startOpen(secondPath, listings);
      if (action === "promotion") {
        assert.equal(await workspace.open(firstPath, { pane }), view);
      } else if (action === "move") {
        pane.moveItemToPane(view, pane.splitRight());
      } else if (action === "close") {
        await pane.destroyItem(view);
      } else {
        view.destroy();
      }
      assert.equal((await replacement.outcome).item, undefined);
      replacement.listing.callback(null, [fileEntry("stale.txt")]);
      if (action === "promotion" || action === "move") {
        assert.equal(view.getPath(), firstPath);
        assert.ok(!view.refs.tree.textContent.includes("stale.txt"));
        assert.ok(!view.destroyed);
      } else {
        assert.equal(view.destroyed, true);
        assert.ok(!workspace.getPaneItems().includes(view));
      }
      assert.equal(
        watchers
          .filter((handle) => handle.path === secondPath)
          .every((handle) => handle.isDisposed),
        true,
      );
    });
  }

  it("does not reuse when opening a permanent archive or a split", async () => {
    const splitItem = await workspace.open(secondPath, { pending: true, pane, split: "right" });
    assert.notEqual(splitItem, view);
    assert.notEqual(workspace.paneForItem(splitItem), pane);
    assert.equal(view.getPath(), firstPath);
    const permanentItem = await workspace.open(zipPath, { pane });
    assert.notEqual(permanentItem, view);
    assert.equal(permanentItem instanceof ArchiveEditorView, true);
    assert.equal(pane.getPendingItem(), null);
  });

  it("constructs a separate item for a background archive addition", async () => {
    const background = await workspace.open(secondPath, {
      pending: true,
      pane,
      activateItem: false,
    });
    assert.notEqual(background, view);
    assert.equal(background instanceof ArchiveEditorView, true);
    assert.equal(background.getPath(), secondPath);
  });

  it("declines replacing a non-archive item and a view in a file operation", async () => {
    view.fileOperationDepth++;
    assert.equal(view.canReplaceArchive(), false);
    assert.equal(await view.replaceArchive(secondPath), false);
    view.fileOperationDepth--;
    assert.equal(view.canReplaceArchive(), true);
    const textEditor = await workspace.open(undefined, { pane, pending: true });
    const archiveItem = await workspace.open(secondPath, { pane, pending: true });
    assert.notEqual(archiveItem, textEditor);
    assert.equal(archiveItem instanceof ArchiveEditorView, true);
  });

  it("keeps the old archive if the target disappears while constructing its tree", async (t) => {
    const previous = snapshot();
    t.mock.method(archive, "list", (_path, _options, callback) =>
      callback(null, [fileEntry("new.txt")]),
    );
    const apply = lumine.icons.applyTo.bind(lumine.icons);
    let deleted = false;
    t.mock.method(lumine.icons, "applyTo", (element, target, options) => {
      const binding = apply(element, target, options);
      if (!deleted && target.path.startsWith(secondPath + path.sep)) {
        deleted = true;
        fs.unlinkSync(secondPath);
      }
      return binding;
    });
    const error = await workspace
      .open(secondPath, { pending: true, pane })
      .catch((failure) => failure);
    assert.equal(error.code, "ENOENT");
    assert.equal(deleted, true);
    expectUnchanged(previous);
    assert.equal(
      watchers.filter((handle) => handle.path === secondPath).every((handle) => handle.isDisposed),
      true,
    );
  });

  it("retries a revision changed during tree construction before publishing it", async (t) => {
    let readCount = 0;
    t.mock.method(archive, "list", (_path, _options, callback) =>
      callback(null, [fileEntry(`read-${++readCount}.txt`)]),
    );
    const apply = lumine.icons.applyTo.bind(lumine.icons);
    let changed = false;
    t.mock.method(lumine.icons, "applyTo", (element, target, options) => {
      const binding = apply(element, target, options);
      if (!changed && target.path.startsWith(secondPath + path.sep)) {
        changed = true;
        fs.appendFileSync(secondPath, Buffer.alloc(1024));
      }
      return binding;
    });
    assert.equal(await workspace.open(secondPath, { pending: true, pane }), view);
    assert.equal(readCount, 2);
    assert.ok(view.refs.tree.textContent.includes("read-2.txt"));
    assert.ok(!view.refs.tree.textContent.includes("read-1.txt"));
    assert.equal(view.getSummary(), "7 KB with 1 file and 0 folders");
  });

  it("leaves remote archive URIs to the remaining openers", async (t) => {
    const remoteURI = "https://archive.example/document.zip";
    const remote = {
      getURI: () => remoteURI,
      element: document.createElement("div"),
      canCopy: () => false,
    };
    const replace = t.mock.method(view, "replaceArchive");
    const registration = workspace.addOpener((uri) => (uri === remoteURI ? remote : undefined));
    try {
      assert.equal(await workspace.open(remoteURI, { pending: true, pane }), remote);
      assert.equal(replace.mock.callCount(), 0);
    } finally {
      registration.dispose();
    }
  });
});
