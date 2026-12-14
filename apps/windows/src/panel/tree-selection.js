// MS1–MS3: one selection for the panel, with a range anchor in the clicked section.
export function createTreeSelection() {
  const ids = new Set();
  let kind;
  let anchor;
  let anchorSection;

  function select(node, selected = true, section) {
    ids.clear();
    kind = selected ? node?.kind : undefined;
    anchor = node?.id;
    anchorSection = section;
    if (selected && node) ids.add(node.id);
  }

  function modify(node, { ctrlKey, shiftKey }, visible, section) {
    if (ids.size && kind !== node.kind) return;
    if (shiftKey) {
      const start = section === anchorSection ? visible.indexOf(anchor) : -1;
      const end = visible.indexOf(node.id);
      if (start < 0 || end < 0) {
        if (!ids.size) select(node, true, section);
        return;
      }
      if (!ctrlKey) ids.clear();
      for (const id of visible.slice(Math.min(start, end), Math.max(start, end) + 1)) ids.add(id);
    } else {
      if (!ids.delete(node.id)) ids.add(node.id);
      anchor = node.id;
      anchorSection = section;
    }
    kind = node.kind;
  }

  return { ids, select, modify };
}
