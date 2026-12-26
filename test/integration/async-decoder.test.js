const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

describe("archive decoder loading", () => {
  let archive, ArchiveEditorView, view;
  const fixture = path.join(__dirname, "../../spec", "fixtures", "nested.tar");

  function deferred() {
    let resolve, reject;
    const promise = new Promise((yes, no) => {
      resolve = yes;
      reject = no;
    });
    return { promise, resolve, reject };
  }

  beforeEach(async () => {
    await lumine.packages.activatePackage("archive-view");
    archive = require("../../lib/archive");
    ArchiveEditorView = require("../../lib/archive-editor-view");
  });

  afterEach(async () => {
    view?.destroy();
    view = null;
    await lumine.packages.deactivatePackage("archive-view");
    await lumine.fileWatchClient.settlePendingTeardown();
  });

  it("shares the native import and the CommonJS decoder identity", async () => {
    const first = archive.load();
    const second = archive.load();
    assert.equal(second, first);
    assert.equal(await first, require("@lumine-code/ls-archive"));
  });

  it("does not start listing when a view closes during decoder loading", async (t) => {
    const pending = deferred();
    const decoder = { list: t.mock.fn() };
    const loading = t.mock.method(archive, "load", () => pending.promise);
    view = new ArchiveEditorView(fixture);
    await conditionPromise(() => loading.mock.callCount() > 0);
    view.destroy();
    pending.resolve(decoder);
    await pending.promise;
    await flushMicrotasks();
    assert.equal(decoder.list.mock.callCount(), 0);
  });

  it("uses the delayed indicator until the latest listing completes, including an empty archive", async (t) => {
    const callbacks = [];
    t.mock.method(archive, "list", (_file, _options, done) => callbacks.push(done));
    view = new ArchiveEditorView(fixture);
    const { loadingMessage, errorMessage, tree } = view.refs;
    assert.ok(loadingMessage.classList.contains("loading-indicator"));
    assert.equal(loadingMessage.style.display, "");
    const first = view.currentRequest;
    const latest = view.refresh();
    assert.equal(first.controller.signal.aborted, true);
    assert.equal(view.refs.loadingMessage, loadingMessage);
    callbacks[1](null, []);
    assert.equal(await latest, true);
    assert.equal(loadingMessage.style.display, "none");
    assert.equal(tree.style.display, "");
    callbacks[0](new Error("retired listing"));
    await flushMicrotasks();
    assert.equal(errorMessage.style.display, "none");
    assert.equal(view.loaded, true);
  });

  it("shows a decoder failure and allows a later refresh to retry", async (t) => {
    const actualLoad = archive.load.bind(archive);
    const responses = [Promise.reject(new Error("Cannot load archive decoder")), actualLoad()];
    t.mock.method(archive, "load", () => responses.shift());
    view = new ArchiveEditorView(fixture);
    await conditionPromise(() => view.currentRequest === null);
    assert.equal(view.loaded, false);
    assert.ok(view.refs.errorMessage.textContent.includes("Cannot load archive decoder"));
    assert.equal(view.refs.loadingMessage.style.display, "none");
    assert.equal(view.refs.errorMessage.style.display, "");
    assert.equal(await view.refresh(), true);
    assert.equal(view.refs.errorMessage.style.display, "none");
    assert.ok(view.entries.length > 0);
  });

  it("does not read an entry retired while its decoder is loading", async (t) => {
    view = await lumine.workspace.open(fixture);
    await conditionPromise(() => view.loaded);
    const firstFile = (entries) => {
      for (const entry of entries) {
        if (!entry.entries) return entry;
        const file = firstFile(entry.entries);
        if (file) return file;
      }
    };
    const entry = firstFile(view.entries);
    const pending = deferred();
    const decoder = { pipeFile: t.mock.fn() };
    const load = t.mock.method(archive, "load", () => pending.promise);
    const errors = t.mock.method(console, "error", () => {});
    const extraction = entry.openFile();
    assert.equal(load.mock.callCount(), 1);
    entry.destroy();
    pending.resolve(decoder);
    assert.equal(await extraction, false);
    assert.equal(decoder.pipeFile.mock.callCount(), 0);
    assert.equal(errors.mock.callCount(), 0);
  });
});
