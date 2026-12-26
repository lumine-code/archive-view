const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

describe("ArchiveEditor", () => {
  const tarPath = path.join(__dirname, "../../spec", "fixtures", "nested.tar");
  let ArchiveEditor, ArchiveEditorView;

  // Don't log during specs
  beforeEach(async (testContext) => {
    testContext.mock.method(console, "warn", () => {});
    const pack = await lumine.packages.activatePackage("archive-view");
    ArchiveEditor = pack.mainModule;
    ArchiveEditorView = require("../../lib/archive-editor-view");
  });

  describe(".deserialize", () => {
    it("returns undefined if no file exists at the given path", () => {
      const editor1 = new ArchiveEditorView(tarPath);
      const state = editor1.serialize();
      editor1.destroy();

      const editor2 = ArchiveEditor.deserialize(state);
      assert.notEqual(editor2, undefined);
      editor2.destroy();

      state.path = "bogus";
      assert.equal(ArchiveEditor.deserialize(state), undefined);
    });
  });

  describe(".deactivate()", () => {
    it("removes all ArchiveEditorViews from the workspace and does not open any new ones", async () => {
      const getArchiveEditorViews = () => {
        return lumine.workspace.getPaneItems().filter((item) => item instanceof ArchiveEditorView);
      };
      await lumine.workspace.open(path.join(__dirname, "../../spec", "fixtures", "nested.tar"));
      await lumine.workspace.open(path.join(__dirname, "../../spec", "fixtures", "invalid.zip"));
      await lumine.workspace.open();
      assert.equal(getArchiveEditorViews().length, 2);

      await lumine.packages.deactivatePackage("archive-view");
      assert.equal(getArchiveEditorViews().length, 0);

      await lumine.workspace.open(path.join(__dirname, "../../spec", "fixtures", "nested.tar"));
      assert.equal(getArchiveEditorViews().length, 0);
    });
  });
});
