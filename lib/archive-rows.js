const { ListGeometry, ListViewport } = require("lumine");
const DirectoryView = require("./directory-view");

const MARGIN = 12;

function setGeometry(viewport, geometry) {
  if (viewport.setGeometry) return viewport.setGeometry(geometry);
  // Compatibility with editors predating ListViewport.setGeometry.
  const top = viewport.port.scrollTop;
  const origin = viewport.origin;
  const anchor = top > 0 && viewport.geometry.anchor(top - origin);
  const target = anchor ? origin + geometry.restore(anchor) : top;
  viewport.estimate = geometry.estimate;
  viewport.geometry = geometry;
  viewport.update(true, target);
  if (top !== target) viewport.port.scrollTop = target;
}

module.exports = class ArchiveRows {
  static needed(entries) {
    let count = 0;
    for (const _entry of DirectoryView.walk(entries)) {
      if (++count > 300) return true;
    }
    return false;
  }

  constructor(owner, entries, top) {
    this.owner = owner;
    this.entries = entries;
    this.rows = Array.from(DirectoryView.walk(entries, true));
    this.widths = owner.element.ownerDocument.createElement("div");
    this.widths.className = "archive-widths";
    this.widths.setAttribute("aria-hidden", "true");
    this.prepareWidths();

    // Bind the incoming icons offscreen. If a provider fails, the current
    // archive, its scroll position and its watcher are still untouched.
    this.initialEstimate = owner.rowWindow?.viewport?.estimate ?? 26;
    const height = owner.element.clientHeight || 480;
    const geometry = new ListGeometry(this.rows.length, this.initialEstimate);
    const { start, end } = geometry.range(
      Math.min(top, Math.max(0, geometry.height - height)),
      height,
      MARGIN + 2,
    );
    this.prepared = this.rows.slice(start, end);
    if (this.fileSample) this.prepared.push(this.fileSample);
    if (this.folderSample) this.prepared.push(this.folderSample);
    for (const row of this.prepared) row.mount();
  }

  // Measure whole runs in the inherited font, including names outside the
  // window. Neither scrolling nor changing focus rebuilds these text runs.
  prepareWidths() {
    const levels = new Map();
    this.fileSample = this.folderSample = null;
    for (const row of this.rows) {
      if (row.entries) this.folderSample ??= row;
      else this.fileSample ??= row;
      let names = levels.get(row.depth);
      if (!names) levels.set(row.depth, (names = []));
      names.push(
        row.entry
          .getName()
          .replace(/[\t\r\n ]+/g, " ")
          .replace(/ $/, ""),
      );
    }
    const fragment = this.widths.ownerDocument.createDocumentFragment();
    for (const [depth, names] of levels) {
      const group = this.widths.ownerDocument.createElement("div");
      group.style.setProperty("--archive-depth", depth);
      group.textContent = names.join("\n");
      fragment.append(group);
    }
    this.widths.replaceChildren(fragment);
  }

  attach(top) {
    const {
      element: port,
      refs: { tree },
    } = this.owner;
    tree.before(this.widths);
    // Keep the native list semantics. Tree widgets own paging keys, whereas
    // archive rows share the scrollport's keyboard navigation.
    tree.classList.add("windowed");
    tree.setAttribute("aria-label", "Archive contents");
    this.viewport = new ListViewport(port, tree, {
      estimate: this.initialEstimate,
      margin: MARGIN,
      spacer: () => tree.ownerDocument.createElement("li"),
      pinned: () => [this.owner.selectedFile, this.fileSample, this.folderSample],
      mount: (row) => {
        const element = row.mount();
        element.style.setProperty("--archive-depth", row.depth);
        element.setAttribute("aria-level", row.depth + 1);
        element.setAttribute("aria-posinset", row.indexInParentView + 1);
        element.setAttribute("aria-setsize", row.parentView.entries.length);
        if (!row.entries) {
          const selected = row === this.owner.selectedFile;
          element.classList.toggle("selected", selected);
          element.setAttribute("aria-current", String(selected));
        }
        // The key is the entry object. Folding can move it, never reassign it.
        return { element, rebind() {}, destroy: () => row.unmount() };
      },
    });
    this.viewport.setItems(this.rows, { scrollTop: top });
    for (const row of this.prepared) if (!tree.contains(row.element)) row.unmount();
    this.prepared = null;
    this.registration = lumine.views.addWindowParticipant(tree, this);
  }

  // A file and a folder can have different line boxes at the same font size.
  // Keep one of each mounted so the theme supplies both real measurements.
  observeRows() {
    const owner = this.widths.ownerDocument.defaultView;
    this.heightObserver?.disconnect();
    const observer = new owner.ResizeObserver(() => {
      if (!this.viewport.disposed && observer === this.heightObserver) this.measureRows();
    });
    this.heightObserver = observer;
    for (const sample of [this.fileSample, this.folderSample]) {
      if (sample) observer.observe(sample.element, { box: "border-box" });
    }
    this.measureRows(true);
  }

  measureRows(projectionChanged = false) {
    const file = this.fileSample?.element?.getBoundingClientRect().height;
    const folder = this.folderSample?.element?.getBoundingClientRect().height;
    const estimate = file || folder;
    if (!estimate) return;
    const mixed = folder && folder !== estimate;
    if (this.fileHeight === file && this.folderHeight === folder && !(projectionChanged && mixed))
      return;
    this.fileHeight = file;
    this.folderHeight = folder;
    const geometry = new ListGeometry(this.rows.length, estimate);
    if (mixed) {
      for (const [index, row] of this.rows.entries())
        if (row.entries) geometry.measure(index, folder);
    }
    setGeometry(this.viewport, geometry);
  }

  didAttachToWindow() {
    this.viewport.refresh();
    this.observeRows();
  }

  refresh() {
    const { element } = this.owner;
    const focused = element.contains(element.ownerDocument.activeElement);
    this.rows = Array.from(DirectoryView.walk(this.entries, true));
    this.prepareWidths();
    this.viewport.setItems(this.rows);
    this.observeRows();
    if (focused && !element.contains(element.ownerDocument.activeElement))
      element.focus({ preventScroll: true });
  }

  dispose() {
    this.heightObserver?.disconnect();
    this.registration?.dispose();
    this.viewport?.dispose();
    this.widths.remove();
    this.rows = this.entries = [];
    this.owner.refs.tree.classList.remove("windowed");
    this.owner.refs.tree.removeAttribute("aria-label");
  }
};
