const { CompositeDisposable, Disposable } = require("lumine");
const path = require("path");
const fs = require("fs");
const os = require("os");

const archive = require("./archive");
const TEMP_PREFIX = "lumine-archive-view-";

function extractionName(entry) {
  const name = entry.getName();
  if (
    typeof name !== "string" ||
    !name ||
    name === "." ||
    name === ".." ||
    path.basename(name) !== name ||
    name.includes("\0")
  )
    throw new Error("Invalid archive entry filename");
  if (
    process.platform === "win32" &&
    // eslint-disable-next-line no-control-regex -- Win32 disallows these control characters in filenames.
    (/[<>:"/\\|?*\u0001-\u001f]|[ .]$/.test(name) ||
      /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\s*\.|$)/i.test(name))
  )
    throw new Error("Invalid archive entry filename");
  return name;
}

module.exports = class FileView {
  constructor(parentView, indexInParentView, archivePath, entry, deferred = false) {
    this.parentView = parentView;
    this.root = parentView.root ?? parentView;
    this.depth = (parentView.depth ?? -1) + 1;
    this.indexInParentView = indexInParentView;
    this.archivePath = archivePath;
    this.entry = entry;
    this.destroyed = false;
    if (!deferred) this.mount();
  }

  mount() {
    if (this.element) return this.element;
    const document = this.root.element.ownerDocument;
    this.element = document.createElement("li");
    this.element.classList.add("list-item", "entry");
    this.element.tabIndex = -1;

    try {
      this.name = document.createElement("span");
      this.name.textContent = this.entry.getName();
      // An entry inside an archive is not on disk, so `virtual` keeps the
      // built-in provider from stat'ing a path that can never resolve.
      this.bindIcon();
      this.element.appendChild(this.name);

      this.element.onclick = (event) => {
        if (event.detail > 1 || this.destroyed || event.currentTarget !== this.element) return;
        this.openFile();
      };
      return this.element;
    } catch (error) {
      this.unmount();
      throw error;
    }
  }

  bindIcon() {
    this.iconDisposable?.dispose();
    this.iconDisposable = lumine.icons.applyTo(
      this.name,
      {
        path: path.join(this.archivePath, this.entry.getPath()),
        context: "archive-view",
        hints: { directory: false, virtual: true },
      },
      { classes: ["file"], name: this.entry.getName() },
    );
  }

  setArchivePath(nextPath) {
    if (this.destroyed || nextPath === this.archivePath) return;
    this.archivePath = nextPath;
    if (this.element) this.bindIcon();
  }

  // Scrolling only retires the DOM. An extraction belongs to the archive
  // entry and must survive until it finishes or the resource changes.
  unmount() {
    if (!this.element) return;
    this.iconDisposable?.dispose();
    this.iconDisposable = null;
    this.element.onclick = null;
    this.element.remove();
    if (!this.destroyed) this.element = this.name = null;
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.disposables?.dispose();
    this.unmount();
  }

  logError(message, error) {
    console.error(message, error?.stack ?? error);
  }

  async openFile() {
    const root = this.root;
    const workspace = lumine.workspace;
    const pane = workspace.paneForItem(root);
    const window = pane?.getContainer()?.getWindow();
    if (!window) return false;

    const version = root.resourceVersion;
    const archivePath = this.archivePath;
    const controller = new AbortController();
    const { signal } = controller;
    const current = () =>
      !signal.aborted &&
      !this.destroyed &&
      !root.destroyed &&
      !root.fileOperationDepth &&
      root.resourceVersion === version &&
      root.getPath() === archivePath &&
      !pane.isDestroyed() &&
      !window.isDestroyed() &&
      pane.getContainer()?.getWindow() === window &&
      workspace.paneForItem(root) === pane;
    if (!current()) return false;

    const presentation = new CompositeDisposable();
    const entryLifetime = new Disposable(() => {
      controller.abort();
      presentation.dispose();
    });
    this.disposables ??= new CompositeDisposable();
    this.disposables.add(entryLifetime);
    const releasePresentation = () => {
      this.disposables.remove(entryLifetime);
      presentation.dispose();
    };
    const retire = () => {
      this.disposables.remove(entryLifetime);
      entryLifetime.dispose();
    };
    let filePath;
    presentation.add(
      pane.onDidAddItem(({ item }) => {
        if (!filePath) return;
        const uri = item.getURI?.() ?? item.getUri?.() ?? item.getPath?.();
        if (typeof uri === "string" && path.relative(uri, filePath) === "") {
          // Adding this file can replace the pending archive itself.
          releasePresentation();
        }
      }),
      pane.onDidRemoveItem(({ item }) => {
        if (item === root) retire();
      }),
      pane.onWillDestroy(retire),
      pane.onDidChangeWindow(retire),
      window.onWillDestroy(retire),
      root.onWillRetireExtractions(retire),
      root.onDidChangePath(retire),
    );

    let tempDirectory;
    let opened = false;
    let failureContext = `Error reading from ${archivePath}`;
    try {
      const name = extractionName(this.entry);
      const decoder = await archive.load();
      if (!current()) return false;
      if (typeof decoder.pipeFile !== "function")
        throw new Error("Archive decoder cannot stream entries");
      failureContext = "Error creating extraction directory";
      tempDirectory = await fs.promises.mkdtemp(path.join(os.tmpdir(), TEMP_PREFIX));
      if (!current()) return false;
      const archiveDirectory = path.join(tempDirectory, path.basename(archivePath));
      failureContext = `Error creating archive directory ${archiveDirectory}`;
      await fs.promises.mkdir(archiveDirectory, { recursive: true });
      if (!current()) return false;
      filePath = path.join(archiveDirectory, name);
      failureContext = `Error extracting to ${filePath}`;
      await decoder.pipeFile(
        archivePath,
        this.entry.getPath(),
        fs.createWriteStream(filePath, { flags: "wx" }),
        { signal },
      );
      if (!current()) return false;
      failureContext = `Error opening ${filePath}`;
      opened = Boolean(await workspace.open(filePath, { pane, signal }));
      return opened;
    } catch (error) {
      if (current()) this.logError(failureContext, error);
      return false;
    } finally {
      try {
        releasePresentation();
      } finally {
        if (!opened) await this.cleanupTempDirectory(tempDirectory);
      }
    }
  }

  cleanupTempDirectory(directory) {
    if (!directory) return Promise.resolve();
    const target = path.resolve(directory);
    const parent = path.resolve(os.tmpdir());
    const equalPath = (a, b) =>
      process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
    if (!equalPath(path.dirname(target), parent) || !path.basename(target).startsWith(TEMP_PREFIX))
      return Promise.resolve();
    return fs.promises
      .rm(target, { recursive: true, force: true, maxRetries: 3 })
      .catch((error) => {
        this.logError(`Error cleaning cancelled extraction ${target}`, error);
      });
  }

  select() {
    if (this.destroyed) return;
    this.root.selectFile(this);
  }
};
