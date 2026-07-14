import { DateTimeTimeZone, Importance, TodoTask } from "../graph/types";

/**
 * Task <-> Tasks-plugin line mapping (spec §6). Phase 2 is one-way render only
 * (Graph task -> line); line parsing arrives with two-way sync in Phase 3.
 *
 * Identity comment carried on every managed line so it survives edits:
 *   - [ ] Title 📅 2026-07-15 ⏫ <!-- msid:<taskId>|listId:<listId> -->
 */

// Legacy long form (still parsed for back-compat) + the new compact tag.
const MSID_RE = /<!--\s*msid:([^|]+)\|listId:([^\s]+?)\s*-->/;
const MTD_RE = /<!--\s*mtd:([0-9a-z]+)\s*-->/;

/**
 * To Do stores due/completed as all-day values, e.g.
 * { dateTime: "2026-07-15T00:00:00.0000000", timeZone: "UTC" }.
 * The intended calendar date is the date part as-is — converting through a
 * local Date() can shift it a day across time zones (spec §17). So take the
 * literal YYYY-MM-DD prefix.
 */
export function graphDateOnly(dt?: DateTimeTimeZone | null): string | null {
	if (!dt?.dateTime) return null;
	const m = dt.dateTime.match(/^(\d{4})-(\d{2})-(\d{2})/);
	return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

function priorityMarker(importance?: Importance): string {
	if (importance === "high") return " ⏫";
	if (importance === "low") return " 🔽";
	return ""; // normal -> no marker
}

/** Strip anything that would break a single Markdown list line or the comment. */
function sanitizeInline(text: string): string {
	return text.replace(/\r?\n/g, " ").replace(/-->/g, "—>").trim();
}

/**
 * Compact, stable per-task key derived from the Graph id, so the hidden tag
 * stays tiny. Deterministic — never stored; the engine matches a line's key to
 * a task by re-hashing task ids.
 */
export function shortKey(msid: string): string {
	let h1 = 0x811c9dc5;
	let h2 = 5381;
	for (let i = 0; i < msid.length; i++) {
		const c = msid.charCodeAt(i);
		h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
		h2 = ((h2 << 5) + h2 + c) >>> 0;
	}
	return (h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0")).slice(0, 12);
}

/** Hidden identity tag appended to a managed line (invisible in reading view). */
export function buildTag(msid: string): string {
	return `<!--mtd:${shortKey(msid)}-->`;
}

/** Parse either the compact key or the legacy msid/listId comment. */
export function parseIdComment(
	line: string
): { msid?: string; listId?: string; key?: string } | null {
	const legacy = line.match(MSID_RE);
	if (legacy) return { msid: legacy[1].trim(), listId: legacy[2].trim() };
	const compact = line.match(MTD_RE);
	if (compact) return { key: compact[1] };
	return null;
}

/** Render just the task line (no indented body), with optional leading indent. */
export function renderTaskInline(task: TodoTask, listId: string, indent = ""): string {
	const done = task.status === "completed";
	const box = done ? "x" : " ";
	let line = `${indent}- [${box}] ${sanitizeInline(task.title ?? "(untitled)")}`;

	const due = graphDateOnly(task.dueDateTime);
	if (due) line += ` 📅 ${due}`;

	line += priorityMarker(task.importance);

	const completed = graphDateOnly(task.completedDateTime);
	if (done && completed) line += ` ✅ ${completed}`;

	if (task.recurrence) line += " 🔁";

	line += ` ${buildTag(task.id)}`;
	return line;
}

/** Render a single Graph task as a managed Tasks-format line (+ indented body). */
export function renderTaskLine(task: TodoTask, listId: string): string {
	let line = renderTaskInline(task, listId);

	// Body -> indented continuation lines (partial, spec §6).
	const body = (task.body?.content ?? "").trim();
	if (body) {
		for (const raw of body.split(/\r?\n/)) {
			const bl = raw.trimEnd();
			if (bl.length) line += `\n    ${sanitizeInline(bl)}`;
		}
	}
	return line;
}

/** Comparator: due date ascending (undated last), then title. */
function compareTasks(a: TodoTask, b: TodoTask): number {
	const da = graphDateOnly(a.dueDateTime);
	const db = graphDateOnly(b.dueDateTime);
	if (da && db && da !== db) return da < db ? -1 : 1;
	if (da && !db) return -1;
	if (!da && db) return 1;
	return (a.title ?? "").localeCompare(b.title ?? "");
}

/** Render a full managed note for one list. */
export function renderListNote(
	listName: string,
	listId: string,
	tasks: TodoTask[]
): string {
	const open = tasks.filter((t) => t.status !== "completed").sort(compareTasks);
	const done = tasks.filter((t) => t.status === "completed").sort(compareTasks);

	const lines: string[] = [];
	// Frontmatter marks the note as plugin-managed and records the list id.
	lines.push("---");
	lines.push("msft-todo-managed: true");
	lines.push(`msft-todo-list-id: ${listId}`);
	lines.push(`msft-todo-list-name: ${JSON.stringify(listName)}`);
	lines.push("---");
	lines.push("");
	lines.push(`# ${listName}`);
	lines.push("");
	lines.push(
		"> [!info]- Synced with Microsoft To Do (two-way). Tip: switch to Reading " +
			"view, or use the To Do view, for the cleanest look."
	);
	lines.push("");

	if (open.length === 0 && done.length === 0) {
		lines.push("*No tasks.*");
	}
	for (const t of open) lines.push(renderTaskLine(t, listId));

	if (done.length > 0) {
		lines.push("");
		// Foldable, collapsed by default so completed clutter stays out of the way.
		lines.push(`> [!success]- Completed (${done.length})`);
		for (const t of done) lines.push(`> ${renderTaskInline(t, listId)}`);
	}

	return lines.join("\n") + "\n";
}

/** Make a list name safe for a vault file name. */
export function sanitizeFileName(name: string): string {
	const cleaned = name.replace(/[\\/:*?"<>|#^[\]]/g, " ").replace(/\s+/g, " ").trim();
	return cleaned.length ? cleaned : "Untitled list";
}

// ===========================================================================
// Line parsing + signatures (Phase 3 two-way)
// ===========================================================================

export interface ParsedTaskLine {
	indent: string;
	done: boolean;
	title: string;
	due: string | null;
	importance: Importance | null;
	completed: string | null;
	msid: string | null;
	listId: string | null;
	key: string | null;
}

// Tolerates blockquote/callout prefixes (completed tasks render inside a callout).
const TASK_LINE_RE = /^(\s*(?:>\s?)*)[-*] \[([ xX])\]\s?(.*)$/;
const DUE_RE = /📅\s*(\d{4}-\d{2}-\d{2})/;
const DONE_DATE_RE = /✅\s*(\d{4}-\d{2}-\d{2})/;

/** Detect and parse a managed/checklist task line. Returns null if not a task. */
export function parseTaskLine(line: string): ParsedTaskLine | null {
	const m = line.match(TASK_LINE_RE);
	if (!m) return null;
	const indent = m[1];
	const done = m[2].toLowerCase() === "x";
	let content = m[3];

	const id = parseIdComment(content);
	content = content.replace(MSID_RE, "").replace(MTD_RE, "");

	const dueM = content.match(DUE_RE);
	const due = dueM ? dueM[1] : null;
	content = content.replace(DUE_RE, "");

	const compM = content.match(DONE_DATE_RE);
	const completed = compM ? compM[1] : null;
	content = content.replace(DONE_DATE_RE, "");

	let importance: Importance | null = null;
	if (/[⏫🔺]/u.test(content)) importance = "high";
	else if (/[🔽⏬]/u.test(content)) importance = "low";
	else if (/🔼/u.test(content)) importance = "normal";
	content = content.replace(/[⏫🔺🔽⏬🔼🔁]/gu, "");

	const title = content.replace(/\s+/g, " ").trim();

	return {
		indent,
		done,
		title,
		due,
		importance,
		completed,
		msid: id?.msid ?? null,
		listId: id?.listId ?? null,
		key: id?.key ?? null,
	};
}

/**
 * Stable signature of the two-way fields of a task, used to detect local edits.
 * Must produce identical output whether computed from a Graph task or a parsed
 * local line — so both feed through the same normalizer.
 */
function signature(done: boolean, title: string, due: string | null, imp: Importance | null): string {
	return [done ? "1" : "0", sanitizeInline(title), due ?? "", imp ?? "normal"].join("|");
}

export function signatureFromTask(task: TodoTask): string {
	return signature(
		task.status === "completed",
		task.title ?? "",
		graphDateOnly(task.dueDateTime),
		task.importance ?? null
	);
}

export function signatureFromParsed(p: ParsedTaskLine): string {
	return signature(p.done, p.title, p.due, p.importance);
}

/** All-day date string -> Graph DateTimeTimeZone (UTC midnight, no TZ shift). */
export function dateToGraph(date: string): DateTimeTimeZone {
	return { dateTime: `${date}T00:00:00.0000000`, timeZone: "UTC" };
}

/** Build a Graph task body from a parsed local line (for create/PATCH). */
export function parsedToGraph(p: ParsedTaskLine): Partial<TodoTask> {
	const body: Partial<TodoTask> = {
		title: p.title || "(untitled)",
		status: p.done ? "completed" : "notStarted",
		importance: p.importance ?? "normal",
	};
	body.dueDateTime = p.due ? dateToGraph(p.due) : null as unknown as undefined;
	// Only send a completion date when the line actually carries one (✅ date).
	// Otherwise leave it to Graph — sending "today" would overwrite the real
	// completion date on any later push.
	if (p.done && p.completed) {
		body.completedDateTime = dateToGraph(p.completed);
	}
	return body;
}
