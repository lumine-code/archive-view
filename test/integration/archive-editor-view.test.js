const { describe, beforeEach, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { Disposable, Icon } = require("lumine");
const fs = require("node:fs");
const path = require("node:path");

async function condition(handler) {
  return conditionPromise(handler);
}

describe("ArchiveEditorView", () => {
  let archiveEditorView, onDidChangeCallback;

  beforeEach(async (t) => {
    lumine.config.set("core.closeDeletedFileTabs", false);
    // archive-view watches its file via the core `watchFile` helper. Stub it to
    // capture the callbacks so the tests can drive file events synchronously.
    t.mock.method(lumine.fileWatchClient, "watchFile", function (filePath) {
      const isTar = /\.tar$/.test(filePath);
      return {
        path: filePath,
        ready: Promise.resolve(),
        closed: Promise.resolve(),
        onDidChange(callback) {
          if (isTar) onDidChangeCallback = callback;
          return new Disposable();
        },
        onDidInvalidate() {
          return new Disposable();
        },
        onDidError() {
          return new Disposable();
        },
        dispose() {},
      };
    });

    await lumine.packages.activatePackage("archive-view");
    archiveEditorView = await lumine.workspace.open("nested.tar");
  });

  describe(".constructor()", () => {
    it("reports all loaded archive entries and invalidates even if counts stay the same", async (t) => {
      await condition(() => archiveEditorView.loaded);
      const rows = archiveEditorView.getMetadata()[0].rows;
      assert.equal(rows.find((row) => row.id === "files").value, 3);
      assert.equal(rows.find((row) => row.id === "directories").value, 6);
      const changed = t.mock.fn();
      const lease = archiveEditorView.onDidChangeMetadata(changed);
      try {
        archiveEditorView.createTreeEntries(archiveEditorView.entries.map((entry) => entry.entry));
        assert.ok(
          changed.mock.calls.some((call) =>
            require("node:util").isDeepStrictEqual(call.arguments, []),
          ),
        );
        lease.dispose();
        changed.mock.resetCalls();
        archiveEditorView.createTreeEntries(archiveEditorView.entries.map((entry) => entry.entry));
        assert.equal(changed.mock.callCount(), 0);
      } finally {
        lease.dispose();
      }
    });
    it("displays the files and folders in the archive file", async () => {
      assert.ok(archiveEditorView.element instanceof HTMLElement);
      await condition(() => archiveEditorView.element.querySelectorAll(".entry").length > 0);

      const directoryElements = archiveEditorView.element.querySelectorAll(".directory");
      assert.equal(directoryElements.length, 6);
      assert.equal(directoryElements[0].textContent, "d1");
      assert.equal(directoryElements[1].textContent, "d2");
      assert.equal(directoryElements[2].textContent, "d3");
      assert.equal(directoryElements[3].textContent, "d4");
      assert.equal(directoryElements[4].textContent, "da");
      assert.equal(directoryElements[5].textContent, "db");

      const fileElements = archiveEditorView.element.querySelectorAll(".file");
      assert.equal(fileElements.length, 3);
      assert.equal(fileElements[0].textContent, "f1.txt");
      assert.equal(fileElements[1].textContent, "f2.txt");
      assert.equal(fileElements[2].textContent, "fa.txt");
    });

    it("does not select a file", async () => {
      await condition(() => archiveEditorView.element.querySelectorAll(".entry").length > 0);
      assert.equal(archiveEditorView.element.querySelector(".selected"), null);
    });

    it("keeps context hover on the corresponding full-width archive row", async () => {
      window.attachToDOM(lumine.views.getView(lumine.workspace));
      await condition(() => archiveEditorView.loaded);
      const { element, refs } = archiveEditorView;
      const directory = refs.tree.querySelector(".list-nested-item");
      const header = directory.querySelector(":scope > .list-item");
      const file = directory.querySelector(".entry.list-item");

      file.setAttribute("data-context-menu-hover", "");
      directory.setAttribute("data-context-menu-hover", "");
      assert.equal(getComputedStyle(file, "::before").content, '""');
      assert.equal(getComputedStyle(header, "::after").content, "none");
      file.removeAttribute("data-context-menu-hover");

      header.setAttribute("data-context-menu-hover", "");
      const highlight = getComputedStyle(header, "::after");
      assert.equal(highlight.content, '""');
      assert.equal(highlight.left, "0px");
      assert.equal(highlight.right, "0px");
      assert.ok(Math.abs(parseFloat(highlight.width) - element.clientWidth) <= 1);
      assert.ok(
        Math.abs(
          parseFloat(highlight.top) +
            element.getBoundingClientRect().top -
            directory.getBoundingClientRect().top,
        ) <= 1,
      );
      assert.equal(getComputedStyle(file, "::before").content, "none");
    });
  });

  describe(".copy()", () => {
    it("returns a new ArchiveEditorView for the same file", () => {
      const newArchiveView = archiveEditorView.copy();
      try {
        assert.equal(newArchiveView.getPath(), archiveEditorView.getPath());
      } finally {
        newArchiveView.destroy();
      }
    });

    it("copies the loaded tree and local selection without rereading or owning its sibling DOM", async (t) => {
      window.attachToDOM(lumine.workspace.getElement());
      await condition(() => archiveEditorView.loaded);
      const sourceDirectory = archiveEditorView.entries[0];
      sourceDirectory.element.classList.add("collapsed");
      const findFile = (entries) => {
        for (const entry of entries) {
          const file = entry.entries ? findFile(entry.entries) : entry;
          if (file) return file;
        }
      };
      const sourceFile = findFile(archiveEditorView.entries);
      archiveEditorView.selectedFile = sourceFile;
      sourceFile.element.classList.add("selected");
      const listing = t.mock.method(require("../../lib/archive"), "list");
      const copy = archiveEditorView.copy();
      try {
        assert.equal(listing.mock.callCount(), 0);
        assert.equal(copy.selectedFile.entry.getPath(), sourceFile.entry.getPath());
        assert.notEqual(copy.selectedFile, sourceFile);
        assert.equal(copy.entries[0].element.classList.contains("collapsed"), true);
        copy.entries[0].element.classList.remove("collapsed");
        assert.equal(sourceDirectory.element.classList.contains("collapsed"), true);
        archiveEditorView.destroy();
        assert.equal(copy.destroyed, false);
        assert.equal(copy.entries[0].destroyed, false);
      } finally {
        copy.destroy();
      }
    });

    it("preserves the viewport through consecutive copies before the first paint", async () => {
      window.attachToDOM(lumine.workspace.getElement());
      await condition(() => archiveEditorView.loaded);
      const style = document.createElement("style");
      style.textContent =
        ".archive-editor { height: 100px !important; max-height: 100px; overflow: auto; } .archive-editor > ol { min-height: 1200px; }";
      window.attachToDOM(style);
      archiveEditorView.refs.tree.style.minHeight = "1200px";
      archiveEditorView.element.style.height = "100px";
      archiveEditorView.element.scrollTop = 75;
      assert.equal(archiveEditorView.element.scrollTop, 75);
      const { item: first } = await lumine.workspace.copyPaneItem(archiveEditorView, {
        splitDirection: "right",
      });
      const { item: second } = await lumine.workspace.copyPaneItem(first, {
        splitDirection: "down",
      });
      try {
        first.refs.tree.style.minHeight = second.refs.tree.style.minHeight = "1200px";
        first.element.style.height = second.element.style.height = "100px";
        await new Promise(requestAnimationFrame);
        await new Promise(requestAnimationFrame);
        assert.equal(first.element.scrollTop, 75);
        assert.equal(second.element.scrollTop, 75);
      } finally {
        first.destroy();
        second.destroy();
      }
    });
  });

  describe(".destroy()", () => {
    it("ignores an archive listing that completes after a copied view is destroyed", (t) => {
      let completeListing;
      t.mock.method(require("../../lib/archive"), "list", (_path, _options, callback) => {
        completeListing = callback;
      });
      const copy = archiveEditorView.copy();
      t.mock.method(copy, "createTreeEntries", () => {});
      copy.destroy();
      completeListing(null, []);
      assert.equal(copy.createTreeEntries.mock.callCount(), 0);
    });
  });

  describe(".refresh()", () => {
    it("preserves the scroll offset when refreshing a copy of the same archive", async () => {
      window.attachToDOM(lumine.views.getView(lumine.workspace));
      const copy = archiveEditorView.copy();
      try {
        await lumine.workspace.open(copy);
        assert.equal(await copy.refresh(), true);
        const element = copy.element;
        const tree = copy.refs.tree;
        tree.style.minHeight = "1200px";
        element.style.height = "100px";
        element.scrollTop = 75;
        const scrollTop = element.scrollTop;
        assert.ok(scrollTop > 0);

        assert.equal(await copy.refresh(), true);

        assert.equal(copy.element, element);
        assert.equal(copy.refs.tree, tree);
        assert.equal(element.scrollTop, scrollTop);
      } finally {
        copy.destroy();
      }
    });
  });

  describe("archive summary", () => {
    beforeEach(async () => {
      window.attachToDOM(lumine.views.getView(lumine.workspace));
      await lumine.packages.activatePackage("status-bar");
      await lumine.workspace.open("multiple-entries.zip");
      archiveEditorView = lumine.workspace.getActivePaneItem();
    });

    it("shows correct statistics", async () => {
      await condition(() => archiveEditorView.element.querySelectorAll(".entry").length > 0);
      await condition(() => document.querySelector("status-bar .archive-status") != null);
      const status = document.querySelector("status-bar .archive-status");
      assert.equal(archiveEditorView.element.querySelector(".panel-heading"), null);
      assert.notEqual(status, null);
      assert.equal(status.textContent, "704 bytes with 4 files and 1 folder");

      await lumine.workspace.open();
      assert.equal(status.style.display, "none");
    });
  });

  describe("when core:move-up/core:move-down is triggered", () => {
    let selectedEntry;
    const dispatch = (command) => {
      const target =
        archiveEditorView.element.querySelector(".selected") ?? archiveEditorView.element;
      lumine.commands.dispatch(target, command);
      selectedEntry = archiveEditorView.element.querySelector(".selected").textContent;
      return true;
    };

    it("selects the next/previous file", async () => {
      await condition(() => archiveEditorView.element.querySelectorAll(".entry").length > 0);
      assert.notEqual(archiveEditorView.element, undefined);
      dispatch("core:move-down") && assert.equal(selectedEntry, "f1.txt");
      dispatch("core:move-down") && assert.equal(selectedEntry, "f2.txt");
      dispatch("core:move-down") && assert.equal(selectedEntry, "fa.txt");
      dispatch("core:move-down") && assert.equal(selectedEntry, "fa.txt");
      dispatch("core:move-up") && assert.equal(selectedEntry, "f2.txt");
      dispatch("core:move-up") && assert.equal(selectedEntry, "f1.txt");
    });

    it("selects the last file when moving up without a selection", async () => {
      await condition(() => archiveEditorView.element.querySelectorAll(".entry").length > 0);
      dispatch("core:move-up");
      assert.equal(selectedEntry, "fa.txt");
    });
  });

  describe("when the archive background is clicked", () => {
    it("clears the keyboard selection", async (t) => {
      await condition(() => archiveEditorView.element.querySelectorAll(".entry").length > 0);
      lumine.commands.dispatch(archiveEditorView.element, "core:move-down");
      assert.equal(archiveEditorView.element.querySelector(".selected").textContent, "f1.txt");
      t.mock.method(archiveEditorView.element, "focus", () => {});

      archiveEditorView.refs.tree.click();

      assert.equal(archiveEditorView.element.querySelector(".selected"), null);
      assert.ok(archiveEditorView.element.focus.mock.callCount() > 0);
    });
  });

  describe("when a file is clicked", () => {
    it("copies the contents to a temp file and opens it in a new editor", async () => {
      await condition(() => archiveEditorView.element.querySelectorAll(".entry").length > 0);
      archiveEditorView.element.querySelectorAll(".file")[2].click();
      assert.equal(archiveEditorView.element.querySelector(".selected"), null);
      await condition(() => lumine.workspace.getActivePane().getItems().length > 1);
      assert.equal(lumine.workspace.getActivePaneItem().getText(), "hey there\n");
      assert.equal(lumine.workspace.getActivePaneItem().getTitle(), "fa.txt");
    });
  });

  describe("when a directory is clicked", () => {
    it("collapses/expands itself", async () => {
      await condition(() => archiveEditorView.element.querySelectorAll(".entry").length > 0);
      let directory = archiveEditorView.element.querySelectorAll(".list-nested-item.entry")[0];
      assert.ok(!directory.classList.contains("collapsed"));
      directory.querySelector(".list-item").click();
      assert.ok(directory.classList.contains("collapsed"));
      directory.querySelector(".list-item").click();
      assert.ok(!directory.classList.contains("collapsed"));
    });
  });

  describe("when core:confirm is triggered", () => {
    it("copies the contents to a temp file and opens it in a new editor", async () => {
      await condition(() => archiveEditorView.element.querySelectorAll(".entry").length > 0);
      lumine.commands.dispatch(archiveEditorView.element, "core:move-down");
      lumine.commands.dispatch(
        archiveEditorView.element.querySelector(".selected"),
        "core:confirm",
      );
      await condition(() => lumine.workspace.getActivePane().getItems().length > 1);
      assert.equal(lumine.workspace.getActivePaneItem().getText(), "");
      assert.equal(lumine.workspace.getActivePaneItem().getTitle(), "f1.txt");
    });
  });

  describe("when the file is modified", () => {
    it("refreshes the view", async (t) => {
      await condition(() => archiveEditorView.element.querySelectorAll(".entry").length > 0);
      t.mock.method(archiveEditorView, "refresh", () => {});
      onDidChangeCallback();
      assert.ok(archiveEditorView.refresh.mock.callCount() > 0);
    });
  });

  describe("when the editor moves the file", () => {
    it("refreshes the view and updates the title", async (t) => {
      await condition(() => archiveEditorView.element.querySelectorAll(".entry").length > 0);
      t.mock.method(archiveEditorView, "refresh");
      // The view's contract on rename is to refresh and notify title observers
      // (via `did-change-title`); it is the tab bar, not the view, that calls
      // `getTitle`. Assert the notification the view is actually responsible
      // for so the spec does not depend on external UI being present.
      const didChangeTitle = t.mock.fn();
      archiveEditorView.onDidChangeTitle(didChangeTitle);
      const oldPath = archiveEditorView.getPath();
      const newPath = path.join(path.dirname(oldPath), "moved.tar");
      const rename = { oldPath, newPath, isDirectory: false };
      const move = lumine.workspace.beginFileMove([rename]);
      await move.ready;
      fs.renameSync(oldPath, newPath);
      try {
        await move.complete([rename]);
        assert.ok(archiveEditorView.refresh.mock.callCount() > 0);
        assert.ok(didChangeTitle.mock.callCount() > 0);
      } finally {
        fs.renameSync(newPath, oldPath);
      }
    });
  });

  describe("when the file is removed", () => {
    it("keeps the view open and reports removed", async (t) => {
      await condition(() => archiveEditorView.element.querySelectorAll(".entry").length > 0);
      const states = [];
      archiveEditorView.onDidChangeFileState((state) => states.push(state));
      assert.equal(lumine.workspace.getActivePane().getItems().length, 1);
      const exists = t.mock.method(fs, "existsSync", () => false);
      onDidChangeCallback([{ action: "deleted", path: archiveEditorView.getPath() }]);
      assert.equal(lumine.workspace.getActivePaneItem(), archiveEditorView);
      assert.equal(archiveEditorView.getFileState(), "removed");
      assert.deepEqual(states, ["removed"]);

      exists.mock.restore();
      onDidChangeCallback([{ action: "created", path: archiveEditorView.getPath() }]);
      assert.equal(archiveEditorView.getFileState(), "unmodified");
      assert.deepEqual(states, ["removed", "unmodified"]);
    });

    it("destroys the view when core.closeDeletedFileTabs is enabled", async (t) => {
      await condition(() => archiveEditorView.element.querySelectorAll(".entry").length > 0);
      lumine.config.set("core.closeDeletedFileTabs", true);
      t.mock.method(fs, "existsSync", () => false);
      onDidChangeCallback([{ action: "deleted", path: archiveEditorView.getPath() }]);
      assert.equal(lumine.workspace.getActivePaneItem(), undefined);
    });
  });

  describe("when the file is invalid", () => {
    beforeEach(async () => {
      await lumine.workspace.open("invalid.zip");
      archiveEditorView = lumine.workspace.getActivePaneItem();
      window.attachToDOM(lumine.views.getView(lumine.workspace));
    });

    it("shows the error", async () => {
      await condition(() => archiveEditorView.refs.errorMessage.offsetHeight > 0);
      assert.ok(archiveEditorView.refs.errorMessage.textContent.length > 0);
    });
  });

  describe("FileIcons", () => {
    let iconProvider;

    afterEach(() => iconProvider?.dispose());

    function provideIcons(iconFor, extra = {}) {
      iconProvider = lumine.packages.serviceHub.provide("icons.provider", "1.0.0", {
        iconFor,
        ...extra,
      });
    }

    async function openFile() {
      await lumine.workspace.open("file-icons.zip");
      archiveEditorView = lumine.workspace.getActivePaneItem();
      window.attachToDOM(lumine.views.getView(lumine.workspace));
    }

    describe("Class handling", () => {
      function findEntryContainingText(text) {
        for (const entry of archiveEditorView.element.querySelectorAll(".list-item.entry")) {
          if (entry.textContent.includes(text)) {
            return entry;
          }
        }
        return null;
      }

      function checkMultiClass() {
        assert.equal(
          findEntryContainingText("adobe.pdf").querySelector(".file.icon").className,
          "file icon text pdf-icon document",
        );
        assert.equal(
          findEntryContainingText("spacer.gif").querySelector(".file.icon").className,
          "file icon binary gif-icon image",
        );
        assert.equal(
          findEntryContainingText("font.ttf").querySelector(".file.icon").className,
          "file icon binary ttf-icon font",
        );
      }

      it("displays default file-icons", async () => {
        await openFile();
        await condition(() => archiveEditorView.element.querySelectorAll(".entry").length > 0);
        assert.ok(
          findEntryContainingText("adobe.pdf").querySelector(".file.icon.icon-file-pdf") instanceof
            HTMLElement,
        );
        assert.ok(
          findEntryContainingText("spacer.gif").querySelector(
            ".file.icon.icon-file-media",
          ) instanceof HTMLElement,
        );
        assert.ok(
          findEntryContainingText("sunn.o").querySelector(".file.icon.icon-file-binary") instanceof
            HTMLElement,
        );
      });

      it("allows multiple classes to be passed", async () => {
        provideIcons((target) => {
          switch (target.path.match(/\w*$/)[0]) {
            case "pdf":
              return Icon.classes("text pdf-icon document");
            case "ttf":
              return Icon.classes("binary ttf-icon font");
            case "gif":
              return Icon.classes("binary gif-icon image");
          }
          return null;
        });
        await openFile();
        await condition(() => archiveEditorView.element.querySelectorAll(".entry").length > 0);
        checkMultiClass();
      });

      it("allows an array of classes to be passed", async () => {
        provideIcons((target) => {
          switch (target.path.match(/\w*$/)[0]) {
            case "pdf":
              return Icon.classes(["text", "pdf-icon", "document"]);
            case "ttf":
              return Icon.classes(["binary", "ttf-icon", "font"]);
            case "gif":
              return Icon.classes(["binary", "gif-icon", "image"]);
          }
          return null;
        });
        await openFile();
        await condition(() => archiveEditorView.element.querySelectorAll(".entry").length > 0);
        checkMultiClass();
      });

      it("identifies context to icon providers", async () => {
        provideIcons((target) => Icon.classes([`icon-${target.context}`]), {
          usesContext: true,
        });
        await openFile();
        await condition(() => archiveEditorView.element.querySelectorAll(".entry").length > 0);
        const icons =
          findEntryContainingText("adobe.pdf").querySelectorAll(".file.icon-archive-view");
        assert.notEqual(icons.length, 0);
      });

      // Archive entries never carried these before, so the CSS conventions
      // packages hook on could not reach them.
      it("writes data attributes on every entry", async () => {
        await openFile();
        await condition(() => archiveEditorView.element.querySelectorAll(".entry").length > 0);
        const icon = findEntryContainingText("adobe.pdf").querySelector(".file.icon");
        assert.equal(icon.dataset.name, "adobe.pdf");
        assert.ok(icon.dataset.path.includes("adobe.pdf"));
      });

      // Installing a provider used to leave an already-open archive stale
      // until it was reopened.
      it("repaints an archive that is already open", async () => {
        await openFile();
        await condition(() => archiveEditorView.element.querySelectorAll(".entry").length > 0);
        provideIcons(() => Icon.classes(["late-arrival"]));
        assert.ok(
          findEntryContainingText("adobe.pdf").querySelector(".file.late-arrival") instanceof
            HTMLElement,
        );
      });
    });
  });
});
