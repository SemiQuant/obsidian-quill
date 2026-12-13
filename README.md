# Quill

Handwrite and draw inline in Obsidian notes with a pen, then convert the handwriting to Markdown (text, lists, checkboxes, tables, LaTeX math) with a built-in local model or your own AI key. Strokes are drawn with [perfect-freehand](https://github.com/steveruizok/perfect-freehand).

<img src="showcase/demo.gif" width="640" alt="Writing in a note with an Apple Pencil and converting it to Markdown, with a camera view of the iPad in the corner">

<!-- TUTORIAL PLACEHOLDER: for a longer video, add a clickable still saved as showcase/tutorial.png
<a href="https://www.youtube.com/watch?v=VIDEO_ID"><img src="showcase/tutorial.png" width="480" alt="Watch the Quill tutorial"></a>
-->

## Use

<img src="showcase/usage.png" width="560" alt="A handwriting block with its toolbar, the right-click menu with Insert handwriting and Insert drawing, and the converted text below the block">

- Command palette, right-click in a note, or the Quill button in the left ribbon: **Insert handwriting** (lined, grows as you write) or **Insert drawing** (infinite canvas, pinch/scroll to pan and zoom, drag the bottom edge to resize).
- Tap a block to edit, the lock button to finish.
- Tools: pen, highlighter, eraser, lasso select (drag the box to move, trash to delete), undo/redo, colors, sizes. A pen's eraser end or eraser button also erases.
- **Convert** sends the ink as an image to your chosen model and puts the Markdown under the block between `%% quill-output %%` markers. Converting again replaces only that part. Unchanged ink reuses the saved transcript; shift-click Convert or use "Re-convert…" to force a new call.
- Commands: convert at cursor, re-convert at cursor, convert all in note.

## Files

Each block is an SVG in `Ink/Writing` or `Ink/Drawing` (configurable). The SVG previews anywhere, and holds the stroke data and last transcript in its `<metadata>`. The note holds:

````
```quill-writing
file: Ink/Writing/2026-12-08 143200.svg
```
````

Renaming or moving an ink file updates the notes that reference it.

## Converting handwriting

Pick who reads your handwriting in Settings → Quill → Provider.

<img src="showcase/settings.png" width="560" alt="Quill's settings with the provider list open">

**Built-in (default, no key, offline).** A ~11 MB one-time download (PaddleOCR PP-OCRv5 mobile English text-line model, Apache-2.0, plus the ONNX Runtime WebAssembly engine), about 23 MB once saved in the plugin folder, so it syncs to your other devices with the vault. Every file is checked against a pinned size and checksum before it is saved and again when it is loaded, so a Wi-Fi sign-in page or a cut-off download is never kept. Files only an older version of Quill used are removed once no device has used that version for a month. It runs on the CPU on desktop and tablets (iPadOS and iOS 16.4 or later, which added the WebAssembly SIMD the engine needs; on Android, an up-to-date Android System WebView) and takes about a second for a normal page on an iPad (a dense page or a 25-row table takes several seconds). After an update to the reader, Convert reads a block again instead of reusing its saved transcript. Quill uses the stroke data for structure and the model for the words:

- lines and paragraphs come from where you wrote (a page written on a slant is straightened first, and in a drawing so is each line that slopes its own way): skip a ruled line (or leave a clear gap in a drawing) to start a new paragraph
- a line you underline from its first word (straight or wavy) becomes a heading, and so does a title written much bigger than the text (a line of capitals or sample IDs at the normal size stays text); one underlined word stays in its line; a long line on its own becomes `---`
- a dot, dash or small circle at the start of a line becomes a bullet, a small box a task (`- [ ]`, or `- [x]` with a tick or cross in it), and `1.` or `1)` a numbered item; indent to nest
- a grid you draw becomes a Markdown table, with or without an outer border, read a row at a time
- a box or loop drawn around a note, a word or a single character is left out and the writing inside kept; a star, asterisk or arrow in the margin, or a curved arrow drawn from one note to another, is left out
- a sketch becomes `*[drawing]*`; a word scribbled out (struck through, or with an X, a zigzag, loops or hatching over it), a spiral or a patch of hatching becomes `[?]`, and so does other ink the reader can make nothing of, so it never just disappears; a t bar that runs on over "the" is no strike-through
- a value written over another reads as the new value when that is clear, else `[?]`, never the old value
- an exponent written small and raised after a number comes out as `10^6` (`3 x 10^6 CFU/mL`, `10^-3`), or `10^[?]` when its digits do not read surely, and a decimal point the reader misses in small writing is put back from the dot on the baseline
- a percent sign is told from its ink (`30%`, not `307.`), and a lone 9 or 4 the reader takes for the letter a is told from its height (`day 9`, not `day a`)
- each line is read at the size of its letters: tight or small writing, and writing done zoomed in or out on a drawing (the pen keeps its width while the letters shrink or grow), read and laid out like normal writing; a line too long for the model is read in pieces
- misread words are checked against an English word list plus lab words, acronyms and units (µL, qPCR, MGIT) and fixed only where the model itself nearly agrees (its second guesses, or letters handwriting is known to confuse): "colvmn" becomes "column", "So μh" becomes "50 µL"; names, gene and brand names (katG, GeneXpert), sample IDs (D2, H37Rv) and units the ink supports (mm, nm) are left as written. Where it cannot tell two values apart (µg/mL or mg/mL, a 9 or a 4 the model never saw) it leaves the misread as it is, so a wrong value is visible rather than plausible

It does not do LaTeX math. Measured on test pages written in the author's handwriting: about 2% of characters wrong in print and about 13% in cursive writing, which is where the model itself is weakest; very messy handwriting is hit and miss. In cursive writing, a zigzag scribble on its own may come out as letters rather than `[?]`, so that no real word is lost.

**Cloud or server models** read the page as an image and follow an editable prompt, so they handle math and free-form layout better: Anthropic (`claude-sonnet-5-5`), OpenAI, OpenRouter, Google Gemini, or any OpenAI-compatible local server (Ollama, LM Studio, vLLM). API keys are stored in the plugin's `data.json`, which syncs with your vault.

**An AI app on your computer (desktop only, no key).** If Claude Code or OpenAI's Codex CLI is installed and signed in, Quill can run it to read the page with your own plan (Claude Pro or Max, or ChatGPT). Pick "AI app on this computer" as the provider. Quill finds the program itself (or set its path) and runs it the way you would in a terminal, in an empty temporary folder that is deleted afterwards: Claude Code with its tools turned off, Codex in its read-only sandbox (it can look at files but not change them or reach the network) with its default settings. Quill never reads or stores your sign-in. Obsidian installed as a Flatpak on Linux can't start other programs. Phones and tablets can't run programs, so pick what they use instead under "On phones and tablets" (the built-in reader unless you change it). With Claude Code a page takes a few seconds.

## Network use and privacy

Quill has no account, ads or telemetry. It goes online only for these:

- Built-in reader: a one-time download of the model from Hugging Face (`huggingface.co/PaddlePaddle`) and of the ONNX Runtime engine from jsDelivr (`cdn.jsdelivr.net`). After that it reads offline, and your ink never leaves the device.
- Cloud providers: when you press Convert, an image of the block and the prompt go to the provider you picked (Anthropic, OpenAI, OpenRouter, Google, or the server address you set). Their terms and prices apply.
- AI app on your computer: Quill runs the program you picked (Claude Code or Codex) on desktop, which sends the image with your own sign-in.

## Tablets (iPad and Android)

Turn on **Pen only** (default) so only the pen writes: a finger dragged over an open handwriting block scrolls the note, and on a drawing it pans and zooms.

- iPad: while a block is open, the rest of the note is read-only and the keyboard stays away, so Scribble can't turn your strokes into typed text. Lock the block to type in the note again; Scribble then works there as usual. To have the ink replaced by text when you finish, set "Where converted text goes" to "Replace the handwriting block" and turn on "Convert when locking". The built-in reader needs iPadOS 16.4 or later.
- Android: a stylus such as the S Pen works the same way, and its side button erases. The built-in reader needs Android System WebView 91 or later; if Convert says the device lacks WebAssembly SIMD, update Android System WebView from the Play Store.
- E-ink tablets (Boox and similar): turn on **E-ink mode** so the ink being written follows the pen tip without smoothing lag. Most of the remaining delay is the screen refresh: in the tablet's per-app settings, set Obsidian's refresh mode to Fast or Ultrafast.
- On older systems, use a cloud model.

## Develop

```
npm install
echo "/path/to/vault/.obsidian/plugins/quill" > .vault-path   # build output is copied here
npm run dev      # watch
npm run build    # type-check + production build
npm test
```

The correction word list (`src/ocr/lexicon/english.ts`) is generated from SCOWL by `tools/build-wordlist.mjs`; lab vocabulary is in `src/ocr/lexicon/lab.ts`.

## Support

Quill is free for personal and other non-commercial use. If it saves you time: [buy me a coffee](https://buymeacoffee.com/semiquant).

## License

[CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/): free for non-commercial use with credit; commercial use needs a paid license (ask via the link above). Third-party parts keep their own licenses (MIT for perfect-freehand and ONNX Runtime Web, Apache-2.0 for the PaddleOCR model); see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
