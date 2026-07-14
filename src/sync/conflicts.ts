import { App, TFile, normalizePath } from "obsidian";

const CONFLICT_FILE = "Sync Conflicts.md";

export interface ConflictEntry {
	taskTitle: string;
	listName: string;
	winner: "Microsoft" | "Obsidian";
	losingSummary: string;
}

/**
 * Append conflict records to a vault note so the losing side of a two-sided
 * edit is never silently lost (spec §7).
 */
export async function logConflicts(app: App, entries: ConflictEntry[]): Promise<void> {
	if (entries.length === 0) return;

	const path = normalizePath(CONFLICT_FILE);
	const stamp = new Date().toLocaleString();
	let block = `\n## Conflict — ${stamp}\n\n`;
	for (const e of entries) {
		block +=
			`- **${e.taskTitle}** (list: ${e.listName}) — kept the **${e.winner}** version. ` +
			`Discarded: ${e.losingSummary}\n`;
	}

	const existing = app.vault.getAbstractFileByPath(path);
	if (existing instanceof TFile) {
		await app.vault.append(existing, block);
	} else {
		await app.vault.create(
			path,
			`# Sync Conflicts\n\nWhen a task was edited on both sides, the newer edit won ` +
				`and the older one is recorded here.\n${block}`
		);
	}
}
