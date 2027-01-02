const fs = require("fs");
const path = require("path");
const { CompositeDisposable, Disposable, Emitter, watchFile } = require("lumine");
const etch = require("@lumine-code/etch");
const { dom } = etch;

// This installed Etch copy has its own scheduler. Set it when the view loads,
// before the first render, rather than loading Etch during package bootstrap.
etch.setScheduler(lumine.views);

const archive = require("./archive");
const { formatCount, formatFileSize } = require("./format-summary");
const FileView = require("./file-view");
const DirectoryView = require("./directory-view");
const ArchiveRows = require("./archive-rows");

// Archive entries describe paths and types, not file contents. A rebuild
// with the same ordered listing needs a new extraction revision but no DOM.
function sameListing(views, entries) {
  if (views.length !== entries.length) return false;
  const incoming = DirectoryView.walk(entries);
  for (const view of DirectoryView.walk(views)) {
    const entry = incoming.next().value;
    if (
      view.destroyed ||
      !entry ||
      view instanceof DirectoryView !== entry.isDirectory() ||
      view.entry.type !== entry.type ||
      view.entry.getPath() !== entry.getPath() ||
      view.entry.getName() !== entry.getName() ||
      (view.entries && view.entries.length !== entry.children.length)
    )
      return false;
  }
  return incoming.next().done;
}

