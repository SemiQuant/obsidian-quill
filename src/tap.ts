/**
 * Run fn when the button is tapped (pen or finger: on lifting over it) or clicked (mouse, keyboard).
 * Touch taps can't rely on "click" because the toolbar cancels its touches (embed.ts), which stops the browser from making one.
 */
export function onTap(el: HTMLElement, fn: (e: MouseEvent) => void | Promise<void>) {
	let tappedAt = -Infinity;
	el.addEventListener("pointerup", (e) => {
		if (e.pointerType === "mouse") return;
		const over = activeDocument.elementFromPoint(e.clientX, e.clientY);
		if (!over || !el.contains(over)) return;
		tappedAt = e.timeStamp;
		e.preventDefault();
		void fn(e);
	});
	el.addEventListener("click", (e) => {
		e.preventDefault();
		if (e.timeStamp - tappedAt < 800) return; // the same tap, already handled
		void fn(e);
	});
}
