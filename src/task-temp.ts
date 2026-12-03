import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AgentConfig } from './config.ts';
import type { PendingWorkState } from './agents/types.ts';
import type { Store } from './state.ts';

export interface TempOwner {
    id: string;
    agent: AgentConfig;
    title: string;
    cwd: string;
    pendingWorkState?: PendingWorkState;
}

export interface TaskTemp {
    task: string;
    owners: TempOwner[];
    finished?: boolean;
    cleaned?: boolean;
    device?: number;
    inode?: number;
    blocker?: string;
}

export function temporaryEnvironment(directory?: string): NodeJS.ProcessEnv | undefined {
    return directory ? { ...process.env, TMPDIR: directory, TMP: directory, TEMP: directory } : undefined;
}

export function temporaryPrompt(text: string, directory?: string): string {
    if (!directory) return text;
    const quoted = "'" + directory.replaceAll("'", "'\\''") + "'";
    return text + '\n\nTask temporary files:\n' +
        `Use ${directory} for all temporary files, copied builds, probes, captures and browser profiles. ` +
        `For every shell command export TMPDIR=${quoted} TMP=${quoted} TEMP=${quoted}; ` +
        'use that directory instead of hardcoded /tmp/opencode or other shared /tmp paths. ' +
        'All sessions for this task share it. It survives failures, stops and restarts, but Telebaton removes it ' +
        'after the task finishes. Put evidence needed later in your report or durable project logs. ' +
        'These instructions do not authorize actions otherwise forbidden in a read-only session.';
}

// Detached tools can outlive a provider turn. Check the directory against live process
// arguments, working directories, mappings and open files before removing its contents.
export function temporaryFilesInUse(directory: string): string | undefined {
    if (!existsSync('/proc') || !process.getuid) return 'live process inspection is unavailable';
    const refers = (value: string) => value.includes(directory);
    for (const pid of readdirSync('/proc').filter(p => /^\d+$/.test(p))) {
        try {
            if (statSync(`/proc/${pid}`).uid !== process.getuid()) continue;
            const values = [readFileSync(`/proc/${pid}/cmdline`, 'utf8'), readlinkSync(`/proc/${pid}/cwd`),
                readFileSync(`/proc/${pid}/maps`, 'utf8')];
            for (const fd of readdirSync(`/proc/${pid}/fd`)) {
                try { values.push(readlinkSync(`/proc/${pid}/fd/${fd}`)); }
                catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
            }
            if (values.some(refers)) return `temporary files still used by process ${pid}`;
        } catch (e) {
            if (!['ENOENT', 'ESRCH'].includes((e as NodeJS.ErrnoException).code ?? '')) return `cannot inspect process ${pid}`;
        }
    }
}

// Only directories allocated here are eligible. No before/after diff of shared /tmp
// can safely attribute files created by concurrent or external sessions.
export class TaskTemps {
    readonly root: string;
    private store: Store;

    constructor(store: Store, stateFile: string) {
        this.store = store;
        const key = createHash('sha256').update(resolve(stateFile)).digest('hex').slice(0, 16);
        this.root = join(tmpdir(), `telebaton-tasks-${key}`);
    }

    directory(id: string): string {
        if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('invalid task temporary directory ID');
        return join(this.root, id);
    }

    allocate(task: string): string {
        const id = randomUUID();
        (this.store.state.taskTemps ??= {})[id] = { task, owners: [] };
        this.activate(id);
        return id;
    }

    activate(id: string): string {
        const record = this.store.state.taskTemps?.[id];
        if (!record) throw new Error('task temporary directory is not recorded');
        mkdirSync(this.root, { recursive: true, mode: 0o700 });
        if (lstatSync(this.root).isSymbolicLink()) throw new Error('task temporary root must not be a symlink');
        const directory = this.directory(id);
        const existed = existsSync(directory);
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        const stat = lstatSync(directory);
        if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('task temporary directory was replaced');
        if (existed && !record.cleaned && record.inode !== undefined && (record.inode !== stat.ino || record.device !== stat.dev)) {
            throw new Error('task temporary directory identity changed');
        }
        record.device = stat.dev;
        record.inode = stat.ino;
        record.finished = false;
        record.cleaned = false;
        record.blocker = undefined;
        this.store.save();
        return directory;
    }

    attach(id: string, owner: TempOwner) {
        const record = this.store.state.taskTemps![id];
        const index = record.owners.findIndex(o => o.id === owner.id);
        if (index < 0) record.owners.push(owner);
        else record.owners[index] = owner;
        this.store.save();
    }

    finish(task: string) {
        for (const record of Object.values(this.store.state.taskTemps ?? {})) {
            if (record.task === task) record.finished = true;
        }
        this.store.save();
    }

    get pending(): boolean {
        return Object.values(this.store.state.taskTemps ?? {}).some(r => r.finished && !r.cleaned);
    }

    async clean(check: (record: TaskTemp, directory: string) => Promise<string | undefined>,
        inUse = temporaryFilesInUse): Promise<{ task: string; directory: string; blocker?: string }[]> {
        const notices: { task: string; directory: string; blocker?: string }[] = [];
        for (const [id, record] of Object.entries(this.store.state.taskTemps ?? {})) {
            if (!record.finished || record.cleaned) continue;
            const directory = this.directory(id);
            try {
                let blocker = await check(record, directory);
                if (!record.finished) continue; // a concurrent /continue reopened this task
                if (!blocker && existsSync(directory)) {
                    if (lstatSync(this.root).isSymbolicLink()) throw new Error('task temporary root was replaced');
                    const stat = lstatSync(directory);
                    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.ino !== record.inode || stat.dev !== record.device) {
                        throw new Error('task temporary directory was replaced');
                    }
                    blocker = inUse(directory);
                    if (!blocker) rmSync(directory, { recursive: true });
                }
                if (!blocker) record.cleaned = true;
                if (!blocker || record.blocker !== blocker) notices.push({ task: record.task, directory, blocker });
                record.blocker = blocker;
            } catch (e) {
                const blocker = (e as Error).message;
                if (record.blocker !== blocker) notices.push({ task: record.task, directory, blocker });
                record.blocker = blocker;
            }
            this.store.save();
        }
        return notices;
    }
}
