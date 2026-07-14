import { TodoTask } from "./graph/types";
import { graphDateOnly } from "./parser/tasks";

/**
 * Local, transparent task-prioritization heuristic. No data leaves the machine
 * — safe for client/customer names. Scores each open task from due date,
 * overdue status, urgent wording, existing importance, and age, then suggests
 * whether to flag it important and/or schedule it.
 */
export interface TaskLite {
	task: TodoTask;
	listId: string;
	listName: string;
}

export interface ScoredTask extends TaskLite {
	score: number;
	reasons: string[];
	suggestImportant: boolean;
	suggestDue?: string;
}

const URGENT =
	/\b(urgent|asap|immediately|critical|deadline|eod|end of day|priority|escalat\w*|blocker|overdue|time[- ]?sensitive)\b/i;

// Overdue (50), due today (32), or urgent wording (30) each qualify alone;
// weaker signals (due soon, aging) must combine.
const IMPORTANT_THRESHOLD = 30;

export function scoreTasks(items: TaskLite[], today: string): ScoredTask[] {
	const out: ScoredTask[] = [];
	for (const it of items) {
		const t = it.task;
		if (t.status === "completed") continue;

		let score = 0;
		const reasons: string[] = [];
		const due = graphDateOnly(t.dueDateTime);

		if (due) {
			if (due < today) {
				score += 50;
				reasons.push("Overdue");
			} else if (due === today) {
				score += 32;
				reasons.push("Due today");
			} else {
				const days = Math.round((Date.parse(due) - Date.parse(today)) / 86400000);
				if (days <= 3) {
					score += 18;
					reasons.push("Due soon");
				} else if (days <= 7) {
					score += 8;
				}
			}
		}

		if (URGENT.test(`${t.title ?? ""} ${t.body?.content ?? ""}`)) {
			score += 30;
			reasons.push("Urgent wording");
		}
		if (t.importance === "high") {
			score += 20;
			reasons.push("Already flagged");
		} else if (t.importance === "low") {
			score -= 12;
		}
		if (t.createdDateTime) {
			const age = Math.round((Date.parse(today) - Date.parse(t.createdDateTime.slice(0, 10))) / 86400000);
			if (age >= 14) {
				score += 6;
				reasons.push("Aging");
			}
		}

		const suggestImportant = score >= IMPORTANT_THRESHOLD && t.importance !== "high";
		let suggestDue: string | undefined;
		if (score >= IMPORTANT_THRESHOLD) {
			if (!due) suggestDue = today; // schedule undated high-priority for today
			else if (due < today) suggestDue = today; // pull overdue into today
		}

		out.push({ ...it, score, reasons, suggestImportant, suggestDue });
	}
	out.sort((a, b) => b.score - a.score);
	return out;
}
