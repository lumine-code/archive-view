const path = require("node:path");
const FileView = require("./file-view");

module.exports = class DirectoryView {
  constructor(parentView, indexInParentView, archivePath, entry, deferred = false) {
    this.parentView = parentView;
    this.root = parentView.root ?? parentView;
    this.depth = (parentView.depth ?? -1) + 1;
    this.indexInParentView = indexInParentView;
    this.archivePath = archivePath;
    this.entry = entry;
    this.entries = [];
    this.destroyed = false;
    this._collapsed = false;
    if (!deferred) {
      try {
        this.mount();
        DirectoryView.populate(this, archivePath, entry.children, this.entries, this.createList());
      } catch (error) {
        this.destroy();
        throw error;
      }
    }
  }

  // The model is the same at every size. Small trees can also construct
  // their nested lists here. An explicit stack avoids recursion on deep paths.
  static populate(parent, archivePath, entries, views, body) {
    const stack = [{ parent, entries, views, body }];
    const counts = { files: 0, directories: 0 };
    while (stack.length) {
      const current = stack.at(-1);
      const index = current.views.length;
      if (index === current.entries.length) {
        stack.pop();
        continue;
      }
      const entry = current.entries[index];
      const Type = entry.isDirectory() ? DirectoryView : FileView;
      const view = new Type(current.parent, index, archivePath, entry, true);
      current.views.push(view);
      if (current.body) current.body.append(view.mount());
      if (view.entries) {
        counts.directories++;
        stack.push({
          parent: view,
          entries: entry.children,
          views: view.entries,
          body: current.body && view.createList(),
        });
      } else counts.files++;
    }
    return counts;
  }

  static *walk(entries, visibleOnly = false) {
    const stack = [entries.values()];
    while (stack.length) {
      const { value: view, done } = stack.at(-1).next();
      if (done) {
        stack.pop();
        continue;
      }
      const children = view.entries ?? view.children;
      if (children && !(visibleOnly && view.collapsed)) stack.push(children.values());
      yield view;
    }
  }

  createList() {
    this.entriesTree = this.element.ownerDocument.createElement("ol");
    this.entriesTree.classList.add("list-tree");
    this.element.append(this.entriesTree);
    return this.entriesTree;
  }

  get collapsed() {
    return this.element?.classList.contains("collapsed") ?? this._collapsed;
  }

  set collapsed(value) {
    this._collapsed = value;
    this.element?.classList.toggle("collapsed", value);
    this.element?.setAttribute(
      "aria-roledescription",
      value ? "Collapsed folder" : "Expanded folder",
    );
  }

  mount() {
    if (this.element) return this.element;
    const document = this.root.element.ownerDocument;
    this.element = document.createElement("li");
    this.element.className = "list-nested-item entry";
    this.collapsed = this._collapsed;
    const label = document.createElement("span");
    label.className = "list-item";
    label.onclick = (event) => {
      event.stopPropagation();
      event.preventDefault();
      if (event.detail > 1 || this.destroyed || event.currentTarget !== this.element?.firstChild)
        return;
      this.collapsed = !this.collapsed;
      this.root.rowWindow?.refresh();
    };
    this.entrySpan = document.createElement("span");
    this.entrySpan.textContent = this.entry.getName();
    label.append(this.entrySpan);
    this.element.append(label);
    try {
      this.bindIcon();
      return this.element;
    } catch (error) {
      this.unmount();
      throw error;
    }
  }

  bindIcon() {
    this.iconDisposable?.dispose();
    this.iconDisposable = lumine.icons.applyTo(
      this.entrySpan,
      {
        path: path.join(this.archivePath, this.entry.getPath()),
        context: "archive-view",
        hints: { directory: true, virtual: true },
      },
      { classes: ["directory"], name: this.entry.getName() },
    );
  }

  setArchivePath(nextPath) {
    if (this.destroyed || nextPath === this.archivePath) return;
    for (const view of DirectoryView.walk([this])) {
      view.archivePath = nextPath;
      if (!view.destroyed && view.element) view.bindIcon();
    }
  }

  unmount() {
    if (!this.element) return;
    this._collapsed = this.collapsed;
    if (this.element.firstChild) this.element.firstChild.onclick = null;
    this.iconDisposable?.dispose();
    this.iconDisposable = null;
    this.element.remove();
    if (!this.destroyed) this.element = this.entrySpan = null;
  }

  destroy() {
    if (this.destroyed) return;
    for (const view of DirectoryView.walk([this])) {
      if (view instanceof FileView) view.destroy();
      else {
        view.destroyed = true;
        view.unmount();
        view.entries = [];
      }
    }
  }
};
