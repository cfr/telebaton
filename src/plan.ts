export interface PlanItem {
    id: string;
    number: string;
    text: string;
}

export function taskRange(items: PlanItem[], range: string): PlanItem[] {
    const match = /^(\d{1,4})?(?:-|\.{2,3})(\d{1,4})$/.exec(range);
    if (!match) throw new Error('use /next [agent] 311..313 for an inclusive task range, or ..313 to start at the first Next item');
    const start = match[1] ?? items[0]?.number;
    if (start === undefined) throw new Error('PLAN.md "Next" is empty');
    const first = Number(start), last = Number(match[2]);
    if (first > last) throw new Error('task range must be ascending');
    const selected: PlanItem[] = [];
    for (let n = first; n <= last; n++) {
        const number = String(n).padStart(4, '0');
        const matches = items.filter((item) => item.number === number);
        if (matches.length !== 1) throw new Error(`task ${number} must appear exactly once in PLAN.md Next (found ${matches.length})`);
        selected.push(matches[0]);
    }
    return selected;
}

export function queuedTask(items: PlanItem[], id: string): PlanItem {
    const matches = items.filter((item) => item.id === id);
    if (matches.length === 1) return matches[0];
    const number = idNumber(id);
    const current = items.filter((item) => item.number === number);
    const moved = items.filter((item) => item.id !== id && item.id.slice(5) === id.slice(5));
    throw new Error([
        'task queue paused: PLAN.md Next changed since the range was confirmed.',
        `Queued task: ${id} (${matches.length ? `appears ${matches.length} times` : 'no longer exists'}).`,
        `Current entry for ${number}: ${current.map((item) => item.id).join(', ') || '(none)'}.`,
        ...(moved.length ? [`The same task name now appears as: ${moved.map((item) => item.id).join(', ')}.`] : []),
        'Use /todo to check the revised plan and endpoint, then /next [agent] NNNN..NNNN to confirm a replacement range, ' +
            'or /next cancel to clear the queue. /next alone retries the saved IDs.',
    ].join('\n'));
}

function nextSection(plan: string): string[] {
    const lines = plan.split('\n');
    const start = lines.findIndex((l) => /^## Next\s*$/.test(l));
    if (start < 0) {
        return [];
    }
    const end = lines.findIndex((l, i) => i > start && l.startsWith('## '));
    return lines.slice(start + 1, end < 0 ? undefined : end);
}

export function emptyNextMessage(plan: string): string {
    const bullets = nextSection(plan).filter((l) => l.startsWith('- ')).length;
    return bullets
        ? `PLAN.md "Next" has ${bullets} item(s), none starting with \`- NNNN-slug:\` (e.g. \`- 0059-normalize-input:\`)`
        : 'PLAN.md "Next" is empty';
}

export function nextReport(plan: string): string {
    const items = parseNext(plan);
    const bullets = nextSection(plan).filter((l) => l.startsWith('- ')).length;
    const lines = [items.length ? `"Next": ${items.map((i) => i.id).join(', ')}` : emptyNextMessage(plan)];
    if (items.length && bullets > items.length) {
        lines.push(`warning: ${bullets - items.length} "Next" item(s) do not start with \`- NNNN-slug:\`; /next skips them`);
    }
    return lines.join('\n');
}

export function parseNext(plan: string): PlanItem[] {
    const items: PlanItem[] = [];
    let current: string[] | null = null;
    const flush = () => {
        if (!current) {
            return;
        }
        // planners sometimes copy CHANGELOG's `- NNNN-slug (title):` form
        const m = /^- (\d{4})-([a-z0-9]+(?:-[a-z0-9]+)*)(?=:| \()/.exec(current[0]);
        if (m) {
            items.push({ id: `${m[1]}-${m[2]}`, number: m[1], text: current.join('\n').trimEnd() });
        }
        current = null;
    };
    for (const line of nextSection(plan)) {
        if (line.startsWith('- ')) {
            flush();
            current = [line];
        } else if (current && (line === '' || line.startsWith(' '))) {
            current.push(line);
        } else {
            flush();
        }
    }
    flush();
    return items;
}

export function idNumber(id: string): string {
    return /^(\d{4})/.exec(id)?.[1] ?? id;
}

export function summary(item: PlanItem): string {
    const first = item.text.split('\n')[0].replace(/^- \d{4}-[a-z0-9-]+:?\s*/, '');
    return `${item.id}: ${first}`;
}
