import { addIcon } from "obsidian";

/**
 * Quill's own icons, drawn on Lucide's 24 px grid (outline, round ends) so
 * they sit with Obsidian's built-in icons. Original artwork, same license as
 * the plugin.
 */
export const ICON = { logo: "quill-logo", pen: "quill-pen" } as const;

/** Quill and inkwell: the plugin's own icon (settings sidebar). */
const LOGO = `<path d="M4.2 15.5H9.8M5.2 15.5V17.5C2.8 17.5 2 18.3 2 20.3C2 21.7 2.6 22 4.4 22H9.6C11.4 22 12 21.7 12 20.3C12 18.3 11.2 17.5 8.8 17.5V15.5"/><path d="M10.4 12.1C9 9.6 9.4 6.7 11.6 4.5L13.4 9.1C13.9 2.9 18 1.4 20.9 2.7C21.7 4.1 20.6 6.8 18 8.7C14.9 11.6 12.3 12.9 10.4 12.1"/><path d="M7 15.5L13.4 9.1"/>`;

/** The quill alone: "Insert handwriting". */
const PEN = `<path d="M7.9 15.5C6.1 12.3 6.6 8.6 9.5 5.7L11.7 11.7C12.4 3.7 17.6 1.8 21.3 3.5C22.3 5.3 21 8.8 17.7 11.1C13.6 14.9 10.4 16.6 7.9 15.5"/><path d="M2.2 21.1L11.7 11.7"/>`;

/**
 * Obsidian draws custom icons in a 100 x 100 box. Scale the 24 px drawing up
 * and leave the stroke width to the theme (--icon-stroke), like built-in icons.
 */
const wrap = (paths: string) =>
	`<g transform="scale(4.1666667)" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round">${paths}</g>`;

export function registerIcons(): void {
	addIcon(ICON.logo, wrap(LOGO));
	addIcon(ICON.pen, wrap(PEN));
}
