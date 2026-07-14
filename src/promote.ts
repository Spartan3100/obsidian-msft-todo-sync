import { App, FuzzySuggestModal } from "obsidian";

interface Choice {
	id: string; // "" means "type a new/other name"
	label: string;
}

/**
 * List picker for "Send to Microsoft To Do". Offers existing lists plus the
 * default inbox; choosing resolves to a list name the engine creates if needed.
 */
export class PromoteListModal extends FuzzySuggestModal<Choice> {
	private choices: Choice[];
	private onChoose: (name: string) => void;

	constructor(
		app: App,
		listNames: string[],
		inboxName: string,
		onChoose: (name: string) => void
	) {
		super(app);
		this.onChoose = onChoose;
		const seen = new Set<string>();
		this.choices = [];
		for (const n of [inboxName, ...listNames]) {
			if (seen.has(n.toLowerCase())) continue;
			seen.add(n.toLowerCase());
			this.choices.push({ id: n, label: n === inboxName ? `${n} (inbox)` : n });
		}
		this.setPlaceholder("Choose a Microsoft To Do list…");
	}

	getItems(): Choice[] {
		return this.choices;
	}

	getItemText(item: Choice): string {
		return item.label;
	}

	onChooseItem(item: Choice): void {
		this.onChoose(item.id);
	}
}