module.exports = class ArchiveEditorView {
  constructor(archivePath, { entries, viewState } = {}) {
    this.disposables = new CompositeDisposable();
    this.emitter = new Emitter();
    this.path = archivePath;
    this.fileState = fs.existsSync(this.path) ? "unmodified" : "removed";
    this.fileOperationDepth = 0;
    this.fileSubscriptions = new CompositeDisposable();
    this.observedDiskFingerprint = this.diskFingerprint();
    this.resourceVersion = 0;
    this.requestGeneration = 0;
    this.currentRequest = null;
    this.loaded = false;
    this.destroyed = false;
    this.entries = [];
    this.selectedFile = null;
    this.summary = "";
    etch.initialize(this);

    // Keep the focusable scrollport inside a neutral pane root. Core can then
    // retain the tree's layout while another tab is active.
    this.paneElement = this.element.ownerDocument.createElement("div");
    this.paneElement.setAttribute("data-retain-pane-layout", "");
    this.paneElement.appendChild(this.element);
    this.paneElement.focus = (options) => {
      if (this.scrollReset) this.resetScrollPosition();
      this.element.focus(options);
    };

    this.watchFile();
    this.disposables.add(
      lumine.workspace.registerFileDocument({
        owner: this,
        getPath: () => this.path,
        setPath: (nextPath) => this.setPath(nextPath),
        beginFileOperation: () => {
          this.fileOperationDepth++;
          this.emitter.emit("will-retire-extractions");
          this.needsFileRefresh = true;
          this.cancelRequest();
        },
        endFileOperation: () => {
          this.fileOperationDepth--;
          this.reconcileFile();
        },
      }),
    );

    const focusHandler = () => this.focusSelectedFile();
    const clickHandler = (event) => {
      if (event.target.closest(".list-item")) return;
      this.clearSelection();
      this.element.focus();
    };

    this.element.addEventListener("focus", focusHandler);
    this.element.addEventListener("click", clickHandler);
    if (typeof lumine.scrollbars.createPageScroller === "function") {
      this.navigation = lumine.scrollbars.bindNavigation(this.element, {
        wheel: true,
        stepsOnly: true,
        onScroll: () => this.rowWindow?.viewport.refresh(),
      });
      this.disposables.add(this.navigation);
    }
    this.disposables.add(
      new Disposable(() => {
        this.element.removeEventListener("focus", focusHandler);
        this.element.removeEventListener("click", clickHandler);
      }),
      lumine.commands.add(this.element, {
        "core:confirm": () => this.visibleSelectedFile()?.openFile(),
        "core:move-down": () => this.moveSelection(1),
        "core:move-up": () => this.moveSelection(-1),
      }),
    );
    if (entries) {
      this.createTreeEntries(entries);
      this.restoreViewState(viewState);
    } else {
      this.pendingViewState = viewState;
      this.refresh();
    }
  }

  update() {}

  getElement() {
    return this.paneElement;
  }

  createFileWatcher(filePath) {
    const file = watchFile(filePath);
    const watcher = { file, subscriptions: new CompositeDisposable(file), changed: false };
    const reconcile = () => {
      if (this.file === file) this.reconcileFile(true);
      else watcher.changed = true;
    };
    try {
      watcher.subscriptions.add(
        file.onDidChange(reconcile),
        file.onDidInvalidate(reconcile),
        file.onDidError((error) => {
          if (this.file === file) console.error("Unable to watch archive", error);
          else watcher.error = error;
        }),
      );
      // Staging can fail before a caller reaches the ready await.
      watcher.ready = Promise.resolve(file.ready);
      watcher.ready.catch(() => {});
      return watcher;
    } catch (error) {
      watcher.subscriptions.dispose();
      throw error;
    }
  }

  installFileWatcher(watcher) {
    const oldSubscriptions = this.fileSubscriptions;
    this.file = watcher.file;
    this.fileSubscriptions = watcher.subscriptions;
    this.watcherReady = watcher.ready;
    oldSubscriptions.dispose();
    watcher.ready.then(
      () => {
        if (this.file === watcher.file) this.reconcileFile(watcher.changed);
      },
      () => {},
    );
  }

  watchFile() {
    this.installFileWatcher(this.createFileWatcher(this.path));
  }

  setPath(nextPath) {
    if (nextPath === this.path) return;
    const watcher = this.createFileWatcher(nextPath);
    const oldURI = this.getURI();
    this.cancelRequest();
    this.cancelScrollRestore();
    this.resourceVersion++;
    this.path = nextPath;
    this.observedDiskFingerprint = this.diskFingerprint();
    this.installFileWatcher(watcher);
    for (const entry of this.entries) entry.setArchivePath(nextPath);
    this.publishPathChange(oldURI);
    if (!this.destroyed && this.file === watcher.file) this.refresh();
  }

  publishPathChange(oldURI) {
    const file = this.file;
    const newURI = this.getURI();
    if (newURI !== oldURI) {
      // Path observers can synchronously reopen an item by its new URI.
      this.emitter.emit("did-change-uri", { oldURI, newURI });
      if (this.destroyed || this.file !== file) return;
      this.emitter.emit("did-change-path", newURI);
    }
    if (!this.destroyed && this.file === file) this.emitter.emit("did-change-title");
  }

  onDidChangePath(callback) {
    return this.emitter.on("did-change-path", callback);
  }

  onWillRetireExtractions(callback) {
    return this.emitter.on("will-retire-extractions", callback);
  }

  onDidChangeURI(callback) {
    return this.emitter.on("did-change-uri", callback);
  }

  diskFingerprint() {
    try {
      return this.fingerprintForStats(fs.statSync(this.path));
    } catch {
      return null;
    }
  }

  fingerprintForStats(stats) {
    return `${stats.mtimeMs}:${stats.size}`;
  }

  matchesFileRevision(filePath, stats) {
    const current = fs.statSync(filePath);
    if (!current.isFile()) throw new Error("Archive path is not a file");
    return this.fingerprintForStats(current) === this.fingerprintForStats(stats);
  }

  reconcileFile(force = false) {
    if (this.destroyed) return;
    if (this.fileOperationDepth) {
      this.needsFileRefresh = true;
      return;
    }
    if (this.currentRequest?.kind === "replace" && !this.currentRequest.controller.signal.aborted) {
      this.currentRequest.deferredRefreshFile = this.file;
      return;
    }
    const exists = fs.existsSync(this.path);
    const fingerprint = exists ? this.diskFingerprint() : null;
    force ||= this.needsFileRefresh;
    this.needsFileRefresh = false;
    if (!force && fingerprint === this.observedDiskFingerprint) return;
    this.observedDiskFingerprint = fingerprint;
    this.setFileState(exists ? "unmodified" : "removed");
    if (exists) return this.refresh();
  }

  render() {
    return dom(
      "div",
      { className: "archive-editor", tabIndex: "-1", attributes: { "data-scrollbar": "auto" } },
      dom(
        "div",
        { className: "archive-container" },
        dom(
          "div",
          {
            ref: "loadingMessage",
            className: `padded icon ${lumine.icons.classNameFor("hourglass")} text-info loading-indicator`,
          },
          `Loading archive\u2026`,
        ),
        dom("div", {
          ref: "errorMessage",
          className: `padded icon ${lumine.icons.classNameFor("alert")} text-error`,
        }),
        dom(
          "div",
          { className: "inset-panel" },
          dom("ol", {
            ref: "tree",
            className: "archive-tree padded list-tree has-collapsable-children",
          }),
        ),
      ),
    );
  }

  copy({ signal } = {}) {
    signal?.throwIfAborted();
    if (this.destroyed) throw new Error("Cannot copy a destroyed archive view");
    return new ArchiveEditorView(this.path, {
      entries: this.loaded ? this.entries.map((entry) => entry.entry) : undefined,
      viewState: this.captureViewState(),
    });
  }

  getPaneItemRevision() {
    return this.resourceVersion;
  }

  captureViewState() {
    const collapsedPaths = [];
    for (const view of DirectoryView.walk(this.entries)) {
      if (view instanceof DirectoryView && view.collapsed)
        collapsedPaths.push(view.entry.getPath());
    }
    const pending = this.scrollRestore?.archivePath === this.path ? this.scrollRestore : null;
    return {
      collapsedPaths,
      selectedPath: this.selectedFile?.entry.getPath(),
      scrollTop:
        pending && this.element.scrollTop === pending.scrollTop
          ? pending.desiredScrollTop
          : this.element.scrollTop,
      scrollLeft:
        pending && this.element.scrollLeft === pending.scrollLeft
          ? pending.desiredScrollLeft
          : this.element.scrollLeft,
      treeScrollTop:
        pending && this.refs.tree.scrollTop === pending.treeScrollTop
          ? pending.desiredTreeScrollTop
          : this.refs.tree.scrollTop,
    };
  }

  restoreViewState(state) {
    if (!state) return;
    const collapsed = new Set(state.collapsedPaths);
    let changed = false;
    for (const view of DirectoryView.walk(this.entries)) {
      if (view instanceof DirectoryView) {
        const next = collapsed.has(view.entry.getPath());
        if (next !== view.collapsed) {
          view.collapsed = next;
          changed = true;
        }
      } else if (view.entry.getPath() === state.selectedPath) {
        this.selectedFile = view;
        view.element?.classList.add("selected");
        view.element?.setAttribute("aria-current", "true");
      }
    }
    // The initial projection already has the expanded rows and measured
    // names. Only folding a folder changes it when copying a large archive.
    if (changed) this.rowWindow?.refresh();
    else if (this.rowWindow && this.selectedFile) {
      const { viewport } = this.rowWindow;
      viewport.ensure(viewport.indexOf(this.selectedFile));
    }
    this.cancelScrollRestore();
    const archivePath = this.path;
    const scrollTop = this.element.scrollTop;
    const scrollLeft = this.element.scrollLeft;
    const treeScrollTop = this.refs.tree.scrollTop;
    const token = (this.scrollRestore = {
      archivePath,
      scrollTop,
      scrollLeft,
      treeScrollTop,
      desiredScrollTop: state.scrollTop,
      desiredScrollLeft: state.scrollLeft ?? 0,
      desiredTreeScrollTop: state.treeScrollTop,
    });
    const restore = () => {
      if (this.scrollRestore !== token) return;
      if (this.destroyed || this.path !== archivePath) return this.cancelScrollRestore();
      // Copying can finish before the destination is attached to a pane.
      if (!this.element.checkVisibility()) {
        if (!this.scrollRestoreObserver) {
          this.scrollRestoreObserver = new this.element.ownerDocument.defaultView.ResizeObserver(
            restore,
          );
          this.scrollRestoreObserver.observe(this.element);
        }
        return;
      }
      this.cancelScrollRestore();
      if (
        this.element.scrollTop !== scrollTop ||
        this.element.scrollLeft !== scrollLeft ||
        this.refs.tree.scrollTop !== treeScrollTop
      )
        return;
      this.navigation?.interrupt();
      this.element.scrollTo(token.desiredScrollLeft, state.scrollTop);
      this.refs.tree.scrollTop = state.treeScrollTop;
      this.rowWindow?.viewport.refresh();
    };
    this.scrollRestoreUpdate = lumine.views.updateDocument(restore);
  }

  cancelScrollRestore() {
    this.scrollRestoreUpdate?.dispose();
    this.scrollRestoreObserver?.disconnect();
    this.scrollRestoreObserver = this.scrollRestoreUpdate = this.scrollRestore = null;
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.cancelScrollRestore();
    this.scrollReset?.disconnect();
    this.scrollReset = null;
    this.resourceVersion++;
    this.cancelRequest();
    this.fileSubscriptions.dispose();
    this.clearSelection();
    this.rowWindow?.dispose();
    this.rowWindow = null;
    this.disposeEntries(this.entries);
    this.entries = [];
    this.disposables.dispose();
    this.emitter.emit("did-destroy");
    this.emitter.dispose();
    etch.destroy(this);
  }

  isDestroyed() {
    return this.destroyed;
  }

  onDidDestroy(callback) {
    return this.emitter.on("did-destroy", callback);
  }

  onDidChangeTitle(callback) {
    return this.emitter.on("did-change-title", callback);
  }

  getFileState() {
    return this.fileState;
  }

  onDidChangeFileState(callback) {
    return this.emitter.on("did-change-file-state", callback);
  }

  setFileState(fileState) {
    if (fileState === this.fileState) return;
    this.fileState = fileState;
    this.emitter.emit("did-change-file-state", fileState);
  }

  serialize() {
    return {
      deserializer: this.constructor.name,
      path: this.path,
      viewState: this.captureViewState(),
    };
  }

  getPath() {
    return this.path;
  }

  getTitle() {
    return this.path ? path.basename(this.path) : "untitled";
  }

  getURI() {
    return this.path;
  }

  canReplaceArchive() {
    return !this.destroyed && this.fileState === "unmodified" && this.fileOperationDepth === 0;
  }

  cancelRequest() {
    this.currentRequest?.controller.abort();
  }

  beginRequest(kind, signal) {
    const previous = this.currentRequest;
    this.cancelRequest();
    const request = {
      kind,
      generation: ++this.requestGeneration,
      controller: new AbortController(),
      deferredRefreshFile:
        previous?.deferredRefreshFile || (previous?.kind === "refresh" ? this.file : null),
    };
    const abort = () => request.controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    request.dispose = () => signal?.removeEventListener("abort", abort);
    this.currentRequest = request;
    if (signal?.aborted || this.destroyed) abort();
    return request;
  }

  assertRequest(request) {
    if (
      this.destroyed ||
      this.fileOperationDepth ||
      request !== this.currentRequest ||
      request.generation !== this.requestGeneration ||
      request.controller.signal.aborted
    ) {
      throw new DOMException("Archive load was cancelled", "AbortError");
    }
  }

  waitForRequest(value, request) {
    this.assertRequest(request);
    return new Promise((resolve, reject) => {
      const signal = request.controller.signal;
      const abort = () => {
        signal.removeEventListener("abort", abort);
        reject(new DOMException("Archive load was cancelled", "AbortError"));
      };
      signal.addEventListener("abort", abort, { once: true });
      Promise.resolve(value).then(
        (result) => {
          signal.removeEventListener("abort", abort);
          resolve(result);
        },
        (error) => {
          signal.removeEventListener("abort", abort);
          reject(error);
        },
      );
    });
  }

  finishRequest(request) {
    request.dispose();
    request.controller.abort();
    if (this.currentRequest === request) this.currentRequest = null;
  }

  readArchiveEntries(filePath, request) {
    return new Promise((resolve, reject) => {
      // The pinned archive library exposes no cancellation handle. A cancelled
      // request stops awaiting this promise and never touches the view later.
      archive.list(
        filePath,
        { tree: true },
        (error, entries) => {
          if (error) reject(error instanceof Error ? error : new Error(String(error)));
          else resolve(entries);
        },
        () => !this.destroyed && !request.controller.signal.aborted,
      );
    });
  }

  async stageArchive(filePath, request, watcher) {
    while (true) {
      if (watcher) watcher.changed = false;
      const [entries, stats] = await this.waitForRequest(
        Promise.all([
          this.readArchiveEntries(filePath, request),
          fs.promises.stat(filePath),
          watcher ? watcher.ready : this.watcherReady,
        ]),
        request,
      );
      this.assertRequest(request);
      if (watcher?.error) throw watcher.error;
      if (!stats.isFile()) throw new Error("Archive path is not a file");
      if (watcher?.changed) continue;
      if (request.kind === "refresh" && this.loaded && sameListing(this.entries, entries))
        return { stats };
      const tree = this.stageTreeEntries(entries, filePath);
      try {
        this.assertRequest(request);
        if (watcher?.error) throw watcher.error;
        if (watcher?.changed || !this.matchesFileRevision(filePath, stats)) {
          this.disposeEntries(tree.entries);
          continue;
        }
        tree.summary = this.summaryForEntries(tree.entries, stats.size);
        return { tree, stats };
      } catch (error) {
        this.disposeEntries(tree.entries);
        throw error;
      }
    }
  }

  async replaceArchive(filePath, { signal } = {}) {
    if (!this.canReplaceArchive()) return false;
    const request = this.beginRequest("replace", signal);
    this.resourceVersion++;
    let watcher,
      staged,
      committed = false;
    try {
      // Streams belong to the previous resource, even if staging the next
      // archive fails and the previous tree remains on screen.
      this.emitter.emit("will-retire-extractions");
      this.assertRequest(request);
      watcher = this.createFileWatcher(filePath);
      do {
        if (staged) {
          this.disposeEntries(staged.tree.entries);
          staged = null;
        }
        staged = await this.stageArchive(filePath, request, watcher);
        this.assertRequest(request);
      } while (!this.matchesFileRevision(filePath, staged.stats));
      if (!this.canReplaceArchive())
        throw new DOMException("Archive load was cancelled", "AbortError");
      const oldURI = this.getURI();
      this.path = filePath;
      this.observedDiskFingerprint = this.fingerprintForStats(staged.stats);
      this.installFileWatcher(watcher);
      this.commitTreeEntries(staged.tree, { resetScroll: true, oldURI });
      committed = true;
      return true;
    } catch (error) {
      if (error.name !== "AbortError" && !request.controller.signal.aborted && !this.destroyed) {
        lumine.notifications.addError("Unable to open archive", {
          detail: error.message,
          persistent: true,
        });
      }
      throw error;
    } finally {
      if (!committed) {
        if (staged) this.disposeEntries(staged.tree.entries);
        watcher?.subscriptions.dispose();
      }
      const reconcile =
        this.currentRequest === request && request.deferredRefreshFile === this.file;
      this.finishRequest(request);
      if (reconcile && !this.destroyed) await this.reconcileFile(true);
    }
  }

  async refresh() {
    if (this.destroyed) return false;
    if (this.fileOperationDepth) {
      this.needsFileRefresh = true;
      return false;
    }
    if (this.currentRequest?.kind === "replace" && !this.currentRequest.controller.signal.aborted) {
      this.currentRequest.deferredRefreshFile = this.file;
      return false;
    }
    const request = this.beginRequest("refresh");
    let staged,
      committed = false;
    if (!this.loaded) {
      this.refs.tree.style.display = "none";
      this.refs.loadingMessage.style.display = "";
      this.refs.errorMessage.style.display = "none";
    }
    try {
      do {
        if (staged?.tree) {
          this.disposeEntries(staged.tree.entries);
          staged = null;
        }
        staged = await this.stageArchive(this.path, request);
        this.assertRequest(request);
      } while (!this.matchesFileRevision(this.path, staged.stats));
      if (!staged.tree) {
        this.emitter.emit("will-retire-extractions");
        this.assertRequest(request);
      }
      this.observedDiskFingerprint = this.fingerprintForStats(staged.stats);
      this.commitTreeEntries(
        staged.tree ?? {
          entries: this.entries,
          summary: this.summaryForEntries(this.entries, staged.stats.size),
        },
      );
      committed = true;
      this.setFileState("unmodified");
      return true;
    } catch (error) {
      if (error.name !== "AbortError" && this.currentRequest === request && !this.destroyed) {
        const detail = error.message ? `: ${error.message}` : "";
        this.refs.errorMessage.textContent = `Reading the archive file failed${detail}`;
        this.refs.errorMessage.style.display = "";
        this.refs.loadingMessage.style.display = "none";
      }
      return false;
    } finally {
      if (staged?.tree && !committed) this.disposeEntries(staged.tree.entries);
      this.finishRequest(request);
    }
  }

  stageTreeEntries(entries, archivePath) {
    const views = [];
    const fragment = this.element.ownerDocument.createDocumentFragment();
    try {
      const windowed = ArchiveRows.needed(entries);
      const counts = DirectoryView.populate(
        this,
        archivePath,
        entries,
        views,
        windowed ? null : fragment,
      );
      const top = this.currentRequest?.kind === "replace" ? 0 : this.element.scrollTop;
      const rowWindow = windowed ? new ArchiveRows(this, views, top) : null;
      return { entries: views, fragment, rowWindow, counts };
    } catch (error) {
      this.disposeEntries(views);
      throw error;
    }
  }

  disposeEntries(entries) {
    for (const entry of entries) {
      try {
        entry.destroy();
      } catch (error) {
        console.error("Unable to dispose archive entry", error);
      }
    }
  }

  resetScrollPosition() {
    // A scroll assignment has no effect while an ancestor has display:none.
    // Apply it on the first visible layout, even if this pane stays unfocused.
    if (!this.element.checkVisibility()) {
      if (!this.scrollReset) {
        this.scrollReset = new ResizeObserver(() => {
          if (this.scrollReset) this.resetScrollPosition();
        });
        this.scrollReset.observe(this.element);
      }
      return;
    }
    this.scrollReset?.disconnect();
    this.scrollReset = null;
    this.element.scrollTo(0, 0);
    this.refs.tree.scrollTo(0, 0);
    this.rowWindow?.viewport.refresh();
  }

  commitTreeEntries(tree, { resetScroll = false, oldURI } = {}) {
    const hadFocus = this.element.contains(this.element.ownerDocument.activeElement);
    const oldEntries = this.entries;
    const top = resetScroll || !tree.rowWindow ? 0 : this.element.scrollTop;
    this.resourceVersion++;
    if (tree.fragment) {
      this.clearSelection();
      this.rowWindow?.dispose();
      this.rowWindow = tree.rowWindow;
      this.entries = tree.entries;
      this.counts = tree.counts;
      this.refs.tree.replaceChildren(tree.fragment);
    }
    this.loaded = true;
    this.refs.tree.style.display = "";
    this.refs.loadingMessage.style.display = "none";
    this.refs.errorMessage.style.display = "none";
    if (tree.fragment) this.rowWindow?.attach(top);
    if (resetScroll) {
      this.pendingViewState = null;
      this.cancelScrollRestore();
      this.resetScrollPosition();
    }
    if (tree.fragment) this.disposeEntries(oldEntries);
    const summaryChanged = this.summary !== tree.summary;
    this.summary = tree.summary;
    if (oldURI !== undefined) this.publishPathChange(oldURI);
    if (this.destroyed || this.entries !== tree.entries) return;
    this.emitter.emit("did-change-metadata");
    if (summaryChanged) this.emitter.emit("did-change-summary", tree.summary);
    if (this.pendingViewState) {
      this.restoreViewState(this.pendingViewState);
      this.pendingViewState = null;
    }
    if (tree.fragment && hadFocus) this.element.focus();
  }

  createTreeEntries(entries) {
    const tree = this.stageTreeEntries(entries, this.path);
    tree.summary = this.summaryForEntries(tree.entries);
    this.commitTreeEntries(tree);
  }

  updateSummary() {
    this.setSummary(this.summaryForEntries(this.entries));
  }

  summaryForEntries(entries, fileSize) {
    const fileCount = entries.filter((entry) => entry instanceof FileView).length;
    const fileLabel = fileCount === 1 ? "1 file" : `${formatCount(fileCount)} files`;

    const directoryCount = entries.filter((entry) => entry instanceof DirectoryView).length;
    const directoryLabel =
      directoryCount === 1 ? "1 folder" : `${formatCount(directoryCount)} folders`;

    if (fileSize == null) {
      try {
        fileSize = fs.statSync(this.path)?.size;
      } catch {
        // The summary can still render when the archive path is unavailable.
      }
    }
    if (fileSize == null) fileSize = -1;
    return `${formatFileSize(fileSize)} with ${fileLabel} and ${directoryLabel}`;
  }

  getSummary() {
    return this.summary;
  }

  getMetadata({ signal } = {}) {
    signal?.throwIfAborted();
    if (this.destroyed || !this.loaded) return [];
    // The full listing changes only at publication. Opening Metadata or
    // switching back to this tab does not need another tree traversal.
    const { files, directories } = this.counts;
    return [
      {
        id: "archive",
        title: "Archive",
        rows: [
          { id: "files", label: "Files", value: files },
          { id: "directories", label: "Folders", value: directories },
        ],
      },
    ];
  }

  onDidChangeMetadata(callback) {
    return this.emitter.on("did-change-metadata", () => callback());
  }

  setSummary(summary) {
    if (summary === this.summary) return;
    this.summary = summary;
    this.emitter.emit("did-change-summary", summary);
  }

  onDidChangeSummary(callback) {
    return this.emitter.on("did-change-summary", callback);
  }

  visibleSelectedFile() {
    const file = this.selectedFile;
    if (!file?.element || file.destroyed) return;
    // Small archives keep folded children in the DOM. Keep their position
    // for the next arrow key but never open or focus a hidden child.
    for (let folder = file.parentView; folder && folder !== this; folder = folder.parentView)
      if (folder.collapsed) return;
    return file;
  }

  focusSelectedFile() {
    const file = this.visibleSelectedFile();
    if (!file) return false;
    // A user may have scrolled away from the selection before leaving the tab.
    file.element.focus({ preventScroll: true });
    return true;
  }

  selectFile(file) {
    this.clearSelection();
    this.selectedFile = file;
    this.navigation?.interrupt();
    if (this.rowWindow) {
      const { viewport } = this.rowWindow;
      viewport.reveal(viewport.indexOf(file));
    }
    if (!file.element) return;
    file.element.classList.add("selected");
    file.element.setAttribute("aria-current", "true");
    file.element.focus();
  }

  clearSelection() {
    if (!this.selectedFile) return;
    this.selectedFile.element?.classList.remove("selected");
    this.selectedFile.element?.setAttribute("aria-current", "false");
    this.selectedFile = null;
  }

  moveSelection(direction) {
    lumine.scrollbars.reveal(this.element);
    const rows = this.rowWindow?.rows ?? Array.from(DirectoryView.walk(this.entries, true));
    // When the selection is folded, resume outside its nearest visible folder.
    let index = direction > 0 ? -1 : rows.length;
    for (let view = this.selectedFile; view && view !== this; view = view.parentView) {
      const position = this.rowWindow?.viewport.indexOf(view) ?? rows.indexOf(view);
      if (position >= 0) {
        index = position;
        break;
      }
    }
    for (let i = index + direction; i >= 0 && i < rows.length; i += direction) {
      if (rows[i] instanceof FileView) {
        rows[i].select();
        return;
      }
    }
  }

  focus() {
    if (!this.focusSelectedFile()) this.element.focus();
  }
};
