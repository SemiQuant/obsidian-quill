/**
 * On an iPad (and Android tablets with "write in text fields"), the system's
 * handwriting-to-text feature (Scribble) takes Apple Pencil strokes for any
 * editable text nearby, and a Quill block in Live Preview sits inside the
 * note's editable text. Cancelling the block's touches isn't enough: Scribble
 * still types the writing into the note. So while a block is open on a phone
 * or tablet, the note around it is made read-only (and the keyboard put
 * away); locking the block makes it editable again.
 */
import { Compartment, EditorState, Extension, Prec } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

const editable = new Compartment();

/** Registered with every Markdown editor; empty until a block is opened. */
export const editLockExtension: Extension = editable.of([]);

const holders = new WeakMap<EditorView, Set<object>>();
const inerted = new WeakMap<EditorView, HTMLElement[]>();

function refuse(e: Event) {
	e.preventDefault();
	e.stopImmediatePropagation();
}

/** Make the editor around `el` read-only while `who` holds it. Returns the release function. */
export function holdEditor(el: HTMLElement, who: object): () => void {
	const root = el.closest<HTMLElement>(".cm-editor");
	const view = root ? EditorView.findFromDOM(root) : null;
	if (!view) return () => {}; // Reading view: nothing editable around the block
	let set = holders.get(view);
	if (!set) holders.set(view, (set = new Set()));
	const first = set.size === 0;
	set.add(who);
	if (first) {
		// Highest precedence: the editable facet takes the first value, and the first content attributes are
		// applied last. Obsidian sets contenteditable itself, so both are needed.
		// On iOS, Obsidian also keeps the note editable through CSS (-webkit-user-modify: read-write), whatever
		// contenteditable says: the quill-pen-mode class lets styles.css turn that off. readOnly makes CodeMirror
		// refuse typed text, and beforeinput is cancelled too, in case anything still tries to type.
		view.dispatch({
			effects: editable.reconfigure(
				Prec.highest([
					EditorView.editable.of(false),
					EditorState.readOnly.of(true),
					EditorView.contentAttributes.of({ contenteditable: "false", class: "quill-pen-mode" }),
				])
			),
		});
		view.dom.addEventListener("beforeinput", refuse, true);
		// The note's title and properties above the text are editable too: keep them out of reach while writing.
		for (const el of Array.from(view.dom.querySelectorAll<HTMLElement>(".inline-title, .metadata-container"))) {
			if (el.inert) continue;
			el.inert = true;
			inerted.set(view, [...(inerted.get(view) ?? []), el]);
		}
		// Put the keyboard away; once more after the tap that opened the block has finished, in case it focused the note.
		const blur = () => {
			const a = activeDocument.activeElement;
			if (a instanceof HTMLElement && view.dom.contains(a)) a.blur();
		};
		blur();
		window.setTimeout(blur, 100);
	}
	let released = false;
	return () => {
		if (released) return;
		released = true;
		set.delete(who);
		if (set.size > 0) return;
		view.dom.removeEventListener("beforeinput", refuse, true);
		for (const el of inerted.get(view) ?? []) el.inert = false;
		inerted.delete(view);
		if (view.dom.isConnected) view.dispatch({ effects: editable.reconfigure([]) });
	};
}
