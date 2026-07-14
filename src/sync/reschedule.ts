import { App, Modal } from "obsidian";

export interface RescheduleItem {
	listId: string;
	msid: string;
	title: string;
	due: string | null;
}

/**
 * Bulk reschedule preview (spec §13). Always shows the affected tasks + target
 * date and applies only on confirm. The date is editable in the dialog.
 */
export class ReschedulePreviewModal extends Modal {
	private items: RescheduleItem[];
	private date: string;
	private onConfirm: (date: string) => void;

	constructor(
		app: App,
		items: RescheduleItem[],
		defaultDate: string,
		onConfirm: (date: string) => void
	) {
		super(app);
		this.items = items;
		this.date = defaultDate;
		this.onConfirm = onConfirm;
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.createEl("h2", { text: "Reschedule remaining tasks" });

		if (this.items.length === 0) {
			contentEl.createEl("p", { text: "No incomplete tasks due today or overdue in this view." });
			const btns = contentEl.createDiv({ cls: "modal-button-container" });
			btns.createEl("button", { text: "Close" }).onclick = () => this.close();
			return;
		}

		const dateRow = contentEl.createDiv({ cls: "mtd-detail-field" });
		dateRow.createSpan({ text: "New due date" });
		const dateInput = dateRow.createEl("input", { type: "date" });
		dateInput.value = this.date;
		dateInput.onchange = () => (this.date = dateInput.value);

		contentEl.createEl("p", {
			text: `${this.items.length} task(s) will move (incomplete, due today or overdue):`,
		});
		const ul = contentEl.createEl("ul");
		for (const it of this.items.slice(0, 40)) {
			ul.createEl("li", { text: `${it.title}${it.due ? `  (was ${it.due})` : ""}` });
		}
		if (this.items.length > 40) ul.createEl("li", { text: `…and ${this.items.length - 40} more` });

		const btns = contentEl.createDiv({ cls: "modal-button-container" });
		btns.createEl("button", { text: "Cancel" }).onclick = () => this.close();
		const apply = btns.createEl("button", { text: "Apply", cls: "mod-cta" });
		apply.onclick = () => {
			if (!this.date) return;
			this.close();
			this.onConfirm(this.date);
		};
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
