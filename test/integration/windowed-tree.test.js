const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

function file(name) {
  return { type: "File", getName: () => name, getPath: () => name, isDirectory: () => false };
}

function folder(name, children) {
  return { ...file(name), type: "Directory", children, isDirectory: () => true };
}

function rows(count = 500) {
  return Array.from({ length: count }, (_, i) =>
    file(i === count - 1 ? "Łódź  1234-".repeat(35) + ".txt" : `f${i}.txt`),
  );
}

describe("large archive listings", () => {
  let Archive, ArchiveRows, fixture, views;
  beforeEach(async () => {
    const pack = await lumine.packages.activatePackage("archive-view");
    Archive = require(path.join(pack.path, "lib/archive-editor-view"));
    ArchiveRows = require(path.join(pack.path, "lib/archive-rows"));
    fixture = path.join(pack.path, "spec", "fixtures", "nested.tar");
    views = [];
    window.attachToDOM(lumine.workspace.getElement());
    lumine.workspace.getElement().style.cssText =
      "position:fixed;top:0;left:0;width:640px;height:340px";
  });
  afterEach(async () => {
    for (const view of views) view.destroy();
    await lumine.workspace.discardEditorWindows();
    await lumine.packages.deactivatePackage("archive-view");
    await lumine.fileWatchClient.settlePendingTeardown();
  });

  function open(entries) {
    const view = new Archive(fixture, { entries });
    views.push(view);
    lumine.workspace.getActivePane().activateItem(view);
    return view;
  }

  it("retains the native tree dimensions at different font sizes, including an offscreen long name", async (t) => {
    const entries = [folder("outer", [folder("inner", rows())])];
    const view = open(entries);
    const force = t.mock.method(ArchiveRows, "needed", () => false);
    const reference = new Archive(fixture, { entries });
    force.mock.restore();
    views.push(reference);
    reference.getElement().style.cssText =
      "position:fixed;left:0;top:0;visibility:hidden;width:" +
      view.element.offsetWidth +
      "px;height:" +
      view.element.offsetHeight +
      "px";
    window.attachToDOM(reference.getElement());
    for (const font of ["12px monospace", "15px serif", "18px system-ui"]) {
      reference.element.style.font = view.element.style.font = font;
      await globalThis.conditionPromise(
        () => view.rowWindow.viewport.estimate === parseFloat(font) * 2,
      );
      assert.equal(view.element.scrollWidth, reference.element.scrollWidth, font);
      assert.equal(view.element.scrollHeight, reference.element.scrollHeight, font);
      const offset = (element) =>
        element.querySelector(".file").getBoundingClientRect().left -
        element.getBoundingClientRect().left;
      assert.equal(offset(view.element), offset(reference.element));
      assert.ok(view.refs.tree.children.length < 100);
    }
    const last = view.entries[0].entries[0].entries.at(-1);
    last.select();
    assert.equal(document.activeElement, last.element);
    assert.equal(last.element.getAttribute("aria-level"), "3");
    assert.equal(last.element.getAttribute("aria-posinset"), "500");
    assert.equal(last.element.getAttribute("aria-setsize"), "500");
    assert.equal(last.element.getAttribute("aria-current"), "true");
    assert.equal(lumine.commands.canDispatch(last.element, "core:scroll-up"), true);
  });

  it("keeps keyboard navigation, collapsed state and file identities across scroll and copying", async (t) => {
    const view = open([folder("group", rows()), file("last.txt")]);
    const directory = view.entries[0],
      first = directory.entries[0];
    const action = t.mock.method(first, "openFile", () => {});
    for (const detail of [1, 2])
      first.name.dispatchEvent(new MouseEvent("click", { bubbles: true, detail }));
    assert.equal(action.mock.callCount(), 1);
    first.select();
    await lumine.commands.dispatch(first.element, "core:confirm");
    assert.equal(action.mock.callCount(), 2);
    directory.element.querySelector(".list-item").click();
    assert.equal(directory.collapsed, true);
    assert.equal(directory.element.getAttribute("aria-roledescription"), "Collapsed folder");
    assert.equal(first.destroyed, false);
    await lumine.commands.dispatch(view.element, "core:confirm");
    assert.equal(action.mock.callCount(), 2);
    await lumine.commands.dispatch(view.element, "core:move-down");
    assert.equal(view.selectedFile, view.entries[1]);
    const copy = view.copy();
    views.push(copy);
    assert.equal(copy.entries[0].collapsed, true);
    assert.equal(copy.selectedFile.entry.getPath(), "last.txt");
    directory.element.querySelector(".list-item").click();
    assert.equal(copy.entries[0].collapsed, true);
    await lumine.commands.dispatch(view.element, "core:move-up");
    assert.equal(view.selectedFile, directory.entries.at(-1));
    assert.equal(document.activeElement, view.selectedFile.element);
    assert.equal(view.element.scrollTop > 0, true);
    assert.equal(view.rowWindow.viewport.mounted.size < 100, true);
    first.select();
    assert.equal(view.selectedFile, first);
    assert.equal(first.element.isConnected, true);
  });

  it("uses measured file and folder heights and preserves an anchor on older editors", async (t) => {
    const entries = Array.from({ length: 50 }, (_, i) => folder("folder" + i, rows(12)));
    const view = open(entries);
    const force = t.mock.method(ArchiveRows, "needed", () => false);
    const reference = new Archive(fixture, { entries });
    force.mock.restore();
    views.push(reference);
    reference.getElement().style.cssText =
      "position:fixed;left:0;top:0;visibility:hidden;width:640px;height:340px";
    window.attachToDOM(reference.getElement());
    const { viewport } = view.rowWindow;
    viewport.setGeometry = undefined;
    view.element.scrollTop = 2200;
    await new Promise(requestAnimationFrame);
    const anchor = () => viewport.geometry.anchor(view.element.scrollTop - viewport.origin).index;
    const initial = anchor();
    for (const [font, size] of [
      ["26px serif", "26px"],
      ["15px Arial", "30px"],
      ["16px Verdana", "2em"],
    ]) {
      for (const element of [view.element, reference.element]) {
        element.style.font = font;
        element.style.setProperty("--ui-row-height", size);
      }
      await globalThis.conditionPromise(
        () => view.element.scrollHeight === reference.element.scrollHeight,
      );
      assert.equal(view.element.scrollWidth, reference.element.scrollWidth);
      assert.equal(anchor(), initial);
      assert.ok(view.refs.tree.children.length < 100);
    }
  });

  it("copies both offsets without measuring every name twice, even before attachment", async (t) => {
    const view = open(rows());
    await waitForFrames(() => view.element.scrollWidth > view.element.clientWidth + 100);
    view.element.scrollLeft = 100;
    view.element.scrollTop = 500;
    const widths = t.mock.method(ArchiveRows.prototype, "prepareWidths");
    const copy = view.copy();
    views.push(copy);
    assert.equal(widths.mock.callCount(), 1);
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    assert.equal(copy.captureViewState().scrollLeft, 100);
    assert.equal(copy.captureViewState().scrollTop, 500);
    lumine.workspace.getActivePane().activateItem(copy);
    await waitForFrames(() => copy.element.scrollLeft === 100 && copy.element.scrollTop === 500);
    assert.equal(widths.mock.callCount(), 1);
  });

  it("reports all files without traversing the archive again on each metadata request", (t) => {
    const view = open([folder("parent", [folder("nested", rows())])]);
    const folders = view.entries[0].constructor;
    const walk = t.mock.method(folders, "walk");
    const counts = () => view.getMetadata()[0].rows.map((row) => row.value);
    for (let i = 0; i < 10; i++) assert.deepEqual(counts(), [500, 2]);
    assert.equal(walk.mock.callCount(), 0);
    view.createTreeEntries([file("one.txt")]);
    walk.mock.resetCalls();
    assert.deepEqual(counts(), [1, 0]);
    assert.equal(walk.mock.callCount(), 0);
  });

  it("preserves a newer scroll made before restoring a copy", async () => {
    const view = open(rows());
    view.element.scrollTop = 500;
    const copy = view.copy();
    views.push(copy);
    lumine.workspace.getActivePane().activateItem(copy);
    copy.element.scrollTop = 100;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    assert.equal(copy.element.scrollTop, 100);
  });

  it("releases an old window and ignores clicks on recycled rows", async (t) => {
    const view = open(rows());
    const first = view.entries[1],
      element = first.element;
    const run = t.mock.method(first, "openFile", () => {});
    const widths = t.mock.method(view.rowWindow, "prepareWidths");
    view.element.scrollTop = view.element.scrollHeight;
    await globalThis.conditionPromise(() => !element.isConnected);
    assert.equal(widths.mock.callCount(), 0);
    element.click();
    assert.equal(run.mock.callCount(), 0);
    const old = view.rowWindow.viewport;
    view.createTreeEntries([file("new.txt")]);
    assert.equal(old.disposed, true);
    assert.equal(first.destroyed, true);
    assert.equal(view.refs.tree.textContent, "new.txt");
    assert.equal(view.element.querySelector(".archive-widths"), null);
  });

  for (const retain of [true, false]) {
    it(`starts a replacement at its first row after a hidden tab returns (retained layout: ${retain})`, async (t) => {
      const view = open(rows());
      const root = view.getElement();
      if (!retain) root.removeAttribute("data-retain-pane-layout");
      const file = view.entries.at(-1);
      file.select();
      assert.ok(view.element.scrollTop > 0);
      const other = { element: document.createElement("div"), getTitle: () => "Another tab" };
      other.element.tabIndex = -1;
      const pane = lumine.workspace.paneForItem(view);
      pane.activateItem(other);
      other.element.focus();
      await new Promise(requestAnimationFrame);
      const next = path.join(path.dirname(fixture), "multiple-entries.zip");
      t.mock.method(view, "readArchiveEntries", async () => rows(700));
      assert.equal(await view.replaceArchive(next), true);
      assert.equal(document.activeElement, other.element);
      assert.equal(file.destroyed, true);
      pane.activateItem(view);
      root.focus();
      assert.equal(view.element.scrollTop, 0);
      assert.equal(view.entries[0].element.isConnected, true);
      assert.equal(view.selectedFile, null);
      assert.equal(document.activeElement, view.element);
    });
  }

  it("preserves the published window on an icon failure and retries a changed listing", async (t) => {
    const view = open(rows());
    const previous = view.rowWindow;
    const selected = view.entries[320];
    selected.select();
    const list = t.mock.method(view, "readArchiveEntries", async () => rows());
    assert.equal(await view.refresh(), true);
    assert.equal(view.rowWindow, previous);
    list.mock.mockImplementation(async () => rows(600));
    const apply = lumine.icons.applyTo.bind(lumine.icons);
    const dispose = t.mock.fn();
    let prepared = 0;
    const icons = t.mock.method(lumine.icons, "applyTo", (element, target, options) => {
      if (target.context !== "archive-view") return apply(element, target, options);
      if (++prepared === 2) throw new Error("broken icon");
      return { dispose };
    });
    assert.equal(await view.refresh(), false);
    icons.mock.restore();
    assert.equal(dispose.mock.callCount(), 1);
    assert.equal(view.rowWindow, previous);
    assert.equal(view.selectedFile, selected);
    assert.equal(document.activeElement, selected.element);
    assert.equal(await view.refresh(), true);
    assert.equal(view.entries.length, 600);
    assert.equal(previous.viewport.disposed, true);
    assert.equal(selected.destroyed, true);
  });

  it("mounts rows in the new owner document and rebinds measurements on return", async () => {
    const view = open(rows());
    const extra = await lumine.workspace.detachItem(view);
    const last = view.entries.at(-1);
    last.select();
    assert.equal(view.rowWindow.viewport.owner, extra.getDOMWindow());
    assert.equal(last.element.ownerDocument, extra.getDocument());
    await lumine.workspace.attachWindow(extra);
    assert.equal(view.rowWindow.viewport.owner, window);
    assert.equal(view.selectedFile, last);
    view.entries[0].select();
    assert.equal(document.activeElement, view.entries[0].element);
  });

  it("does not commit or preserve staged rows after cancellation", async (t) => {
    const view = open(rows());
    const old = view.rowWindow;
    const signal = new AbortController();
    const next = path.join(path.dirname(fixture), "multiple-entries.zip");
    await view.watcherReady;
    t.mock.method(view, "readArchiveEntries", async (file) => (file === next ? rows(650) : rows()));
    const apply = lumine.icons.applyTo.bind(lumine.icons);
    let created = 0,
      disposed = 0;
    t.mock.method(lumine.icons, "applyTo", (element, target, options) => {
      if (!target.path.startsWith(next)) return apply(element, target, options);
      if (++created === 2) signal.abort();
      return {
        dispose() {
          disposed++;
        },
      };
    });
    await assert.rejects(view.replaceArchive(next, { signal: signal.signal }), {
      name: "AbortError",
    });
    assert.ok(created >= 2);
    assert.equal(created, disposed);
    assert.equal(view.rowWindow, old);
    assert.equal(view.getPath(), fixture);
    assert.equal(view.entries.length, 500);
  });

  it("can close and navigate a deeply nested archive without recursion", async () => {
    let tree = [file("leaf.txt")];
    for (let i = 0; i < 1800; i++) tree = [folder(String(i), tree)];
    const view = open(tree);
    await lumine.commands.dispatch(view.element, "core:move-up");
    assert.equal(view.selectedFile.entry.getName(), "leaf.txt");
    assert.equal(view.selectedFile.element.getAttribute("aria-level"), "1801");
    assert.equal(view.getMetadata()[0].rows[1].value, 1800);
    assert.deepEqual(view.captureViewState().collapsedPaths, []);
    view.destroy();
  });
});
