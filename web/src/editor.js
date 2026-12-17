// CodeMirror 6 editors bound to Y.Text with y-codemirror.next: every keystroke goes into the shared
// document, and other people's cursors and selections show up in their colour with their name.
// Colours come from CSS variables (style.css), so one theme covers light and dark mode.

import { EditorState, Transaction, Compartment } from '@codemirror/state';
import {
  EditorView,
  keymap,
  lineNumbers,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  drawSelection,
  dropCursor,
  rectangularSelection,
  crosshairCursor,
  placeholder,
} from '@codemirror/view';
import { defaultKeymap, indentWithTab } from '@codemirror/commands';
import {
  indentOnInput,
  bracketMatching,
  foldGutter,
  foldKeymap,
  indentUnit,
} from '@codemirror/language';
import { closeBrackets, closeBracketsKeymap, closeCompletion } from '@codemirror/autocomplete';
import { searchKeymap, highlightSelectionMatches } from '@codemirror/search';
import * as Y from 'yjs';
import { yCollab, yRemoteSelections, yRemoteSelectionsTheme, yUndoManagerKeymap } from 'y-codemirror.next';
import { othersCarets } from './carets.js';
import { codeColours } from './highlight.js';
import { codeSuggestions } from './suggest.js';

// Typing or pasting past an editor's limit (maxChars) is refused locally. Changes from other people
// always apply, or this editor would drift from the shared document. The code editors stop where the
// server stops saving (MAX_CODE_CHARS); the Input box isn't saved.
export const MAX_CHARS = 200_000;

const theme = EditorView.theme({
  '&': { height: '100%', fontSize: '14px', color: 'var(--text)', backgroundColor: 'var(--code-bg)' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: 'var(--mono)', lineHeight: '1.6' },
  '.cm-content': { caretColor: 'var(--text)', padding: '18px 0 40px' },
  '.cm-gutters': { backgroundColor: 'var(--code-bg)', color: 'var(--gutter)', border: 'none', paddingLeft: '6px' },
  '.cm-activeLine': { backgroundColor: 'var(--active-line)' },
  '.cm-activeLineGutter': { backgroundColor: 'var(--active-line)', color: 'var(--text)' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--text)', borderLeftWidth: '2px' },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection':
    { backgroundColor: 'var(--selection)' },
  '.cm-selectionMatch': { backgroundColor: 'var(--selection-match)' },
  '&.cm-focused .cm-matchingBracket': { backgroundColor: 'var(--selection-match)', outline: '1px solid var(--border-strong)' },
  '.cm-foldGutter .cm-gutterElement': { color: 'var(--gutter)' },
  '.cm-placeholder': { color: 'var(--muted)' },
  '.cm-panels': { backgroundColor: 'var(--panel-2)', color: 'var(--text)' },
  '.cm-panels.cm-panels-bottom': { borderTop: '1px solid var(--border)' },
  '.cm-textfield': { backgroundColor: 'var(--panel)', color: 'var(--text)', border: '1px solid var(--border-strong)', borderRadius: '4px' },
  '.cm-button': { backgroundImage: 'none', backgroundColor: 'var(--panel)', color: 'var(--text)', border: '1px solid var(--border-strong)', borderRadius: '4px' },
  // The autocomplete list. Each name's sign has the colour its kind has in the code. No shadow: the first blurred
  // one can hold up all drawing (over a second in a WebKit without a graphics card), and this opens as you type.
  '.cm-tooltip': { backgroundColor: 'var(--panel)', border: '1px solid var(--border-strong)', borderRadius: '6px' },
  '.cm-tooltip.cm-tooltip-autocomplete > ul': { fontFamily: 'var(--mono)', fontSize: '13px', maxWidth: 'min(600px, 92vw)', maxHeight: '248px', padding: '4px' }, // ten names
  '.cm-tooltip.cm-tooltip-autocomplete > ul > li': { height: '24px', overflow: 'hidden', padding: '2px 8px 2px 4px', lineHeight: '20px', borderRadius: '4px' },
  '.cm-tooltip-autocomplete ul li[aria-selected]': { backgroundColor: 'var(--picked)', color: 'var(--text)' },
  '.cm-completionMatchedText': { textDecoration: 'none', fontWeight: '700', color: 'var(--accent-text)' },
  '.cm-completionDetail': { marginLeft: '1.2em', fontStyle: 'normal', color: 'var(--muted)' },
  '.cm-completionIcon': { opacity: '1', color: 'var(--muted)' },
  '.cm-completionIcon-function, .cm-completionIcon-method': { color: 'var(--syn-call)' },
  '.cm-completionIcon-class': { color: 'var(--syn-type)' },
  '.cm-completionIcon-constant': { color: 'var(--syn-constant)' },
  '.cm-completionIcon-property': { color: 'var(--syn-field)' },
  '.cm-completionIcon-namespace': { color: 'var(--syn-module)' },
  '.cm-completionIcon-keyword': { color: 'var(--syn-keyword)' },
  // Other people's carets (carets.js): a 2px bar with a dot. Their name opens from the dot while the mouse is on the
  // caret: always showing, it hid the code above. It must stay out of the page's text, so it's drawn here.
  '.cm-ySelectionCaret': { position: 'relative', margin: '0 -1px', borderStyle: 'solid', borderWidth: '0 1px', borderColor: 'var(--who)', cursor: 'text' },
  // The dot, in a box as high as the line that's easy to point at. Clicks in it land in the code as anywhere else.
  '.cm-ySelectionCaret::before': {
    content: '""',
    position: 'absolute',
    top: '-.3em',
    bottom: '-.2em',
    left: '-6px',
    width: '12px',
    background: 'radial-gradient(circle at 50% .3em, var(--who) .18em, transparent .22em)',
  },
  '.cm-ySelectionCaret::after': {
    content: 'attr(data-name)',
    position: 'absolute',
    top: '-1.35em',
    left: 'calc(var(--shift, 0px) - 1px)',
    zIndex: '101',
    pointerEvents: 'none', // pointing at the name itself is pointing at the code under it
    opacity: '0',
    transform: 'scale(.3)',
    transformOrigin: 'calc(0px - var(--shift, 0px)) 100%', // the dot
    transition: 'opacity .1s, transform .1s',
    backgroundColor: 'var(--who)',
    padding: '1px 5px',
    borderRadius: '3px 3px 3px 0',
    color: 'white',
    fontFamily: 'var(--ui)',
    fontSize: '11px',
    fontWeight: '600',
    letterSpacing: '0.01em',
    lineHeight: 'normal',
    whiteSpace: 'nowrap',
  },
  '.cm-ySelectionCaret:hover::after': { opacity: '1', transform: 'none' },
  '.cm-ySelectionCaret.cm-nameBelow::after': { top: '100%', transformOrigin: 'calc(0px - var(--shift, 0px)) 0', borderRadius: '0 3px 3px 3px' },
});

