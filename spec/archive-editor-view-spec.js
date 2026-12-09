const { Disposable, Icon } = require("lumine");
const fs = require("node:fs");
const path = require("node:path");

async function condition(handler) {
  if (jasmine.isSpy(window.setTimeout)) {
    jasmine.useRealClock();
  }
  return conditionPromise(handler);
}

describe("ArchiveEditorView", () => {
  let archiveEditorView, onDidChangeCallback;

  beforeEach(async () => {
    lumine.config.set("core.closeDeletedFileTabs", false);
    // archive-view watches its file via the core `watchFile` helper. Stub it to
    // capture the callbacks so the tests can drive file events synchronously.
    spyOn(lumine.fileWatchClient, "watchFile").and.callFake(function (filePath) {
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
    it("reports all loaded archive entries and invalidates even if counts stay the same", async () => {
      await condition(() => archiveEditorView.loaded);
      const rows = archiveEditorView.getMetadata()[0].rows;
      expect(rows.find((row) => row.id === "files").value).toBe(3);
      expect(rows.find((row) => row.id === "directories").value).toBe(6);
      const changed = jasmine.createSpy("archive metadata changed");
      const lease = archiveEditorView.onDidChangeMetadata(changed);
      try {
        archiveEditorView.createTreeEntries(archiveEditorView.entries.map((entry) => entry.entry));
        expect(changed).toHaveBeenCalledWith();
        lease.dispose();
        changed.calls.reset();
        archiveEditorView.createTreeEntries(archiveEditorView.entries.map((entry) => entry.entry));
        expect(changed).not.toHaveBeenCalled();
      } finally {
        lease.dispose();
      }
    });
    it("displays the files and folders in the archive file", async () => {
      expect(archiveEditorView.element).toExist();
      await condition(() => archiveEditorView.element.querySelectorAll(".entry").length > 0);

      const directoryElements = archiveEditorView.element.querySelectorAll(".directory");
      expect(directoryElements.length).toBe(6);
      expect(directoryElements[0].textContent).toBe("d1");
      expect(directoryElements[1].textContent).toBe("d2");
      expect(directoryElements[2].textContent).toBe("d3");
      expect(directoryElements[3].textContent).toBe("d4");
      expect(directoryElements[4].textContent).toBe("da");
      expect(directoryElements[5].textContent).toBe("db");

      const fileElements = archiveEditorView.element.querySelectorAll(".file");
      expect(fileElements.length).toBe(3);
      expect(fileElements[0].textContent).toBe("f1.txt");
      expect(fileElements[1].textContent).toBe("f2.txt");
      expect(fileElements[2].textContent).toBe("fa.txt");
    });

    it("does not select a file", async () => {
      await condition(() => archiveEditorView.element.querySelectorAll(".entry").length > 0);
      expect(archiveEditorView.element.querySelector(".selected")).toBe(null);
    });

    it("keeps context hover on the corresponding full-width archive row", async () => {
      jasmine.attachToDOM(lumine.views.getView(lumine.workspace));
      await condition(() => archiveEditorView.loaded);
      const { element, refs } = archiveEditorView;
      const directory = refs.tree.querySelector(".list-nested-item");
      const header = directory.querySelector(":scope > .list-item");
      const file = directory.querySelector(".entry.list-item");

      file.setAttribute("data-context-menu-hover", "");
      directory.setAttribute("data-context-menu-hover", "");
      expect(getComputedStyle(file, "::before").content).toBe('""');
      expect(getComputedStyle(header, "::after").content).toBe("none");
      file.removeAttribute("data-context-menu-hover");

      header.setAttribute("data-context-menu-hover", "");
      const highlight = getComputedStyle(header, "::after");
      expect(highlight.content).toBe('""');
      expect(highlight.left).toBe("0px");
      expect(highlight.right).toBe("0px");
      expect(parseFloat(highlight.width)).toBeNear(element.clientWidth);
      expect(parseFloat(highlight.top) + element.getBoundingClientRect().top).toBeNear(
        directory.getBoundingClientRect().top,
      );
      expect(getComputedStyle(file, "::before").content).toBe("none");
    });
  });

  describe(".copy()", () => {
    it("returns a new ArchiveEditorView for the same file", () => {
      const newArchiveView = archiveEditorView.copy();
      try {
        expect(newArchiveView.getPath()).toBe(archiveEditorView.getPath());
      } finally {
        newArchiveView.destroy();
      }
    });

    it("copies the loaded tree and local selection without rereading or owning its sibling DOM", async () => {
      jasmine.attachToDOM(lumine.workspace.getElement());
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
      const listing = spyOn(require("../lib/archive"), "list").and.callThrough();
      const copy = archiveEditorView.copy();
      try {
        expect(listing).not.toHaveBeenCalled();
        expect(copy.selectedFile.entry.getPath()).toBe(sourceFile.entry.getPath());
        expect(copy.selectedFile).not.toBe(sourceFile);
        expect(copy.entries[0].element.classList.contains("collapsed")).toBe(true);
        copy.entries[0].element.classList.remove("collapsed");
        expect(sourceDirectory.element.classList.contains("collapsed")).toBe(true);
        archiveEditorView.destroy();
        expect(copy.destroyed).toBe(false);
        expect(copy.entries[0].destroyed).toBe(false);
      } finally {
        copy.destroy();
      }
    });

    it("preserves the viewport through consecutive copies before the first paint", async () => {
      jasmine.attachToDOM(lumine.workspace.getElement());
      await condition(() => archiveEditorView.loaded);
      const style = document.createElement("style");
      style.textContent =
        ".archive-editor { height: 100px !important; max-height: 100px; overflow: auto; } .archive-editor > ol { min-height: 1200px; }";
      jasmine.attachToDOM(style);
      archiveEditorView.refs.tree.style.minHeight = "1200px";
      archiveEditorView.element.style.height = "100px";
      archiveEditorView.element.scrollTop = 75;
      expect(archiveEditorView.element.scrollTop).toBe(75);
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
        expect(first.element.scrollTop).toBe(75);
        expect(second.element.scrollTop).toBe(75);
      } finally {
        first.destroy();
        second.destroy();
      }
    });
  });

  describe(".destroy()", () => {
    it("ignores an archive listing that completes after a copied view is destroyed", () => {
      let completeListing;
      spyOn(require("../lib/archive"), "list").and.callFake((_path, _options, callback) => {
        completeListing = callback;
      });
      const copy = archiveEditorView.copy();
      spyOn(copy, "createTreeEntries");
      copy.destroy();
      completeListing(null, []);
      expect(copy.createTreeEntries).not.toHaveBeenCalled();
    });
  });

  describe(".refresh()", () => {
    it("preserves the scroll offset when refreshing a copy of the same archive", async () => {
      jasmine.attachToDOM(lumine.views.getView(lumine.workspace));
      const copy = archiveEditorView.copy();
      try {
        await lumine.workspace.open(copy);
        expect(await copy.refresh()).toBe(true);
        const element = copy.element;
        const tree = copy.refs.tree;
        tree.style.minHeight = "1200px";
        element.style.height = "100px";
        element.scrollTop = 75;
        const scrollTop = element.scrollTop;
        expect(scrollTop).toBeGreaterThan(0);

        expect(await copy.refresh()).toBe(true);

        expect(copy.element).toBe(element);
        expect(copy.refs.tree).toBe(tree);
        expect(element.scrollTop).toBe(scrollTop);
      } finally {
        copy.destroy();
      }
    });
  });

  describe("archive summary", () => {
    beforeEach(async () => {
      jasmine.attachToDOM(lumine.views.getView(lumine.workspace));
      await lumine.packages.activatePackage("status-bar");
      await lumine.workspace.open("multiple-entries.zip");
      archiveEditorView = lumine.workspace.getActivePaneItem();
    });

    it("shows correct statistics", async () => {
      await condition(() => archiveEditorView.element.querySelectorAll(".entry").length > 0);
      await condition(() => document.querySelector("status-bar .archive-status") != null);
      const status = document.querySelector("status-bar .archive-status");
      expect(archiveEditorView.element.querySelector(".panel-heading")).toBe(null);
      expect(status).not.toBe(null);
      expect(status.textContent).toBe("704 bytes with 4 files and 1 folder");

      await lumine.workspace.open();
      expect(status.style.display).toBe("none");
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
      expect(archiveEditorView.element).toBeDefined();
      dispatch("core:move-down") && expect(selectedEntry).toBe("f1.txt");
      dispatch("core:move-down") && expect(selectedEntry).toBe("f2.txt");
      dispatch("core:move-down") && expect(selectedEntry).toBe("fa.txt");
      dispatch("core:move-down") && expect(selectedEntry).toBe("fa.txt");
      dispatch("core:move-up") && expect(selectedEntry).toBe("f2.txt");
      dispatch("core:move-up") && expect(selectedEntry).toBe("f1.txt");
    });

    it("selects the last file when moving up without a selection", async () => {
      await condition(() => archiveEditorView.element.querySelectorAll(".entry").length > 0);
      dispatch("core:move-up");
      expect(selectedEntry).toBe("fa.txt");
    });
  });

  describe("when the archive background is clicked", () => {
    it("clears the keyboard selection", async () => {
      await condition(() => archiveEditorView.element.querySelectorAll(".entry").length > 0);
      lumine.commands.dispatch(archiveEditorView.element, "core:move-down");
      expect(archiveEditorView.element.querySelector(".selected").textContent).toBe("f1.txt");
      spyOn(archiveEditorView.element, "focus");

      archiveEditorView.refs.tree.click();

      expect(archiveEditorView.element.querySelector(".selected")).toBe(null);
      expect(archiveEditorView.element.focus).toHaveBeenCalled();
    });
  });

  describe("when a file is clicked", () => {
    it("copies the contents to a temp file and opens it in a new editor", async () => {
      await condition(() => archiveEditorView.element.querySelectorAll(".entry").length > 0);
      archiveEditorView.element.querySelectorAll(".file")[2].click();
      expect(archiveEditorView.element.querySelector(".selected")).toBe(null);
      await condition(() => lumine.workspace.getActivePane().getItems().length > 1);
      expect(lumine.workspace.getActivePaneItem().getText()).toBe("hey there\n");
      expect(lumine.workspace.getActivePaneItem().getTitle()).toBe("fa.txt");
    });
  });

  describe("when a directory is clicked", () => {
    it("collapses/expands itself", async () => {
      await condition(() => archiveEditorView.element.querySelectorAll(".entry").length > 0);
      let directory = archiveEditorView.element.querySelectorAll(".list-nested-item.entry")[0];
      expect(directory.classList.contains("collapsed")).toBeFalsy();
      directory.querySelector(".list-item").click();
      expect(directory.classList.contains("collapsed")).toBeTruthy();
      directory.querySelector(".list-item").click();
      expect(directory.classList.contains("collapsed")).toBeFalsy();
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
      expect(lumine.workspace.getActivePaneItem().getText()).toBe("");
      expect(lumine.workspace.getActivePaneItem().getTitle()).toBe("f1.txt");
    });
  });

  describe("when the file is modified", () => {
    it("refreshes the view", async () => {
      await condition(() => archiveEditorView.element.querySelectorAll(".entry").length > 0);
      spyOn(archiveEditorView, "refresh");
      onDidChangeCallback();
      expect(archiveEditorView.refresh).toHaveBeenCalled();
    });
  });

  describe("when the editor moves the file", () => {
    it("refreshes the view and updates the title", async () => {
      await condition(() => archiveEditorView.element.querySelectorAll(".entry").length > 0);
      spyOn(archiveEditorView, "refresh").and.callThrough();
      // The view's contract on rename is to refresh and notify title observers
      // (via `did-change-title`); it is the tab bar, not the view, that calls
      // `getTitle`. Assert the notification the view is actually responsible
      // for so the spec does not depend on external UI being present.
      const didChangeTitle = jasmine.createSpy("didChangeTitle");
      archiveEditorView.onDidChangeTitle(didChangeTitle);
      const oldPath = archiveEditorView.getPath();
      const newPath = path.join(path.dirname(oldPath), "moved.tar");
      const rename = { oldPath, newPath, isDirectory: false };
      const move = lumine.workspace.beginFileMove([rename]);
      await move.ready;
      fs.renameSync(oldPath, newPath);
      try {
        await move.complete([rename]);
        expect(archiveEditorView.refresh).toHaveBeenCalled();
        expect(didChangeTitle).toHaveBeenCalled();
      } finally {
        fs.renameSync(newPath, oldPath);
      }
    });
  });

  describe("when the file is removed", () => {
    it("keeps the view open and reports removed", async () => {
      await condition(() => archiveEditorView.element.querySelectorAll(".entry").length > 0);
      const states = [];
      archiveEditorView.onDidChangeFileState((state) => states.push(state));
      expect(lumine.workspace.getActivePane().getItems().length).toBe(1);
      const exists = spyOn(fs, "existsSync").and.returnValue(false);
      onDidChangeCallback([{ action: "deleted", path: archiveEditorView.getPath() }]);
      expect(lumine.workspace.getActivePaneItem()).toBe(archiveEditorView);
      expect(archiveEditorView.getFileState()).toBe("removed");
      expect(states).toEqual(["removed"]);

      exists.and.callThrough();
      onDidChangeCallback([{ action: "created", path: archiveEditorView.getPath() }]);
      expect(archiveEditorView.getFileState()).toBe("unmodified");
      expect(states).toEqual(["removed", "unmodified"]);
    });

    it("destroys the view when core.closeDeletedFileTabs is enabled", async () => {
      await condition(() => archiveEditorView.element.querySelectorAll(".entry").length > 0);
      lumine.config.set("core.closeDeletedFileTabs", true);
      spyOn(fs, "existsSync").and.returnValue(false);
      onDidChangeCallback([{ action: "deleted", path: archiveEditorView.getPath() }]);
      expect(lumine.workspace.getActivePaneItem()).toBeUndefined();
    });
  });

  describe("when the file is invalid", () => {
    beforeEach(async () => {
      await lumine.workspace.open("invalid.zip");
      archiveEditorView = lumine.workspace.getActivePaneItem();
      jasmine.attachToDOM(lumine.views.getView(lumine.workspace));
    });

    it("shows the error", async () => {
      await condition(() => archiveEditorView.refs.errorMessage.offsetHeight > 0);
      expect(archiveEditorView.refs.errorMessage.textContent.length).toBeGreaterThan(0);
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
      jasmine.attachToDOM(lumine.views.getView(lumine.workspace));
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
        expect(findEntryContainingText("adobe.pdf").querySelector(".file.icon").className).toBe(
          "file icon text pdf-icon document",
        );
        expect(findEntryContainingText("spacer.gif").querySelector(".file.icon").className).toBe(
          "file icon binary gif-icon image",
        );
        expect(findEntryContainingText("font.ttf").querySelector(".file.icon").className).toBe(
          "file icon binary ttf-icon font",
        );
      }

      it("displays default file-icons", async () => {
        await openFile();
        await condition(() => archiveEditorView.element.querySelectorAll(".entry").length > 0);
        expect(
          findEntryContainingText("adobe.pdf").querySelector(".file.icon.icon-file-pdf"),
        ).toExist();
        expect(
          findEntryContainingText("spacer.gif").querySelector(".file.icon.icon-file-media"),
        ).toExist();
        expect(
          findEntryContainingText("sunn.o").querySelector(".file.icon.icon-file-binary"),
        ).toExist();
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
        expect(icons.length).not.toBe(0);
      });

      // Archive entries never carried these before, so the CSS conventions
      // packages hook on could not reach them.
      it("writes data attributes on every entry", async () => {
        await openFile();
        await condition(() => archiveEditorView.element.querySelectorAll(".entry").length > 0);
        const icon = findEntryContainingText("adobe.pdf").querySelector(".file.icon");
        expect(icon.dataset.name).toBe("adobe.pdf");
        expect(icon.dataset.path).toContain("adobe.pdf");
      });

      // Installing a provider used to leave an already-open archive stale
      // until it was reopened.
      it("repaints an archive that is already open", async () => {
        await openFile();
        await condition(() => archiveEditorView.element.querySelectorAll(".entry").length > 0);
        provideIcons(() => Icon.classes(["late-arrival"]));
        expect(findEntryContainingText("adobe.pdf").querySelector(".file.late-arrival")).toExist();
      });
    });
  });
});
