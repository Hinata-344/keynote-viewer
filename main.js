const { Plugin, FileView, Notice, FileSystemAdapter, loadPdfJs, setIcon } = require("obsidian");
const { execFile } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const VIEW_TYPE = "keynote-viewer";

// Paths are passed as argv so they never get interpolated into the script.
// A document that was already open in Keynote is left open (and untouched).
const EXPORT_SCRIPT = `
on run argv
	set inPath to item 1 of argv
	set outPath to item 2 of argv
	tell application "Keynote"
		set wasOpen to false
		repeat with d in documents
			try
				if POSIX path of (file of d as alias) is inPath then set wasOpen to true
			end try
		end repeat
		open (POSIX file inPath)
		set theDoc to front document
		try
			export theDoc to (POSIX file outPath) as PDF
		on error errMsg number errNum
			if not wasOpen then close theDoc saving no
			error errMsg number errNum
		end try
		if not wasOpen then close theDoc saving no
	end tell
end run
`;

class KeynoteView extends FileView {
	constructor(leaf, plugin) {
		super(leaf);
		this.plugin = plugin;
		this.pdf = null;
		this.pageNum = 1;
		this.renderToken = 0;
	}

	getViewType() { return VIEW_TYPE; }
	getDisplayText() { return this.file ? this.file.basename : "Keynote"; }
	getIcon() { return "presentation"; }
	canAcceptExtension(ext) { return ext === "key"; }

	async onOpen() {
		const el = this.contentEl;
		el.empty();
		el.addClass("keynote-viewer");
		el.tabIndex = 0;

		const bar = el.createDiv({ cls: "keynote-viewer-toolbar" });
		const prev = bar.createEl("button", { attr: { "aria-label": "Previous slide" } });
		setIcon(prev, "chevron-left");
		this.pageLabel = bar.createSpan({ cls: "keynote-viewer-page", text: "–" });
		const next = bar.createEl("button", { attr: { "aria-label": "Next slide" } });
		setIcon(next, "chevron-right");
		bar.createDiv({ cls: "spacer" });
		const reload = bar.createEl("button", { text: "Re-export" });
		const open = bar.createEl("button", { text: "Open in Keynote" });

		this.stage = el.createDiv({ cls: "keynote-viewer-stage" });

		prev.onclick = () => this.go(this.pageNum - 1);
		next.onclick = () => this.go(this.pageNum + 1);
		reload.onclick = () => this.file && this.load(this.file, true);
		open.onclick = () => this.file && this.app.openWithDefaultApp(this.file.path);

		this.registerDomEvent(el, "keydown", (e) => {
			if (["ArrowLeft", "ArrowUp", "PageUp"].includes(e.key)) { this.go(this.pageNum - 1); e.preventDefault(); }
			else if (["ArrowRight", "ArrowDown", "PageDown", " "].includes(e.key)) { this.go(this.pageNum + 1); e.preventDefault(); }
			else if (e.key === "Home") { this.go(1); e.preventDefault(); }
			else if (e.key === "End" && this.pdf) { this.go(this.pdf.numPages); e.preventDefault(); }
		});

		let timer = null;
		const ro = new ResizeObserver(() => {
			clearTimeout(timer);
			timer = setTimeout(() => this.renderPage(), 150);
		});
		ro.observe(this.stage);
		this.register(() => ro.disconnect());
	}

	async onLoadFile(file) { await this.load(file, false); }

	async onUnloadFile() {
		this.renderToken++;
		if (this.pdf) { this.pdf.destroy(); this.pdf = null; }
	}

	message(text) {
		this.stage.empty();
		this.stage.createDiv({ cls: "keynote-viewer-message", text });
		this.pageLabel.setText("–");
	}

