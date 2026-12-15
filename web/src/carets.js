// Other people's carets and selections: each in their colour, with their name on the caret.
//
// After y-remote-selections.js in y-codemirror.next (MIT, Kevin Jahns), with one difference that matters:
// the caret has no text in the page, and CSS draws the name (editor.js, attr(data-name)). When someone types
// over a selection, the browser joins what's left of the lines itself and CodeMirror reads the result back.
// With the name as text, a caret right at the end of that selection left its name behind in the code.

import { Annotation } from '@codemirror/state';
import { Decoration, ViewPlugin, WidgetType } from '@codemirror/view';
import { ySyncFacet } from 'y-codemirror.next';
import * as Y from 'yjs';

const othersMoved = Annotation.define();

class Caret extends WidgetType {
  constructor(color, name) {
    super();
    this.color = color;
    this.name = name;
  }
  eq(other) {
    return other.color === this.color && other.name === this.name;
  }
  toDOM() {
    const el = document.createElement('span');
    el.className = 'cm-ySelectionCaret';
    el.dataset.name = this.name;
    el.style.setProperty('--who', this.color);
    return el;
  }
  ignoreEvent() {
    return true;
  }
}

class Others {
  constructor(view) {
    ({ ytext: this.ytext, awareness: this.awareness } = view.state.facet(ySyncFacet));
    this.decorations = Decoration.none;
    this.onChange = ({ added, updated, removed }) => {
      if ([...added, ...updated, ...removed].some((id) => id !== this.awareness.clientID)) view.dispatch({ annotations: othersMoved.of(true) });
    };
    this.awareness.on('change', this.onChange);
  }

  destroy() {
    this.awareness.off('change', this.onChange);
  }

  update({ view, state }) {
    this.tellOwn(view, state);
    this.decorations = this.draw(state);
  }

  /** Where this person's selection is, for the others. Positions are relative: they stay put as people type. */
  tellOwn(view, state) {
    const own = this.awareness.getLocalState();
    if (!own || !view.hasFocus || !view.dom.ownerDocument.hasFocus()) return;
    const at = (index) => Y.createRelativePositionFromTypeIndex(this.ytext, index);
    const same = (json, pos) => Y.compareRelativePositions(json ? Y.createRelativePositionFromJSON(json) : null, pos);
    const { anchor, head } = state.selection.main;
    const cursor = { anchor: at(anchor), head: at(head) };
    if (!own.cursor || !same(own.cursor.anchor, cursor.anchor) || !same(own.cursor.head, cursor.head)) this.awareness.setLocalStateField('cursor', cursor);
  }

  draw({ doc }) {
    const ranges = [];
    for (const [id, { cursor, user }] of this.awareness.getStates()) {
      if (id === this.awareness.clientID || !cursor?.anchor || !cursor.head) continue;
      const place = (pos) => {
        const at = Y.createAbsolutePositionFromRelativePosition(pos, this.ytext.doc);
        return at?.type === this.ytext ? Math.min(at.index, doc.length) : null;
      };
      const anchor = place(cursor.anchor);
      const head = place(cursor.head);
      if (anchor === null || head === null) continue; // in another language's code
      const { color = '#30bced', name = 'Someone' } = user || {};
      const style = `background-color: ${user?.colorLight || `${color}33`}`;
      const mark = Decoration.mark({ attributes: { style }, class: 'cm-ySelection' });
      const [from, to] = [Math.min(anchor, head), Math.max(anchor, head)];
      const [first, last] = [doc.lineAt(from), doc.lineAt(to)];
      if (first.number === last.number) {
        if (from < to) ranges.push(mark.range(from, to));
      } else {
        if (from < first.to) ranges.push(mark.range(from, first.to));
        for (let n = first.number + 1; n < last.number; n++) ranges.push(Decoration.line({ attributes: { style, class: 'cm-yLineSelection' } }).range(doc.line(n).from));
        if (last.from < to) ranges.push(mark.range(last.from, to));
      }
      // On the outside of the selection it ends.
      ranges.push(Decoration.widget({ widget: new Caret(color, name), side: head > anchor ? -1 : 1 }).range(head));
    }
    return Decoration.set(ranges, true);
  }
}

export const othersCarets = ViewPlugin.fromClass(Others, { decorations: (p) => p.decorations });
