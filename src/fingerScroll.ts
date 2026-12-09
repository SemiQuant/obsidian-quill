/**
 * Finger scrolling over a handwriting block, done by the block itself.
 *
 * A writing block tells the browser to leave all touch input to it
 * (touch-action: none) so a pen can never scroll the note: on Android the
 * browser treats a stylus like a finger, and there is no reliable way to let
 * fingers scroll natively while stopping the pen. With "Pen only" on, a finger
 * dragging over the block moves the note's scroll container instead, with a
 * short fling when the finger lifts while moving, like native scrolling.
 */
export class FingerScroll {
	private id: number | null = null;
	private lastY = 0;
	private lastT = 0;
	private v = 0; // px per ms, positive = finger moving down
	private target: HTMLElement | null = null;
	private frame = 0;

	constructor(private from: HTMLElement) {}

	/** Start following a finger (cancels any fling still running). */
	start(e: PointerEvent): void {
		this.stop();
		this.id = e.pointerId;
		this.lastY = e.clientY;
		this.lastT = e.timeStamp;
		this.v = 0;
		this.target = scrollContainer(this.from);
	}

	/** Follow the finger; false when this event is not the scrolling finger. */
	move(e: PointerEvent): boolean {
		if (e.pointerId !== this.id) return false;
		const dy = e.clientY - this.lastY;
		const dt = Math.max(1, e.timeStamp - this.lastT);
		if (this.target) this.target.scrollTop -= dy;
		// Smoothed speed, so one jittery sample doesn't decide the fling.
		this.v = 0.6 * (dy / dt) + 0.4 * this.v;
		this.lastY = e.clientY;
		this.lastT = e.timeStamp;
		return true;
	}

	/** The finger lifted: fling if it was still moving; false when not the scrolling finger. */
	end(e: PointerEvent): boolean {
		if (e.pointerId !== this.id) return false;
		this.id = null;
		// A finger that rested before lifting meant to stop there.
		if (e.timeStamp - this.lastT > 80) this.v = 0;
		if (this.target && Math.abs(this.v) > 0.05) this.fling(this.target);
		return true;
	}

	stop(): void {
		if (this.frame) window.cancelAnimationFrame(this.frame);
		this.frame = 0;
	}

	get active(): boolean {
		return this.id !== null;
	}

	private fling(el: HTMLElement): void {
		let last = performance.now();
		const step = (now: number) => {
			const dt = Math.min(48, now - last);
			last = now;
			const before = el.scrollTop;
			el.scrollTop -= this.v * dt;
			this.v *= Math.pow(0.95, dt / 16);
			// Stop when slow, or when the note can't scroll further that way.
			this.frame = Math.abs(this.v) > 0.02 && el.scrollTop !== before ? window.requestAnimationFrame(step) : 0;
		};
		this.frame = window.requestAnimationFrame(step);
	}
}

/** The nearest ancestor that scrolls vertically (the editor or reading view), else the page. */
function scrollContainer(el: HTMLElement): HTMLElement | null {
	for (let p = el.parentElement; p; p = p.parentElement) {
		const oy = getComputedStyle(p).overflowY;
		if ((oy === "auto" || oy === "scroll") && p.scrollHeight > p.clientHeight) return p;
	}
	return (activeDocument.scrollingElement as HTMLElement | null) ?? null;
}