	async load(file, force) {
		const token = ++this.renderToken;
		if (this.pdf) { this.pdf.destroy(); this.pdf = null; }
		this.message(force ? "Re-exporting with Keynote…" : "Exporting with Keynote… (first open can take a while)");
		try {
			const pdfPath = await this.plugin.exportToPdf(file, force);
			if (token !== this.renderToken) return;
			const data = new Uint8Array(await fs.promises.readFile(pdfPath));
			const pdfjs = await loadPdfJs();
			const pdf = await pdfjs.getDocument({ data }).promise;
			if (token !== this.renderToken) { pdf.destroy(); return; }
			this.pdf = pdf;
			this.pageNum = Math.min(this.pageNum, pdf.numPages) || 1;
			await this.renderPage();
			this.contentEl.focus();
		} catch (err) {
			console.error("[keynote-viewer]", err);
			if (token === this.renderToken) this.message("Failed to open this Keynote file.\n\n" + (err && err.message ? err.message : err));
		}
	}

	go(n) {
		if (!this.pdf) return;
		const target = Math.max(1, Math.min(this.pdf.numPages, n));
		if (target === this.pageNum) return;
		this.pageNum = target;
		this.renderPage();
	}

	async renderPage() {
		if (!this.pdf) return;
		const token = ++this.renderToken;
		const page = await this.pdf.getPage(this.pageNum);
		if (token !== this.renderToken) return;
		const w = this.stage.clientWidth - 24;
		const h = this.stage.clientHeight - 24;
		if (w <= 0 || h <= 0) return;
		const base = page.getViewport({ scale: 1 });
		const fit = Math.min(w / base.width, h / base.height);
		const dpr = window.devicePixelRatio || 1;
		const viewport = page.getViewport({ scale: fit * dpr });

		const canvas = document.createElement("canvas");
		canvas.width = Math.floor(viewport.width);
		canvas.height = Math.floor(viewport.height);
		canvas.style.width = canvas.width / dpr + "px";
		canvas.style.height = canvas.height / dpr + "px";
		await page.render({ canvasContext: canvas.getContext("2d"), viewport, canvas }).promise;
		if (token !== this.renderToken) return;

		this.stage.empty();
		this.stage.appendChild(canvas);
		this.pageLabel.setText(`${this.pageNum} / ${this.pdf.numPages}`);
	}
}

module.exports = class KeynoteViewerPlugin extends Plugin {
	async onload() {
		this.pending = new Map();
		this.registerView(VIEW_TYPE, (leaf) => new KeynoteView(leaf, this));
		this.registerExtensions(["key"], VIEW_TYPE);
		if (process.platform !== "darwin") {
			new Notice("Keynote Viewer: requires macOS with Keynote installed.");
		}
	}

	cachePdfPath(file) {
		const adapter = this.app.vault.adapter;
		const full = adapter.getFullPath(file.path);
		const stat = fs.statSync(full);
		const key = crypto.createHash("sha1").update(`${full}|${stat.mtimeMs}|${stat.size}`).digest("hex");
		const dir = path.join(adapter.getBasePath(), this.manifest.dir, "cache");
		fs.mkdirSync(dir, { recursive: true });
		return { full, pdf: path.join(dir, key + ".pdf") };
	}

	exportToPdf(file, force) {
		if (!(this.app.vault.adapter instanceof FileSystemAdapter)) {
			return Promise.reject(new Error("Only local vaults are supported."));
		}
		if (process.platform !== "darwin") {
			return Promise.reject(new Error("Keynote export is only available on macOS."));
		}
		const { full, pdf } = this.cachePdfPath(file);
		if (!force && fs.existsSync(pdf)) return Promise.resolve(pdf);
		if (this.pending.has(pdf)) return this.pending.get(pdf);

		const job = new Promise((resolve, reject) => {
			execFile("osascript", ["-e", EXPORT_SCRIPT, full, pdf], { timeout: 180000 }, (err, _out, stderr) => {
				this.pending.delete(pdf);
				if (err) return reject(new Error((stderr || err.message).trim()));
				resolve(pdf);
			});
		});
		this.pending.set(pdf, job);
		return job;
	}
};
