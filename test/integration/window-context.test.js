const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

describe("archive presentation windows", () => {
  let item;
  beforeEach(async () => {
    window.attachToDOM(lumine.workspace.getElement());
    await lumine.packages.activatePackage("status-bar");
    await lumine.packages.activatePackage("archive-view");
    item = await lumine.workspace.open(path.join(__dirname, "../../spec", "fixtures/nested.tar"));
    await item.refresh();
  });
  afterEach(async () => {
    await lumine.workspace.discardEditorWindows();
  });

  it("keeps its live tree and local summary after detaching and reattaching", async () => {
    const element = item.element;
    const entries = item.entries;
    const extra = await lumine.workspace.detachPane(lumine.workspace.paneForItem(item));
    assert.equal(item.element, element);
    assert.equal(item.entries, entries);
    assert.equal(element.ownerDocument, extra.getDocument());
    assert.equal(
      extra.getElement().querySelector(".archive-status").textContent,
      item.getSummary(),
    );
    assert.equal(
      lumine.workspace.getMainWindow().getElement().querySelector(".archive-status").style.display,
      "none",
    );
    await item.refresh();
    assert.equal(item.element, element);
    assert.equal(item.entries[0].element.ownerDocument, extra.getDocument());
    const state = item.serialize();
    assert.deepEqual(state.viewState, item.captureViewState());
    await lumine.workspace.attachWindow(extra);
    assert.equal(element.ownerDocument, document);
  });
});
