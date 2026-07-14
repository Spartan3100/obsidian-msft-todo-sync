import { App, Modal } from "obsidian";

export interface FirstRunPlan {
	listName: string;
	taskTitles: string[];
}

/**
 * First-run safety (spec §7): before the first sync of a list writes anything,
 * show what will be created locally and require confirmation.
 */
export class FirstRunPreviewModal extends Modal {
	private plans: FirstRunPlan[];
	private onConfirm: () => void;
	private onCancel: () => void;
	private decided = false;

	constructor(app: App, plans: FirstRunPlan[], onConfirm: () => void, onCancel: () => void) {
		super(app);
		this.plans = plans;
		this.onConfirm = onConfirm;
		this.onCancel = onCancel;
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.createEl("h2", { text: "First sync — preview" });

		const total = this.plans.reduce((n, p) => n + p.taskTitles.length, 0);
		contentEl.createEl("p", {
			text:
				`The first sync of ${this.plans.length} list(s) will create ${total} task note ` +
				`entr${total === 1 ? "y" : "ies"} in your vault. Nothing is changed in Microsoft To Do. ` +
				`Review below and confirm.`,
		});

		for (const plan of this.plans) {
			contentEl.createEl("h4", { text: `${plan.listName} (${plan.taskTitles.length})` });
			const ul = contentEl.createEl("ul");
			for (const title of plan.taskTitles.slice(0, 25)) {
				ul.createEl("li", { text: title });
			}
			if (plan.taskTitles.length > 25) {
				ul.createEl("li", { text: `…and ${plan.taskTitles.length - 25} more` });
			}
		}

		const btns = contentEl.createDiv({ cls: "modal-button-container" });
		const cancel = btns.createEl("button", { text: "Cancel" });
		cancel.onclick = () => {
			this.decided = true;
			this.close();
			this.onCancel();
		};
		const confirm = btns.createEl("button", { text: "Create notes", cls: "mod-cta" });
		confirm.onclick = () => {
			this.decided = true;
			this.close();
			this.onConfirm();
		};
	}

	onClose(): void {
		this.contentEl.empty();
		if (!this.decided) this.onCancel();
	}
}