/** Drops this person's edits that would take the text past `max`, and all of them while `ready()` is false. */
const inputFilter = (max, ready) =>
  EditorState.transactionFilter.of((tr) =>
    tr.docChanged &&
    tr.annotation(Transaction.userEvent) !== undefined &&
    (!ready() || (tr.newDoc.length > max && tr.newDoc.length > tr.startState.doc.length))
      ? []
      : tr,
  );

/**
 * Typing over a selection of several lines. The browser would join what's left of them itself and CodeMirror would
 * read the result back, which comes out wrong now and then when another person's caret is there: an empty line too
 * many, and their name in the code while the caret still had it as text (carets.js). So replace the selection here.
 */
const typeOverLines = EditorView.domEventHandlers({
  beforeinput(e, view) {
    const { state } = view;
    const { from, to } = state.selection.main;
    if (e.inputType !== 'insertText' || !e.data || to <= state.doc.lineAt(from).to) return false;
    // An input method is still at work on the text, or (Chrome on Android) the browser doesn't edit the page at all.
    if (e.isComposing || view.compositionStarted || view.contentDOM.editContext || state.readOnly) return false;
    const typed = () => state.update(state.replaceSelection(e.data), { userEvent: 'input.type', scrollIntoView: true });
    // What CodeMirror does with typed text: whoever wants it first (a bracket goes around the selection), then as it is.
    if (!state.facet(EditorView.inputHandler).some((handle) => handle(view, from, to, e.data, typed))) view.dispatch(typed());
    return true;
  },
});

/**
 * @param {HTMLElement} parent
 * @param {Y.Text} ytext
 * @param {import('y-protocols/awareness').Awareness | null} awareness  null: no remote cursors
 * @param {{
 *   onRun: () => void, label: string, kind?: 'code' | 'stdin', hint?: string,
 *   language?: import('@codemirror/state').Extension, indent?: number, undoManager?: Y.UndoManager,
 *   maxChars?: number, ready?: () => boolean,
 * }} opts  Pass an undoManager to keep undo history across editors of one Y.Text. Typing does nothing
 *   while ready() is false (the room's document hasn't arrived yet).
 * @returns {EditorView & { setHint(text: string): void }}
 */
export function createEditor(
  parent,
  ytext,
  awareness,
  { onRun, label, kind = 'code', hint = '', language = [], indent = 4, undoManager, maxChars = MAX_CHARS, ready = () => true },
) {
  const isCode = kind === 'code';
  const runKey = { key: 'Mod-Enter', preventDefault: true, run: (view) => (closeCompletion(view), onRun(), true) };
  const hintSlot = new Compartment();
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: ytext.toString(),
      extensions: [
        lineNumbers(),
        isCode ? [highlightActiveLineGutter(), foldGutter(), highlightActiveLine()] : [],
        highlightSpecialChars(),
        drawSelection(),
        dropCursor(),
        rectangularSelection(),
        crosshairCursor(),
        EditorState.allowMultipleSelections.of(true),
        indentUnit.of(' '.repeat(indent)),
        EditorState.tabSize.of(indent),
        isCode ? [language, codeColours, codeSuggestions, indentOnInput(), bracketMatching(), closeBrackets(), highlightSelectionMatches()] : [],
        keymap.of([
          runKey,
          ...(isCode ? closeBracketsKeymap : []),
          ...defaultKeymap,
          ...searchKeymap,
          ...(isCode ? foldKeymap : []),
          ...yUndoManagerKeymap,
          indentWithTab,
        ]),
        // Its own drawing of other people's carets puts their names into the page's text: carets.js instead.
        yCollab(ytext, awareness, { undoManager: undoManager ?? new Y.UndoManager(ytext) })
          .filter((e) => e !== yRemoteSelectionsTheme)
          .map((e) => (e === yRemoteSelections ? othersCarets : e)),
        typeOverLines,
        inputFilter(maxChars, ready),
        theme,
        hintSlot.of(hint ? placeholder(hint) : []),
        EditorView.contentAttributes.of({ 'aria-label': label, spellcheck: 'false', autocapitalize: 'off', autocorrect: 'off' }),
      ],
    }),
  });
  view.setHint = (text) => view.dispatch({ effects: hintSlot.reconfigure(text ? placeholder(text) : []) });
  return view;
}
