import * as fs from "fs";
import * as path from "path";
import { pluginDataDir } from "../auth/secureStore";

/**
 * Append-only point-in-time log (spec §9). Written each sync so time-based
 * metrics (open counts on past dates) can accrue — thin at cold start.
 * Stored out-of-vault as JSON lines.
 */
export interface Snapshot {
	date: string; // YYYY-MM-DD (local)
	ts: number;
	open: number;
	completed: number;
}

export class EventLog {
	private file: string;

	constructor(vaultBasePath: string) {
		this.file = path.join(pluginDataDir(vaultBasePath), "events.jsonl");
	}

	append(s: Snapshot): void {
		try {
			fs.mkdirSync(path.dirname(this.file), { recursive: true });
			fs.appendFileSync(this.file, JSON.stringify(s) + "\n");
		} catch (e) {
			console.error("[msft-todo-sync] event log append failed:", (e as Error).message);
		}
	}

	read(): Snapshot[] {
		try {
			if (!fs.existsSync(this.file)) return [];
			return fs
				.readFileSync(this.file, "utf8")
				.split(/\r?\n/)
				.filter((l) => l.trim().length)
				.map((l) => JSON.parse(l) as Snapshot);
		} catch (e) {
			console.error("[msft-todo-sync] event log read failed:", (e as Error).message);
			return [];
		}
	}

	/** Last snapshot per calendar date, ascending. */
	dailySeries(): Snapshot[] {
		const byDate = new Map<string, Snapshot>();
		for (const s of this.read()) byDate.set(s.date, s); // later overwrites earlier
		return [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
	}
}
