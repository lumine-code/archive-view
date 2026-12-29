const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

describe("Archive keyboard navigation through collapsed branches", () => {
  let view;
  beforeEach(async (t) => {
    for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
      t.mock.method(lumine.shell, method, async () => {});
    t.mock.method(lumine.application, "openWindow", async () => {});
    t.mock.method(lumine.clipboard, "write", () => {});
    window.attachToDOM(lumine.workspace.getElement());
    await lumine.packages.activatePackage("archive-view");
    view = await lumine.workspace.open(
      path.join(__dirname, "../../spec", "fixtures", "nested.tar"),
    );
    await view.refresh();
    assert.equal(view.loaded, true);
    assert.deepEqual(
      view.entries.map((entry) => entry.entry.getName()),
      ["d1", "da"],
    );
  });
  afterEach(async () => {
    view?.destroy();
    if (lumine.packages.isPackageLoaded("archive-view"))
      await lumine.packages.unloadPackage("archive-view");
    await lumine.fileWatchClient.settlePendingTeardown();
  });
  function collapse(name) {
    const directory = view.entries.find((entry) => entry.entry.getName() === name);
    directory.element.querySelector(":scope > .list-item").click();
    assert.equal(directory.element.classList.contains("collapsed"), true);
  }
  it("skips a collapsed first branch when moving down", async () => {
    collapse("d1");
    await lumine.commands.dispatch(view.element, "core:move-down");
    assert.equal(view.selectedFile?.entry.getName(), "fa.txt");
    assert.equal(view.selectedFile?.element.closest(".collapsed"), null);
  });
  it("skips a collapsed final branch when moving up", async () => {
    collapse("da");
    await lumine.commands.dispatch(view.element, "core:move-up");
    assert.equal(view.selectedFile?.entry.getName(), "f2.txt");
    assert.equal(view.selectedFile?.element.closest(".collapsed"), null);
  });
  it("leaves the folded subtree when its previously selected file moves down", async () => {
    await lumine.commands.dispatch(view.element, "core:move-down");
    assert.equal(view.selectedFile?.entry.getName(), "f1.txt");
    collapse("d1");
    await lumine.commands.dispatch(view.element, "core:move-down");
    assert.equal(view.selectedFile?.entry.getName(), "fa.txt");
    assert.equal(view.selectedFile?.element.closest(".collapsed"), null);
  });
  it("does not focus or open the previously selected file inside a folded directory", async (t) => {
    await lumine.commands.dispatch(view.element, "core:move-down");
    const selected = view.selectedFile;
    const open = t.mock.method(selected, "openFile", () => {});
    collapse("d1");
    assert.equal(view.focusSelectedFile(), false);
    await lumine.commands.dispatch(view.element, "core:confirm");
    assert.equal(open.mock.callCount(), 0);
    assert.equal(view.selectedFile, selected);
    await lumine.commands.dispatch(view.element, "core:move-down");
    assert.equal(view.selectedFile.entry.getName(), "fa.txt");
  });
  it("keeps ordinary expanded traversal in document order", async () => {
    await lumine.commands.dispatch(view.element, "core:move-down");
    assert.equal(view.selectedFile?.entry.getName(), "f1.txt");
    await lumine.commands.dispatch(view.selectedFile.element, "core:move-down");
    assert.equal(view.selectedFile?.entry.getName(), "f2.txt");
    await lumine.commands.dispatch(view.selectedFile.element, "core:move-up");
    assert.equal(view.selectedFile?.entry.getName(), "f1.txt");
  });
});
