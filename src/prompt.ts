import { App, Modal, Setting } from "obsidian";

/** Minimal single-field text prompt (Obsidian has no built-in prompt). */
export class PromptModal extends Modal {
	private value: string;

	constructor(
		app: App,
		private opts: { title: string; placeholder?: string; initial?: string; cta?: string },
		private onSubmit: (value: string) => void
	) {
		super(app);
		this.value = opts.initial ?? "";
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.createEl("h3", { text: this.opts.title });

		const setting = new Setting(contentEl).addText((t) => {
			t.setPlaceholder(this.opts.placeholder ?? "")
				.setValue(this.value)
				.onChange((v) => (this.value = v));
			t.inputEl.setCssStyles({ width: "100%" });
			t.inputEl.focus();
			t.inputEl.onkeydown = (e) => {
				if (e.key === "Enter") this.submit();
			};
		});
		setting.settingEl.setCssStyles({ border: "none" });

		new Setting(contentEl)
			.addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()))
			.addButton((b) =>
				b
					.setButtonText(this.opts.cta ?? "OK")
					.setCta()
					.onClick(() => this.submit())
			);
	}

	private submit(): void {
		const v = this.value.trim();
		this.close();
		if (v) this.onSubmit(v);
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
