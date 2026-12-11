import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { CodexAdapter } from './agents/codex.ts';
import { ClaudeAdapter } from './agents/claude.ts';
import { OpencodeAdapter } from './agents/opencode.ts';
import type { Adapter, AgentSession, Asker, Question, TurnResult, TurnState, UnsolicitedEvent } from './agents/types.ts';
import {
    fill,
    loadProjectConfig,
    projectConfigPath,
    parseProjectConfig,
    planValidationGuidance,
    type AgentConfig,
    type LocalConfig,
    type ProjectCommand,
    type ProjectConfig,
    type Role,
    type SessionRole,
} from './config.ts';
import { FeedbackTracker, feedbackContract, commitGuidance } from './feedback.ts';
import { hasFeedbackFence } from './findings.ts';
import { escapeHtml } from './format.ts';
import { Jobs, logTail, readLog } from './jobs.ts';
import { renderMarkdown, usageMetadata } from './logs/markdown.ts';
import { emptyNextMessage, idNumber, nextReport, parseNext, queuedTask, summary, taskRange, type PlanItem } from './plan.ts';
import { git, tail } from './proc.ts';
import * as repo from './repo.ts';
import type { SessionRef, State, Store } from './state.ts';
import { describeError, type Messenger } from './telegram.ts';
import { defaultRoles, editRoleDefaults, onlyRoleChanges, swapRoleDefaults } from './roles.ts';
import { AgentLimits } from './limits.ts';
import { NotificationOutbox } from './notifications.ts';
import { MaintenanceFlow } from './maintenance.ts';
import { backUpTaskAbort, captureTaskCheckpoint, recordTaskCommits, restoreTaskCheckpoint, validateTaskRollback } from './abort.ts';
import { TaskTemps, temporaryEnvironment } from './task-temp.ts';

type Busy = Role | 'gate' | `/${string}` | null;

const roles: readonly string[] = ['implement', 'feedback', 'review', 'plan'];

const help = `/next [agent] [id] - start the next PLAN item (or a given one)
/next [agent] 311..313 - run an inclusive task range; ..313 starts at the first Next item; /next resumes, /next cancel clears the queue
/review [agent] [id] - review the current task (or a task done outside Telebaton)
/fix [notes] - reviewer applies fixes and commits
/feedback [agent] - run a feedback check of the current task now (one more round)
/skip - skip the current feedback step, then continue or finish
/continue [role] [notes] - resume the latest activity (and its task queue); an explicit role overrides the target
/gate - run the gate on the current session's commits now, then continue as after a turn
/recover - resume a saved successful gate and retry pending notifications
/todo [id] - list PLAN.md "Next" items (or show one in full)
/queue - list remaining queued tasks
/plan [agent] [topic] - planning discussion (edits PLAN.md only)
/maintenance init R01 [agent] [focus] - generate a maintenance review campaign
/maintenance R01.01[-R01.05] [agent] - review chunks sequentially, read-only; also accepts .. and ...
/maintenance [status|cancel|retry R01.01 [agent]|edit R01 notes] - inspect, resume or manage reviews
/chat [new] [agent] <message> - read-only chat about the project, alongside running work
/chat stop - close the chat session (its log stays)
/summary [role] [agent] - an agent reads the running (or focused) session's log and sums it up
/plan done (or /plan stop) - write the agreed items, then commit / keep / discard
/agents - configured agent aliases and models
/usage - live account quotas, reset times, and API balances
/roles [role agents...] - show defaults or edit them while no task is in progress
/swap <agent1> <agent2> - exchange two uniquely assigned role defaults
/agent <alias> - hand off the current task's focused role; /continue to resume
/status - current task, step, sessions, last gate
/stop [implement|feedback|review|chat|plan|maintenance] - interrupt the running agent or an explicit session
/abort [task|maintenance] - discard the active session/queue and undo implementation task changes
/log [path] - list session logs, or attach a saved log/report
/diff [hash] - request the current task diff, or a single commit patch
Plain text goes to the current session; reply to an agent message to reach that session.`;

function slug(text: string): string {
    return (
        text
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-|-$/g, '')
            .slice(0, 40) || 'topic'
    );
}

export class Telebaton {
    private project: ProjectConfig;
    private adapters: Record<AgentConfig['harness'], Adapter>;
    private live = new Map<SessionRole, AgentSession>();
    private busy: Busy = null;
    private stoppingWork = 0;
    private stoppingPaused = new Set<string>();
    private chatBusy = false;
    // A planning turn while the task runs is read-only and takes no part in `busy`.
    private planBusy = false;
    // Turns and the steps that follow them (gate, feedback, review), counting the gaps where `busy` is null.
    private flowing = 0;
    private advancingQueue = false;
    private workPoll?: ReturnType<typeof setInterval>;
    private drainingWork = false;
    private recoveringWork = false;
    private summaryBusy = false;
    private startingCommands = new Set<string>();
    private shuttingDown = false;
    private jobs: Jobs;
    private limits: AgentLimits;
    private local: LocalConfig;
    private store: Store;
    private chat: Messenger;
    private notifications: NotificationOutbox;
    private maintenance: MaintenanceFlow;
    private abortBusy = false;
    private abortRequestBusy = false;
    private temps: TaskTemps;
    private cleaningTemps = false;

    constructor(local: LocalConfig, store: Store, chat: Messenger) {
        this.local = local;
        this.store = store;
        this.temps = new TaskTemps(store, local.stateFile);
        this.chat = chat;
        this.notifications = new NotificationOutbox(store, chat);
        this.project = loadProjectConfig(local.project);
        this.adapters = { opencode: new OpencodeAdapter(local.opencodeUrl), claude: new ClaudeAdapter(), codex: new CodexAdapter(join(dirname(local.stateFile), 'codex')) };
        this.maintenance = new MaintenanceFlow({ store, project: () => this.project, adapters: () => this.adapters,
            notify: this.notifications, chat, directory: join(dirname(local.stateFile), 'maintenance') });
        this.jobs = new Jobs(join(dirname(local.stateFile), 'commands'));
        this.limits = new AgentLimits(local.opencodeUrl);
        chat.command('help', async () => chat.send(this.help()));
        chat.command('start', async () => chat.send(this.help()));
        for (const c of this.project.commands) {
            for (const name of [c.name, ...c.aliases]) {
                chat.command(name, (a) => this.projectCommand(c.name, a));
            }
        }
        chat.command('next', (a) => this.nextTask(a));
        chat.command('review', (a) => this.review(a));
        chat.command('fix', (a) => this.fix(a));
        chat.command('feedback', (a) => this.feedbackCommand(a));
        chat.command('skip', () => this.skipFeedback());
        chat.command('continue', (a) => this.continueTurn(a));
        chat.command('gate', () => this.gateCommand());
        chat.command('recover', () => this.recoverWorkflow());
        chat.command('plan', (a) => this.plan(a));
        chat.command('maintenance', (a) => this.maintenanceCommand(a));
        chat.command('todo', (a) => this.todo(a));
        chat.command('queue', () => this.queue());
        chat.command('chat', (a) => this.chatCommand(a));
        chat.command('summary', (a) => this.summary(a));
        chat.command('agents', async () => { this.reload(); await chat.send(this.agentList()); });
        chat.command('usage', (a) => this.usageCommand(a));
        chat.command('roles', (a) => this.rolesCommand(a));
        chat.command('swap', (a) => this.swapCommand(a));
        chat.command('agent', (a) => this.agentCommand(a));
        chat.command('status', async () => chat.sendHtml(this.status()));
        chat.command('stop', (a) => this.stop(a));
        chat.command('abort', (a) => this.abortCommand(a));
        chat.command('log', (a) => this.logCommand(a));
        chat.command('diff', (a) => this.diffCommand(a));
        chat.onText = (text, route) => route === 'maintenance'
            ? this.runMaintenance(() => this.maintenance.reply(text)) : this.text(text, route as SessionRole | undefined);
        for (const adapter of Object.values(this.adapters)) {
            adapter.onUnsolicited = (id, ev) => this.detach(this.unsolicited(id, ev));
        }
        // Set the guard before connecting the event stream: OpenCode can resume
        // interrupted sessions as soon as its service starts.
        for (const ref of Object.values(this.state.sessions)) {
            if (this.project.agents.get(ref.agent)?.harness === 'opencode') ref.resumeRequired = true;
        }
        this.store.save();
        for (const role of Object.keys(this.state.sessions) as SessionRole[]) {
            try {
                this.session(role);
            } catch (e) {
                console.error(`resume ${role}:`, (e as Error).message);
            }
        }
    }

    private help(): string {
        const extra = this.project.commands.map((c) => {
            const usage = c.background ? ` [stop]` : '';
            const also = c.aliases.length ? ` (also ${c.aliases.map((a) => `/${a}`).join(', ')})` : '';
            return `/${c.name}${usage} - ${c.description}${c.background ? ' (runs in the background)' : ''}${also}`;
        });
        return extra.length ? `${help}\n\nProject commands:\n${extra.join('\n')}` : help;
    }

    private async projectCommand(name: string, args: string) {
        this.reload();
        const c = this.project.commands.find((x) => x.name === name);
        if (!c) {
            await this.chat.send(`/${name} is no longer in the project configuration`);
            return;
        }
        if (c.background) {
            await this.backgroundCommand(c, args);
        } else {
            await this.oneShotCommand(c, args);
        }
    }

    private commandLine(c: ProjectCommand, args: string): string {
        return args ? `${c.cmd} ${args}` : c.cmd;
    }

    private async oneShotCommand(c: ProjectCommand, args: string) {
        this.requireIdleFlow();
        const cmd = this.commandLine(c, args);
        if (c.confirm && (await this.chat.ask(`Run /${c.name}?\n\n$ ${cmd}`, ['run', 'cancel'], false)) !== 'run') {
            return;
        }
        this.requireIdleFlow();
        this.claim(`/${c.name}`);
        try {
            await this.chat.send(`/${c.name}: running…`);
            if (this.shuttingDown) throw new Error('Telebaton is shutting down');
            const started = Date.now();
            const r = await this.jobs.run(c.name, cmd, this.project.root);
            const secs = ((Date.now() - started) / 1000).toFixed(0);
            const outcome = r.code === 0 ? 'done' : `failed (exit ${r.code})`;
            await this.chat.sendLog(`/${c.name}: ${outcome} in ${secs} s; log: ${r.log}`, logTail(r.log, 20));
        } finally {
            this.busy = null;
        }
    }

    private async backgroundCommand(c: ProjectCommand, args: string) {
        if (this.shuttingDown) throw new Error('Telebaton is shutting down');
        if (this.startingCommands.has(c.name)) {
            await this.chat.send(`/${c.name} is already starting`);
            return;
        }
        const running = this.jobs.get(c.name);
        if (args === 'stop') {
            if (!(await this.jobs.stop(c.name))) {
                await this.chat.send(`/${c.name} is not running`);
            }
            return;
        }
        if (running) {
            const mins = ((Date.now() - running.started) / 60000).toFixed(0);
            const note = args && args !== 'status' ? '\n(already running; /' + c.name + ' stop first)' : '';
            await this.chat.sendLog(`/${c.name}: running for ${mins} min (pid ${running.child.pid})${note}`, logTail(running.log, 15));
            return;
        }
        const cmd = this.commandLine(c, args === 'status' ? '' : args);
        this.startingCommands.add(c.name);
        try {
            if (c.confirm && (await this.chat.ask(`Start /${c.name}?\n\n$ ${cmd}`, ['start', 'cancel'], false)) !== 'start') {
                return;
            }
            await this.chat.send(`/${c.name}: starting…`);
            if (this.shuttingDown) throw new Error('Telebaton is shutting down');
            const job = this.jobs.start(c.name, cmd, this.project.root, (j, code) => {
                const how = j.stopping ? 'stopped' : `exited (code ${code})`;
                void this.chat.sendLog(`/${c.name}: ${how}`, logTail(j.log, 15));
            });
            this.startingCommands.delete(c.name);
            if (!c.ready) {
                setTimeout(() => {
                    if (this.jobs.get(c.name) === job) {
                        void this.chat.sendLog(`/${c.name}: running (pid ${job.child.pid})`, logTail(job.log, 15));
                    }
                }, 5000);
                return;
            }
            const ready = c.ready;
            const poll = setInterval(() => {
                if (this.jobs.get(c.name) !== job) {
                    clearInterval(poll);
                    return;
                }
                const log = readLog(job.log);
                const m = ready.exec(log);
                if (m) {
                    clearInterval(poll);
                    // the matched line and what follows it, e.g. a URL list
                    const fromMatch = log.slice(log.lastIndexOf('\n', m.index) + 1).trimEnd().split('\n').slice(0, 15);
                    void this.chat.sendLog(`/${c.name}: ready (pid ${job.child.pid})`, fromMatch.join('\n'));
                }
            }, 1000);
        } finally { this.startingCommands.delete(c.name); }
    }

    async shutdown() {
        this.shuttingDown = true;
        await this.maintenance.shutdown();
        this.notifications.close();
        if (this.workPoll) clearInterval(this.workPoll);
        this.workPoll = undefined;
        await Promise.all([this.jobs.stopAll(), ...Object.values(this.adapters).map((a) => a.shutdown?.())]);
    }

    private get state() {
        return this.store.state;
    }

    private get feedbackTracker(): FeedbackTracker {
        return new FeedbackTracker(this.store, join(dirname(this.local.stateFile), 'findings'), this.project);
    }

    private reload() {
        this.project = loadProjectConfig(this.local.project);
    }

    private agent(name: string): AgentConfig {
        const a = this.project.agents.get(name);
        if (!a) {
            throw new Error(`unknown agent "${name}"; see /agents`);
        }
        return a;
    }

    private prefix(role: SessionRole): string {
        const ref = this.state.sessions[role];
        const tag = ref ? this.agent(ref.agent).tag : '?';
        const num = role === 'plan' || role === 'chat' ? role : (this.state.task?.number ?? '');
        return `[${tag} ${num}]`.replace(' ]', ']');
    }

    private asker(role: SessionRole): Asker {
        return {
            permission: async (title, detail, patterns = []) => {
                if (this.state.sessions[role]?.resumeRequired || this.shuttingDown) return 'reject';
                const broad = patterns.length ? `always: ${patterns.join(', ')}` : undefined;
                const exact = patterns.length ? 'always: this exact command' : 'allow always';
                const choices = ['allow once', exact, ...(broad ? [broad] : []), 'deny'];
                const rules = patterns.length ? `\n\nbroader rules: ${patterns.map((p) => `Bash(${p})`).join(' ')}` : '';
                const a = await this.chat.ask(`${this.prefix(role)} ${title}\n\n${detail}${rules}`, choices, false);
                if (a === 'allow once') {
                    return 'once';
                }
                if (a === exact) {
                    return 'always';
                }
                return a === broad ? 'pattern' : 'reject';
            },
            question: async (q: Question) => {
                if (this.state.sessions[role]?.resumeRequired || this.shuttingDown) return '';
                const lines = [`${this.prefix(role)} ${q.title}`];
                if (q.detail) {
                    lines.push('', q.detail);
                }
                q.choices.forEach((c, i) => {
                    if (c.description) {
                        lines.push(`${i === 0 ? '\n' : ''}${c.label}: ${c.description}`);
                    }
                });
                const labels = q.choices.map((c) => c.label);
                const a = await this.chat.ask(lines.join('\n'), labels, q.allowText);
                if (!labels.includes(a)) {
                    await this.notifications.send(`${this.prefix(role)} working…`, role);
                }
                return a;
            },
        };
    }

    private session(role: SessionRole): AgentSession {
        let s = this.live.get(role);
        if (s) {
            return s;
        }
        const ref = this.state.sessions[role];
        if (!ref) {
            throw new Error(`no ${role} session`);
        }
        const agent = this.agent(ref.agent);
        s = this.adapters[agent.harness].resume(agent, ref.id, {
            title: ref.title,
            cwd: this.project.root,
            asker: this.asker(role),
            readOnly: role === 'chat',
            tempDir: ref.tempId ? this.temps.directory(ref.tempId) : undefined,
            pendingWorkState: this.state.sessions[role]?.pendingWorkState,
            savePendingWork: (id, state) => {
                const current = this.state.sessions[role];
                if (current?.id !== id) return;
                current.pendingWorkState = state;
                if (current.tempId) {
                    const owner = this.state.taskTemps?.[current.tempId]?.owners.find(o => o.id === id);
                    if (owner) owner.pendingWorkState = state;
                }
                this.store.save();
            },
        });
        this.live.set(role, s);
        return s;
    }

    private async createSession(role: SessionRole, agentName: string, title: string, prepare?: () => void) {
        const agent = this.agent(agentName);
        const s = await this.adapters[agent.harness].create(agent, {
            title,
            cwd: this.project.root,
            asker: this.asker(role),
            readOnly: role === 'chat',
            savePendingWork: (id, state) => {
                const current = this.state.sessions[role];
                if (current?.id !== id) return;
                current.pendingWorkState = state;
                if (current.tempId) {
                    const owner = this.state.taskTemps?.[current.tempId]?.owners.find(o => o.id === id);
                    if (owner) owner.pendingWorkState = state;
                }
                this.store.save();
            },
        });
        if (this.state.abort) {
            await s.interrupt();
            await s.discard?.();
            throw new Error('session startup cancelled by /abort');
        }
        const startSha = await repo.head(this.project.root);
        prepare?.();
        this.live.set(role, s);
        this.state.sessions[role] = {
            agent: agentName,
            id: s.id,
            title,
            startSha,
        };
        this.prepareTaskTemp(role);
        this.store.save();
    }

    private prepareTaskTemp(role: SessionRole): string | undefined {
        const ref = this.state.sessions[role];
        if (role === 'chat' || role === 'plan' || !this.state.task || !ref) return;
        ref.tempId ??= Object.entries(this.state.taskTemps ?? {}).find(([, r]) =>
            r.task === this.state.task!.id && !r.finished)?.[0] ?? this.temps.allocate(this.state.task.id);
        const directory = this.temps.activate(ref.tempId);
        this.temps.attach(ref.tempId, { id: ref.id, agent: this.agent(ref.agent), title: ref.title,
            cwd: this.project.root, pendingWorkState: ref.pendingWorkState });
        this.session(role).setTempDirectory?.(directory);
        return directory;
    }

    private async cleanupTaskTemps() {
        if (this.cleaningTemps || this.shuttingDown || !this.temps.pending) return;
        this.cleaningTemps = true;
        try {
            const notices = await this.temps.clean(async (record, directory) => {
                if (this.jobs.get('_gate')) return 'verification gate still owns work';
                const worktrees = await git(this.project.root, 'worktree', 'list', '--porcelain');
                if (worktrees.split('\n').some(line => line.startsWith('worktree ') &&
                    (line.slice(9) === directory || line.slice(9).startsWith(directory + sep)))) return 'registered Git worktree needs removal first';
                for (const owner of record.owners) {
                    const current = Object.entries(this.state.sessions).find(([, r]) => r?.id === owner.id);
                    if (current?.[1]?.turn || current?.[1]?.workWait) return `${owner.title} still owns work`;
                    const session = current ? this.session(current[0] as SessionRole) :
                        this.adapters[owner.agent.harness].resume(owner.agent, owner.id, { title: owner.title, cwd: owner.cwd,
                            readOnly: true, asker: { permission: async () => 'reject', question: async () => '' }, pendingWorkState: owner.pendingWorkState });
                    if ((await session.turnState(0)).running ||
                        (await session.pendingWork()).some(w => w.kind !== 'subagent' || !w.terminal)) return `${owner.title} still owns work`;
                }
            });
            for (const notice of notices) {
                if (this.shuttingDown) break;
                await this.notifications.sendMarkdown('[cleanup]', notice.blocker
                    ? `Temporary cleanup deferred for ${notice.task}: ${notice.blocker}. Retained: \`${notice.directory}\``
                    : `Temporary files cleared for ${notice.task}`);
            }
        } finally {
            this.cleaningTemps = false;
            if (this.temps.pending && !this.shuttingDown) this.watchWork();
        }
    }

    private waitingRole(): Role | undefined {
        const order: Role[] = ['implement', 'feedback', 'review', 'plan'];
        return order.find((role) => this.state.sessions[role]?.workWait);
    }

    private requireSettledWork() {
        if (this.maintenance.pending) throw new Error('maintenance still has pending work; /status, /stop maintenance or /continue maintenance');
        if (this.state.workConflict) throw new Error(`${this.state.workConflict}; /gate to verify the current tree first`);
        const waiting = this.waitingRole();
        if (waiting) throw new Error(`${waiting} still has pending work; /status or /continue ${waiting}`);
    }

    private claim(what: Busy) {
        if (this.state.abort && what !== '/abort') throw new Error('abort is pending; /status or /abort to finish it');
        if (this.shuttingDown) throw new Error('Telebaton is shutting down');
        if (this.recoveringWork) throw new Error('recovering session work; try again after /status');
        const waiting = this.waitingRole();
        if (waiting && waiting !== what) throw new Error(`${waiting} still has pending work; /status or /continue ${waiting}`);
        if (this.busy) {
            throw new Error(`busy: ${this.busy} is running (/status, /stop)`);
        }
        if (what !== '/maintenance' && this.maintenance.pending) throw new Error('maintenance still has pending work; /status or /stop maintenance');
        this.busy = what;
    }

    private async runMaintenance(work: () => Promise<void>) {
        this.requireIdleFlow();
        if (this.planBusy || this.state.sessions.plan?.workWait) throw new Error('planning is still in progress; wait or /stop plan');
        if (this.waitingRole() || this.state.workConflict) this.requireSettledWork();
        this.claim('/maintenance');
        this.flowing++;
        try { await work(); }
        finally {
            this.flowing--;
            this.busy = null;
            if (this.maintenance.pending) this.watchWork();
        }
    }

    private async maintenanceCommand(args: string) {
        this.reload();
        if (args.trim() === 'status') { await this.notifications.send(this.maintenance.status()); return; }
        if (args.trim() === 'cancel') { await this.maintenance.cancel(); return; }
        if (/^stop(?:\s|$)/.test(args.trim())) {
            const targets = args.trim().split(/\s+/).slice(1);
            if (targets.length > 2) throw new Error('usage: /maintenance stop [chunk] [agent]');
            await this.maintenance.stop(targets[0], targets[1]);
            return;
        }
        await this.runMaintenance(() => this.maintenance.command(args));
    }

    private requireIdleFlow(allowCheckpoint = false) {
        if (this.state.abort) throw new Error('abort is pending; /status or /abort to finish it');
        if (this.flowing) throw new Error('task flow is still running; wait for it to settle');
        if (!allowCheckpoint && this.state.gateContinuation) {
            throw new Error('a successful gate has pending workflow steps; /recover to resume or /gate to verify again');
        }
    }

    private parseArgs(args: string): { agent?: string; id?: string; rest: string } {
        const words = args.split(/\s+/).filter(Boolean);
        let agent: string | undefined;
        let id: string | undefined;
        while (words.length) {
            if (!id && /^(?:\d{4}|\d{1,4}(?:\.{2,3}|-)\d|\.{2,}|-)/.test(words[0])) {
                id = words.shift();
            } else if (!agent && this.project.agents.has(words[0])) {
                agent = words.shift();
            } else {
                break;
            }
        }
        return { agent, id, rest: words.join(' ') };
    }

    private async nextTask(args: string) {
        if (args.trim() === 'cancel') {
            this.state.taskQueue = undefined;
            this.store.save();
            await this.notifications.send('task queue cleared; the current task is unchanged');
            return;
        }
        this.requireIdleFlow();
        this.requireSettledWork();
        this.reload();
        const { agent: agentArg, id } = this.parseArgs(args);
        if (!args.trim() && this.state.taskQueue) {
            if (this.taskInProgress()) throw new Error('finish the current task with /continue or /fix before resuming the queue');
            this.state.taskQueue.paused = false;
            this.store.save();
            await this.advanceQueue();
            return;
        }
        const agentName = agentArg ?? this.project.roles.implement;
        const agent = this.agent(agentName);
        const plan = readFileSync(join(this.project.root, 'PLAN.md'), 'utf8');
        const items = parseNext(plan);
        if (id && (id.includes('..') || id.startsWith('-') || /^\d{1,4}-\d+$/.test(id))) {
            if (this.taskInProgress()) throw new Error('finish the current task before starting a task range');
            const selected = taskRange(items, id);
            this.claim('implement');
            try {
                const go = await this.chat.ask(`Run ${selected.length} tasks (${id}) with ${agent.tag}?\n\n` +
                    selected.map(summary).join('\n') + '\n\nEach task completes its gate and configured checks before the next starts. ' +
                    '/stop pauses the queue; /next cancel clears it.', ['start', 'cancel'], false);
                if (go !== 'start') return;
                this.state.taskQueue = { ids: selected.map((item) => item.id), agent: agentArg };
                this.store.save();
            } finally { this.busy = null; }
            await this.advanceQueue();
            return;
        }
        let item: PlanItem | undefined;
        if (id) {
            item = items.find((i) => i.id === id || i.number === idNumber(id));
            if (!item && /^\d{4}-[a-z0-9-]+$/.test(id)) {
                item = { id, number: idNumber(id), text: `(not in PLAN.md "Next")` };
            }
        } else {
            item = items[0];
        }
        if (!item) {
            await this.notifications.send(id ? `no PLAN item ${id}` : emptyNextMessage(plan));
            return;
        }
        this.claim('implement');
        try {
            const go = await this.chat.ask(
                `Start ${item.id} with ${agent.tag} (${agent.model}${agent.variant ? `, variant ${agent.variant}` : ''})?\n\n${item.text}`,
                ['start', 'cancel'],
                false,
            );
            if (go !== 'start') {
                return;
            }
            if (this.state.abort) throw new Error('task startup cancelled by /abort');
            this.state.taskQueue = undefined;
            await this.prepareTask(item, agentName);
        } finally {
            this.busy = null;
        }
        await this.turn('implement', fill(this.project.prompts.implement, this.vars()), `implementing ${item.id}`);
    }

    private async prepareTask(item: PlanItem, agentName: string) {
        const checkpoint = await captureTaskCheckpoint(this.project.root, item.id, join(dirname(this.local.stateFile), 'aborts'),
            [this.project.logDir, dirname(this.local.stateFile)]);
        await this.createSession('implement', agentName, item.id, () => {
            this.dropTaskSessions();
            this.state.task = item;
            this.state.taskComplete = false;
            this.state.taskCheckpoint = checkpoint;
            this.state.sessions = this.keepSideSessions();
            this.state.focus = 'implement';
            this.state.lastGate = undefined;
            this.state.feedbackRound = undefined;
            this.state.feedbackFixing = undefined;
            this.state.feedbackFindingIds = undefined;
            this.state.feedbackFixBase = undefined;
            this.state.feedbackDispositionPending = undefined;
            this.state.workConflict = undefined;
        });
    }

    private async advanceQueue() {
        if (this.state.taskComplete && this.state.task) this.temps.finish(this.state.task.id);
        await this.cleanupTaskTemps();
        if (this.advancingQueue || this.shuttingDown || this.recoveringWork || this.state.abort) return;
        this.advancingQueue = true;
        try {
            while (this.state.taskQueue && !this.state.taskQueue.paused && !this.taskInProgress()) {
                const queue = this.state.taskQueue;
                this.requireSettledWork();
                this.reload();
                // The queue head is prepared only after the previous task's gate has authorized advancement.
                if (queue.current && !this.queuedTaskAwaitingSession() && (!this.state.lastGate?.ok || this.state.lastGate.sha !== await repo.head(this.project.root) ||
                    JSON.stringify(this.state.lastGate.commands) !== JSON.stringify(this.project.gate.map((step) => step.cmd)))) {
                    throw new Error(`task queue paused: ${queue.current} needs a successful gate at the current commit and configuration`);
                }
                if (!queue.ids.length) {
                    this.state.taskQueue = undefined;
                    this.store.save();
                    await this.notifications.send('task range complete');
                    return;
                }
                const items = parseNext(readFileSync(join(this.project.root, 'PLAN.md'), 'utf8'));
                const item = queuedTask(items, queue.ids[0]);
                const agent = queue.agent ?? this.project.roles.implement;
                this.agent(agent);
                this.claim('implement');
                try {
                    await this.prepareTask(item, agent);
                    queue.ids.shift();
                    queue.current = item.id;
                    this.store.save();
                } finally { this.busy = null; }
                await this.turn('implement', fill(this.project.prompts.implement, this.vars()), `implementing ${item.id} (queued)`);
            }
        } catch (e) {
            if (this.state.taskQueue) { this.state.taskQueue.paused = true; this.store.save(); }
            throw e;
        } finally { this.advancingQueue = false; }
    }

    private async todo(args: string) {
        const plan = readFileSync(join(this.project.root, 'PLAN.md'), 'utf8');
        const items = parseNext(plan);
        const id = args.trim();
        if (id) {
            const item = items.find((i) => i.id === id || i.number === idNumber(id));
            await this.chat.send(item ? item.text : `no PLAN item ${id}`);
            return;
        }
        await this.chat.send(items.length ? items.map(summary).join('\n\n') : emptyNextMessage(plan));
    }

    private async queue() {
        const ids = this.state.taskQueue?.ids ?? [];
        if (!ids.length) {
            await this.chat.send('task queue is empty');
            return;
        }
        const items = parseNext(readFileSync(join(this.project.root, 'PLAN.md'), 'utf8'));
        await this.chat.send(ids.map((id) => {
            const item = items.find((item) => item.id === id);
            return item ? summary(item) : `${id}: no longer in PLAN.md "Next"`;
        }).join('\n\n'));
    }

    private vars(extra: Record<string, string> = {}): Record<string, string> {
        const base = (this.state.sessions.implement?.startSha ?? '').slice(0, 7);
        return { id: this.state.task?.id ?? '', num: this.state.task?.number ?? '', base, ...extra };
    }

    private async review(args: string) {
        this.requireIdleFlow();
        this.reload();
        const { agent, id } = this.parseArgs(args);
        const reviewer = agent ?? this.project.roles.review;
        if (!reviewer) {
            await this.notifications.send('automatic review is disabled; use /review <agent> for a manual review');
            return;
        }
        if (id && id !== this.state.task?.id && idNumber(id) !== this.state.task?.number) {
            if (this.busy) {
                throw new Error(`busy: ${this.busy} is running (/status, /stop)`);
            }
            this.adoptTask(id);
        }
        if (!this.state.task) {
            await this.notifications.send('no current task; /next, or /review <id> for work done outside');
            return;
        }
        await this.startReview(reviewer);
    }

    private adoptTask(id: string) {
        this.requireSettledWork();
        const items = parseNext(readFileSync(join(this.project.root, 'PLAN.md'), 'utf8'));
        const found = items.find((i) => i.id === id || i.number === idNumber(id));
        const fullId = found?.id ?? (id.includes('-') ? id : this.findLoggedId(idNumber(id))) ?? id;
        this.dropTaskSessions();
        this.state.task = found ?? { id: fullId, number: idNumber(id), text: '(done outside Telebaton)' };
        this.state.taskComplete = false;
        this.state.taskCheckpoint = undefined;
        this.state.sessions = this.keepSideSessions();
        this.state.lastGate = undefined;
        this.state.feedbackRound = undefined;
        this.state.feedbackFixing = undefined;
        this.state.feedbackFindingIds = undefined;
        this.state.feedbackFixBase = undefined;
        this.state.feedbackDispositionPending = undefined;
        this.state.workConflict = undefined;
        this.store.save();
    }

    private findLoggedId(num: string): string | undefined {
        const dir = this.project.logDir;
        if (!existsSync(dir)) {
            return undefined;
        }
        for (const name of readdirSync(dir)) {
            const m = /^(\d{4}-[a-z0-9-]+?)-(?:review-(?:plan-)?)?[a-z0-9.]+\.md$/.exec(name);
            if (m && name.startsWith(`${num}-`)) {
                return m[1];
            }
        }
        return undefined;
    }

    // the agent of round done + 1 in roles.feedback, the last one repeating
    private feedbackAgentAt(done: number): string | undefined {
        const list = this.project.roles.feedback;
        return done < this.project.feedbackRounds ? list[Math.min(done, list.length - 1)] : undefined;
    }

    private nextFeedbackAgent(): string | undefined {
        return this.feedbackAgentAt(this.state.feedbackRound ?? 0);
    }

    private async afterImplementGate(freshPrompt = false) {
        const checker = this.state.sessions.feedback;
        if (checker?.verificationPending) {
            await this.runFeedback(checker.agent);
            return;
        }
        const next = this.nextFeedbackAgent();
        if (next) {
            await this.runFeedback(next, freshPrompt);
        } else {
            await this.finishFeedback();
        }
    }

    private async finishFeedback(why?: string) {
        this.requireSettledWork();
        if (this.project.roles.review) {
            if (why) await this.notifications.send(`${why}; on to the review`);
            await this.startReview(this.project.roles.review);
            return;
        }
        this.state.taskComplete = true;
        this.state.gateContinuation = undefined;
        this.store.save();
        await this.notifications.send(`${why ? `${why}; ` : ''}${this.state.task!.id} done; /next when ready`);
        await this.advanceQueue();
    }

    // Nothing to recheck: the current agent's remaining rounds are skipped and the next listed agent checks afresh.
    private async afterSettledCheck(why: string) {
        const ref = this.state.sessions.feedback;
        if (ref) {
            ref.verificationPending = undefined;
            ref.findingIds = undefined;
            this.store.save();
        }
        const current = ref?.agent;
        const overridden = ref?.overrideRound !== undefined && ref.overrideRound === this.state.feedbackRound;
        let done = this.state.feedbackRound ?? 0;
        while (!overridden && done < this.project.feedbackRounds && this.feedbackAgentAt(done) === current) {
            done++;
        }
        const next = this.feedbackAgentAt(done);
        if (next) {
            this.state.feedbackRound = done;
            this.store.save();
            await this.notifications.send(`${why}; next check by ${this.agent(next).tag}`);
            await this.runFeedback(next, overridden);
            return;
        }
        await this.finishFeedback(why);
    }

    private async feedbackCommand(args: string) {
        this.requireIdleFlow();
        this.reload();
        const { agent } = this.parseArgs(args);
        const pending = this.state.sessions.feedback;
        const name = agent ?? (pending?.verificationPending ? pending.agent : this.nextFeedbackAgent()) ?? this.project.roles.feedback.at(-1);
        if (!name) {
            await this.notifications.send('no feedback agent: set roles.feedback in the project configuration, or /feedback <agent>');
            return;
        }
        if (!this.state.task || !this.state.sessions.implement) {
            await this.notifications.send('no implementation to check; /next first');
            return;
        }
        await this.runFeedback(name);
    }

    private async skipFeedback() {
        if (this.flowing && !this.busy && !this.state.sessions.feedback?.workWait) this.requireIdleFlow();
        this.reload();
        const ref = this.state.sessions.feedback;
        if (!ref || this.state.focus !== 'feedback' || this.state.feedbackDispositionPending) {
            await this.notifications.send('no current feedback step to skip; implementation, repairs and final review cannot be skipped');
            return;
        }
        if (this.state.workConflict || (this.busy && this.busy !== 'feedback') ||
            (this.waitingRole() && this.waitingRole() !== 'feedback')) {
            throw new Error('other work is running or unresolved; wait before skipping feedback');
        }
        if (ref.skipRequested) {
            await this.notifications.send('feedback skip already requested; waiting for its work to stop');
            return;
        }
        if (ref.swapRequested) throw new Error('an agent handoff is pending; wait before skipping feedback');
        ref.skipRequested = true;
        this.store.save();
        this.stoppingWork++;
        try {
            await this.notifications.send(`skipping feedback by ${this.agent(ref.agent).tag}; stopping its work first`);
            await this.interruptSession('feedback');
        } finally {
            this.stoppingWork--;
        }
        if (this.state.sessions.feedback !== ref || this.busy === 'feedback') return;
        const result: TurnResult = { outcome: 'interrupted', text: await this.session('feedback').lastReply() };
        const settled = await this.settle('feedback', result, false, false);
        if (!settled.waiting) await this.afterTurn('feedback', result, undefined, 0);
    }

    private async finishFeedbackSkip() {
        const ref = this.state.sessions.feedback!;
        if (!ref.skipRequested) return;
        const round = this.state.feedbackRound ?? 0;
        this.state.feedbackSkips ??= [];
        this.state.feedbackSkips.push({ task: this.state.task!.id, agent: ref.agent, round,
            at: new Date().toISOString(), logFile: ref.logFile });
        ref.skipRequested = undefined;
        ref.verificationPending = undefined;
        ref.findingIds = undefined;
        this.state.feedbackReportRetried = undefined;
        this.store.save();
        const next = this.nextFeedbackAgent();
        const why = `feedback step ${round} skipped by request`;
        if (next) {
            await this.notifications.send(`${why}; next check by ${this.agent(next).tag}`);
            await this.runFeedback(next, true);
        } else await this.finishFeedback(why);
    }

    private async runFeedback(agentName: string, freshPrompt = false) {
        this.requireSettledWork();
        const task = this.state.task!;
        const verifying = !freshPrompt && this.state.sessions.feedback?.agent === agentName &&
            this.state.sessions.feedback.verificationPending;
        const round = verifying ? (this.state.feedbackRound ?? 1) : (this.state.feedbackRound ?? 0) + 1;
        const first = !this.state.sessions.feedback || this.state.sessions.feedback.agent !== agentName;
        this.claim('feedback');
        let text: string;
        try {
            if (first) {
                this.live.delete('feedback');
                await this.createSession('feedback', agentName, `${task.id} feedback`);
                text = fill(this.project.prompts.feedback, this.vars());
            } else if (freshPrompt) {
                text = fill(this.project.prompts.feedback, this.vars());
            } else {
                const reply = await this.session('implement').lastReply();
                text = fill(this.project.prompts.feedbackAgain, this.vars({ reply }));
            }
            this.state.sessions.feedback!.checkedSha = await repo.head(this.project.root);
            if (verifying) {
                const ids = this.state.sessions.feedback!.findingIds;
                if (ids?.length) text += `\n\nRequested verification IDs: ${ids.join(', ')}`;
                text += '\n\nVerify your requested repairs and their relevant regressions in this same feedback step. ' +
                    'Assess every pending finding ID, including rejected or deferred findings. ' +
                    'Accept a justified platform deferral explicitly; previously accepted deferrals remain resolved. ' +
                    'Use focused inspection or checks and the recorded gate evidence.';
            } else {
                this.state.sessions.feedback!.originalAgent = undefined;
                this.state.sessions.feedback!.overrideRound = undefined;
            }
            this.state.feedbackRound = round;
            this.state.feedbackReportRetried = undefined;
            this.state.sessions.feedback!.trackedFindings = true;
            this.state.focus = 'feedback';
            this.store.save();
        } finally {
            this.busy = null;
        }
        const of = Math.max(this.project.feedbackRounds, round);
        await this.turn('feedback', text, `${verifying ? 'verifying repairs for' : 'checking'} ${task.id} (feedback ${round}/${of})`);
    }

    private async afterFeedback(report: string) {
        const task = this.state.task!;
        let verdict = [...report.matchAll(/^\W*VERDICT:\W*(clean|findings)\b/gim)].pop()?.[1].toLowerCase();
        let invalid: string | undefined;
        let findingIds: string[] | undefined;
        if (this.state.sessions.feedback?.trackedFindings) {
            const receipt = await this.feedbackTracker.report(report);
            invalid = receipt.error;
            findingIds = receipt.findingIds;
            if (invalid) verdict = undefined;
            else verdict = findingIds.length ? 'findings' : 'clean';
        }
        if (verdict === 'clean') {
            await this.afterSettledCheck(`feedback: ${task.id} is clean`);
            return;
        }
        if (!verdict) {
            this.state.focus = 'feedback';
            if (this.state.feedbackReportRetried) {
                this.store.save();
                await this.notifications.send(
                    `feedback: incomplete report after one retry${invalid ? ` (${invalid})` : ': no VERDICT'}; task flow paused. ` +
                    'Use /continue feedback to finish the report, /skip to skip this feedback step, /feedback <agent> for another check, ' +
                    'or /review to proceed to review.',
                );
                return;
            }
            this.state.feedbackReportRetried = true;
            this.store.save();
            await this.notifications.send('feedback: incomplete report; asking the checker to finish it once');
            await this.turn(
                'feedback',
                `Finish the complete feedback report now. ${invalid ?? 'Your previous reply had no VERDICT line.'} ` +
                'Report only: do not edit files or commit. If blocked, explain why; do not claim a clean review.\n\n' +
                (this.state.sessions.feedback?.trackedFindings ? feedbackContract :
                    'Include actionable findings with file:line and evidence, or state none. End with VERDICT: clean or VERDICT: findings.'),
                `completing feedback ${this.state.feedbackRound ?? 1} on ${task.id}`,
            );
            return;
        }
        if (findingIds) await this.feedbackTracker.begin(findingIds);
        else {
            this.state.feedbackFixing = true;
            if (this.state.sessions.feedback) this.state.sessions.feedback.verificationPending = true;
            this.state.focus = 'implement';
            this.store.save();
        }
        await this.turn(
            'implement',
            fill(this.project.prompts.feedbackFix, this.vars({ findings: report })),
            `answering feedback ${this.state.feedbackRound ?? 1} on ${task.id}`,
        );
    }

    private async recordFeedbackAnswer(text: string, role: 'implement' | 'review' = 'implement'): Promise<boolean> {
        const receipt = await this.feedbackTracker.answer(text, role);
        const retried = role === 'implement' ? this.state.feedbackDispositionRetried : this.state.sessions.review!.dispositionRetried;
        if (role === 'implement') this.state.feedbackDispositionPending = !!receipt.error;
        else this.state.sessions.review!.dispositionPending = !!receipt.error;
        this.store.save();
        if (!receipt.error) return true;
        if (retried) {
            await this.notifications.send(`finding answer pending: ${receipt.error}; task flow paused. Use /continue ${role} to complete dispositions.`);
            return false;
        }
        if (role === 'implement') this.state.feedbackDispositionRetried = true;
        else this.state.sessions.review!.dispositionRetried = true;
        this.store.save();
        await this.turn(role,
            `Your disposition report is incomplete: ${receipt.error}. Return the complete dispositions for the requested IDs. ` +
            'Do not edit files or commit during this correction.',
            'completing feedback dispositions');
        return false;
    }

    private async recordReviewReport(report: string) {
        const ref = this.state.sessions.review!;
        const receipt = await this.feedbackTracker.report(report, 'review');
        if (!receipt.error) {
            ref.findingIds = receipt.findingIds;
            ref.expectReport = undefined;
            ref.reportRetried = undefined;
            this.state.taskComplete = receipt.findingIds.length === 0;
            this.store.save();
            if (this.state.taskComplete) await this.advanceQueue();
            return;
        }
        if (ref.reportRetried) {
            await this.notifications.send(`review report pending: ${receipt.error}; use /continue review to finish the report.`);
            return;
        }
        ref.reportRetried = true;
        this.store.save();
        await this.turn('review', `Complete your review report: ${receipt.error}. Do not edit or commit.\n\n${feedbackContract}`,
            'completing review report');
    }

    private async startReview(agentName: string) {
        this.requireSettledWork();
        const task = this.state.task!;
        this.claim('review');
        try {
            this.live.delete('review');
            await this.createSession('review', agentName, `${task.id} review`);
            this.state.sessions.review!.trackedFindings = true;
            this.state.sessions.review!.expectReport = true;
            this.state.taskComplete = false;
            this.state.focus = 'review';
            this.store.save();
        } finally {
            this.busy = null;
        }
        await this.turn('review', fill(this.project.prompts.review, this.vars()), `reviewing ${task.id}`);
    }

    private continuationTarget(): State['continueTarget'] {
        const target = this.state.continueTarget;
        const maintenance = this.state.maintenance;
        if (target === 'maintenance' && (maintenance?.active || maintenance?.queue)) return target;
        if (target && target !== 'maintenance' && this.state.sessions[target]) return target;
        // Older state has no recorded target. Prefer unfinished maintenance over stale task focus.
        if (!target && (maintenance?.queue || (maintenance?.active && maintenance.active.status !== 'completed'))) return 'maintenance';
        return this.state.focus;
    }

    private async continueTurn(args: string) {
        const words = args.trim().split(/\s+/).filter(Boolean);
        const target = words[0] && [...roles, 'maintenance', 'chat'].includes(words[0])
            ? words.shift() as NonNullable<State['continueTarget']> : this.continuationTarget();
        const notes = words.join(' ');
        if (target === 'maintenance') {
            this.reload();
            await this.runMaintenance(() => this.maintenance.resume(notes));
            return;
        }
        if (target === 'chat') {
            if (!this.state.sessions.chat) { await this.notifications.send('no chat session'); return; }
            if (this.chatBusy) throw new Error('the chat is answering; wait for it or /stop chat');
            await this.releasePausedSession('chat');
            await this.chatTurn(this.project.prompts.continue + (notes ? `\n\n${notes}` : ''));
            return;
        }
        const role = target;
        if (role !== 'plan') this.requireIdleFlow();
        if (!role || !this.state.sessions[role]) {
            await this.notifications.send(role ? `no ${role} session` : 'no session to continue');
            return;
        }
        const text = this.project.prompts.continue + (notes ? `\n\n${notes}` : '');
        this.state.focus = role;
        await this.turn(role, text, 'continuing', { resumeQueue: true });
    }

    private async fix(notes: string) {
        this.requireIdleFlow();
        if (!this.state.sessions.review) {
            await this.notifications.send('no review session; /review first');
            return;
        }
        if (this.busy) throw new Error(`busy: ${this.busy} is running (/status, /stop)`);
        this.flowing++;
        try {
            this.state.taskComplete = false;
            const ref = this.state.sessions.review;
            if (ref.findingIds?.length) {
                ref.fixBase = await repo.head(this.project.root);
                ref.fixingFindings = true;
                ref.dispositionPending = true;
                ref.dispositionRetried = undefined;
                this.store.save();
            }
            const p = this.project.prompts;
            const text = notes ? fill(p.fixNotes, this.vars({ notes })) : fill(p.fix, this.vars());
            this.state.focus = 'review';
            await this.turn('review', text, `fixing ${this.state.task?.id ?? 'review findings'}`);
        } finally {
            this.flowing--;
        }
    }

    private async plan(args: string) {
        this.reload();
        if (['done', 'stop'].includes(args.trim())) {
            await this.planDone();
            return;
        }
        const { agent, rest } = this.parseArgs(args);
        const topic = rest || 'next';
        if (this.planBusy || this.busy === 'plan') {
            throw new Error('the planning session is answering; wait for it or /stop plan');
        }
        this.live.delete('plan');
        const date = new Date().toISOString().slice(0, 10);
        const name = agent ?? this.project.roles.plan;
        const base = this.state.task ? `${this.state.task.id}-plan` : `plan-${date}-${slug(topic)}`;
        await this.createSession('plan', name, this.freshTitle(base, name));
        this.state.planTopic = topic;
        // replies reach it through their routes; plain text keeps going to the running task
        if (!this.taskRunning()) {
            this.state.focus = 'plan';
        }
        this.store.save();
        const t = rest ? `: ${rest}` : '';
        await this.turn('plan', fill(this.project.prompts.plan, this.vars({ topic: t })), `planning ${topic}`);
    }

    private async planDone() {
        if (!this.state.sessions.plan) {
            await this.notifications.send('no planning session; /plan first');
            return;
        }
        const running = this.runningTask();
        if (running) {
            await this.notifications.send(`${running} is running; /plan done writes PLAN.md once the task is idle`);
            return;
        }
        const root = this.project.root;
        const before = await repo.head(root);
        await this.turn('plan', this.project.prompts.planDone, 'writing and committing PLAN.md');
        if ((await repo.commitsSince(root, before)).length > 0) {
            return;
        }
        if ((await repo.fileDiff(root, 'PLAN.md')).trim()) {
            await this.notifications.send('PLAN.md changed but nothing was committed');
            return;
        }
        const kept = this.state.sessions.plan?.planCommits ?? [];
        const earlier = kept.length ? (await git(root, 'log', '--no-walk=unsorted', '--format=%h %s', ...kept)).trim() : '';
        if (!earlier) {
            await this.notifications.send('no commit; PLAN.md is unchanged');
            return;
        }
        await this.notifications.send(
            [
                'nothing new to commit; this planning session already committed PLAN.md in:',
                earlier,
                '',
                nextReport(readFileSync(join(root, 'PLAN.md'), 'utf8')),
                this.nextHint(),
            ]
                .join('\n')
                .trimEnd(),
        );
    }

    private nextHint(): string {
        const first = parseNext(readFileSync(join(this.project.root, 'PLAN.md'), 'utf8'))[0];
        return first ? `/next to start ${first.id}` : '';
    }

    private async planCommitted(before: string) {
        const root = this.project.root;
        const files = (await git(root, 'diff', '--name-only', before, 'HEAD')).split('\n').filter(Boolean);
        const others = files.filter((f) => f !== 'PLAN.md');
        await this.notifications.send(
            [
                await repo.commitMessages(root, before),
                ...(others.length ? ['', `warning: the commit also touches ${others.join(', ')}`] : []),
                '',
                nextReport(readFileSync(join(root, 'PLAN.md'), 'utf8')),
            ].join('\n'),
        );
        await this.notifications.send('Use /diff <hash> to request a planning commit patch.');
        const commits = await repo.commitsSince(root, before);
        if ((await this.chat.ask('Keep the planning commit?', ['keep', 'undo commit'], false)) !== 'undo commit') {
            const kept = this.state.sessions.plan;
            if (kept) {
                kept.planCommits = [...(kept.planCommits ?? []), ...[...commits].reverse()];
                this.store.save();
            }
            const hint = this.nextHint();
            if (hint) {
                await this.notifications.send(hint);
            }
            return;
        }
        if ((await repo.head(root)) !== commits[0]) {
            await this.notifications.send('HEAD moved since the planning commit; undo it by hand');
            return;
        }
        // --keep refuses instead of overwriting uncommitted changes to the same files
        await git(root, 'reset', '--keep', before);
        const ref = this.state.sessions.plan;
        if (ref) {
            ref.checkedSha = before;
            this.store.save();
        }
        await this.notifications.send(`planning commit undone; HEAD is back at ${before.slice(0, 7)}`);
    }

    // the chat and the planning session run beside the tasks and outlive them
    private keepSideSessions(): State['sessions'] {
        const { chat, plan } = this.state.sessions;
        return { ...(chat ? { chat } : {}), ...(plan ? { plan } : {}) };
    }

    private freshTitle(base: string, agentName: string): string {
        const tag = this.agent(agentName).tag;
        let title = base;
        for (let n = 2; existsSync(join(this.project.logDir, `${title}-${tag}.md`)); n++) {
            title = `${base}-${n}`;
        }
        return title;
    }

    private dropTaskSessions() {
        for (const role of [...this.live.keys()]) {
            if (role !== 'chat' && role !== 'plan') {
                this.live.delete(role);
            }
        }
    }

    private async chatCommand(args: string) {
        this.reload();
        let rest = args.trim();
        if (rest === 'stop') {
            await this.closeChat();
            return;
        }
        const fresh = /^new\b/.test(rest);
        if (fresh) {
            rest = rest.replace(/^new\s*/, '');
        }
        const first = rest.split(/\s+/)[0];
        let agentName: string | undefined;
        if (first && this.project.agents.has(first)) {
            agentName = first;
            rest = rest.slice(first.length).trim();
        }
        let ref = this.state.sessions.chat;
        const wanted = agentName ?? (ref && !fresh ? ref.agent : this.project.roles.chat);
        if (!ref || fresh || wanted !== ref.agent) {
            if (this.chatBusy) {
                throw new Error('the chat is answering; wait for it or /stop');
            }
            const date = new Date().toISOString().slice(0, 10);
            const base = this.state.task ? `${this.state.task.id}-chat` : `chat-${date}`;
            this.live.delete('chat');
            await this.createSession('chat', wanted, this.freshTitle(base, wanted));
            ref = this.state.sessions.chat!;
            if (!rest) {
                await this.notifications.send(`${this.prefix('chat')} new read-only chat; /chat <message> or reply to its messages`);
                return;
            }
            rest = fill(this.project.prompts.chat, { message: rest });
        } else if (!rest) {
            await this.notifications.send(`${this.prefix('chat')} chat session ${ref.id}; /chat <message> or reply to its messages`);
            return;
        }
        await this.chatTurn(rest);
    }

    private async summary(args: string) {
        this.reload();
        let target: SessionRole | undefined;
        let agentName = this.project.roles.summary;
        for (const word of args.trim().split(/\s+/).filter(Boolean)) {
            if ([...roles, 'chat'].includes(word)) {
                target = word as SessionRole;
            } else if (this.project.agents.has(word)) {
                agentName = word;
            } else {
                throw new Error(`/summary [implement|feedback|review|plan|chat] [agent]: unknown "${word}"`);
            }
        }
        target ??= this.busy && roles.includes(this.busy) ? (this.busy as Role) : this.state.focus;
        const ref = target ? this.state.sessions[target] : undefined;
        if (!target || !ref) {
            await this.notifications.send(target ? `no ${target} session` : 'no session to summarize');
            return;
        }
        if (this.summaryBusy) {
            throw new Error('a summary is already being written');
        }
        this.summaryBusy = true;
        try {
            await this.exportLog(target);
            const log = this.state.sessions[target]?.logFile;
            if (!log) {
                await this.notifications.send(`${this.prefix(target)} has no transcript yet`);
                return;
            }
            const agent = this.agent(agentName);
            const p = `[${agent.tag} summary]`;
            await this.notifications.send(`${p} reading the ${target} session (${ref.title})…`);
            const s = await this.adapters[agent.harness].create(agent, {
                title: `${ref.title} summary`,
                cwd: this.project.root,
                asker: this.asker(target),
                readOnly: true,
            });
            const task = this.state.task?.id ?? ref.title;
            const running = this.busy === target || (target === 'chat' && this.chatBusy) || (target === 'plan' && this.planBusy);
            const state = running ? 'still running' : 'idle (its last turn has ended)';
            const r = await s.send(fill(this.project.prompts.summary, { log, role: target, task, state }));
            if (r.text) {
                await this.notifications.sendMarkdown(p, r.text);
            }
            if (r.outcome !== 'succeeded') {
                await this.notifications.send(`${p} turn ${r.outcome}${r.error ? `: ${r.error}` : ''}`);
            }
        } finally {
            this.summaryBusy = false;
        }
    }

    private async closeChat() {
        const ref = this.state.sessions.chat;
        if (!ref) {
            await this.notifications.send('no chat session');
            return;
        }
        const p = this.prefix('chat');
        if (this.chatBusy) {
            await this.session('chat').interrupt();
            for (let i = 0; i < 100 && this.chatBusy; i++) {
                await new Promise((r) => setTimeout(r, 100));
            }
        }
        await this.exportLog('chat').catch((e: Error) => this.notifications.send(`log export failed: ${e.message}`));
        const log = this.state.sessions.chat?.logFile;
        delete this.state.sessions.chat;
        this.live.delete('chat');
        this.store.save();
        await this.notifications.sendHtml(`${escapeHtml(p)} chat closed${log ? `; log: ${code(log)}` : ''}`);
    }

    private async chatTurn(text: string) {
        this.requireResumedSession('chat');
        if (this.chatBusy) {
            throw new Error('the chat is answering; wait for it or /stop');
        }
        this.chatBusy = true;
        try {
            const p = this.prefix('chat');
            await this.notifications.send(`${p} thinking…`, 'chat');
            this.state.continueTarget = 'chat';
            this.store.save();
            const r = await this.session('chat').send(text);
            await this.exportLog('chat').catch((e: Error) => this.notifications.send(`log export failed: ${e.message}`));
            if (r.text) {
                await this.notifications.sendMarkdown(p, r.text, 'chat');
            }
            if (r.outcome !== 'succeeded') {
                await this.notifications.send(`${p} turn ${r.outcome}${r.error ? `: ${r.error}` : ''}`, 'chat');
            }
        } finally {
            this.chatBusy = false;
        }
    }

    private async text(text: string, route: SessionRole | undefined) {
        if (route === 'chat') {
            await this.chatTurn(text);
            return;
        }
        const role = route ?? this.state.focus;
        if (role !== 'plan') this.requireIdleFlow();
        if (!role || !this.state.sessions[role]) {
            await this.notifications.send('no session to talk to; /next, /review or /plan');
            return;
        }
        await this.turn(role, text, 'working', { quote: false });
    }

    private detach(p: Promise<void>) {
        p.catch((e: unknown) => {
            console.error('error:', describeError(e));
            this.notifications.send(`error: ${describeError(e)}`).catch(() => {});
        });
    }

    private async turn(role: Role, text: string, doing: string,
        { gateAttempt = 0, quote = true, resumeQueue = false }: { gateAttempt?: number; quote?: boolean; resumeQueue?: boolean } = {}) {
        if (this.state.abort) throw new Error('abort is pending; /abort to finish it');
        if (this.state.sessions[role]?.swapRequested) throw new Error('agent handoff is pending; wait before sending another turn');
        const handoff = this.state.sessions[role]?.handoff;
        if (handoff) text = `${handoff}\n\nNext instruction:\n${text}`;
        if (role !== 'feedback') text += `\n\nCommit message handling:\n${commitGuidance}`;
        if (role === 'plan') {
            if (this.planBusy) throw new Error('the planning session is answering; wait for it or /stop plan');
            if (resumeQueue) await this.releasePausedSession(role);
            this.requireResumedSession(role);
            await this.planTurn(text, doing, quote);
            return;
        }
        this.claim(role);
        this.flowing++;
        try {
            if (resumeQueue) await this.releasePausedSession(role);
            this.requireResumedSession(role);
            const queue = this.state.taskQueue;
            if (resumeQueue && queue?.paused && queue.current === this.state.task?.id && this.taskInProgress()) {
                queue.paused = false;
                this.store.save();
            }
            let r: TurnResult;
            let settled: { waiting: boolean; from?: string };
            try {
                this.state.sessions[role]!.model = this.session(role).agent.model;
                this.store.save();
                text = await this.feedbackTracker.prompt(role, text);
                const head = `${this.prefix(role)} ${doing}…`;
                await (quote ? this.notifications.sendQuoted(head, text, role) : this.notifications.send(head, role));
                const checkpoint = this.state.taskCheckpoint;
                if (checkpoint && checkpoint.task === this.state.task?.id) {
                    await recordTaskCommits(checkpoint);
                    checkpoint.turn = { session: this.session(role).id, head: await repo.head(this.project.root) };
                    this.store.save();
                }
                this.markTurn(role, { since: Date.now(), doing, gateAttempt });
                this.prepareTaskTemp(role);
                r = await this.session(role).send(text);
                if (handoff) { this.state.sessions[role]!.handoff = undefined; this.store.save(); }
                settled = await this.settle(role, r);
            } finally {
                const checkpoint = this.state.taskCheckpoint;
                if (checkpoint && checkpoint.turn?.session === this.state.sessions[role]?.id) {
                    try {
                        await recordTaskCommits(checkpoint);
                        if (!this.state.sessions[role]?.workWait && !this.state.abort) checkpoint.turn = undefined;
                        this.store.save();
                    } catch (error) { console.error('record task commits:', describeError(error)); }
                }
                this.markTurn(role, undefined);
                this.busy = null;
            }
            if (!settled.waiting) {
                await this.afterTurn(role, r, settled.from, gateAttempt);
            }
        } finally {
            if (this.busy === role) this.busy = null;
            this.flowing--;
        }
    }

    private runningTask(): string | undefined {
        if (this.state.abort) return `aborting ${this.state.abort.target}`;
        if (this.busy && this.busy !== 'plan') {
            return this.busy;
        }
        const waiting = this.waitingRole();
        if (waiting) {
            return `${waiting} (pending work)`;
        }
        if (this.state.workConflict) return 'concurrent work awaiting verification';
        return this.flowing > 0 ? 'the task flow' : undefined;
    }

    private taskRunning(): boolean {
        return this.runningTask() !== undefined;
    }

    // Read-only while a task runs, so the planner never edits PLAN.md under an implementer that moves its item.
    private async planTurn(text: string, doing: string, quote: boolean) {
        if (this.state.abort) throw new Error('abort is pending; /abort to finish it');
        if (!text.includes(planValidationGuidance)) text += `\n\n${planValidationGuidance}`;
        if (this.planBusy) {
            throw new Error('the planning session is answering; wait for it or /stop plan');
        }
        const running = this.runningTask();
        if (!running) {
            this.claim('plan');
        }
        this.planBusy = true;
        let r: TurnResult;
        let settled: { waiting: boolean; from?: string };
        try {
            const root = this.project.root;
            const ref = this.state.sessions.plan!;
            const seen = ref.checkedSha ?? ref.startSha;
            const head = await repo.head(root);
            const notes: string[] = [];
            if (head !== seen) {
                const commits = (await git(root, 'log', '--format=%h %s', `${seen}..${head}`)).trim();
                notes.push(fill(this.project.prompts.planMoved, { commits }));
            }
            if (running) {
                notes.push(fill(this.project.prompts.planReadOnly, { running }));
            }
            ref.checkedSha = head;
            this.store.save();
            const message = [...notes, text].join('\n\n');
            const line = `${this.prefix('plan')} ${doing}${running ? ' (read-only while the task runs)' : ''}…`;
            await (quote ? this.notifications.sendQuoted(line, message, 'plan') : this.notifications.send(line, 'plan'));
            this.markTurn('plan', { since: Date.now(), doing });
            const session = this.session('plan');
            await session.setReadOnly(running !== undefined);
            r = await session.send(message);
            ref.handoff = undefined;
            settled = await this.settle('plan', r, running !== undefined);
        } finally {
            this.markTurn('plan', undefined);
            this.planBusy = false;
            if (!running) {
                this.busy = null;
            }
        }
        if (!settled.waiting) {
            await this.afterTurn('plan', r, settled.from, 0);
        }
    }

    private async afterTurn(role: Role, r: TurnResult, gateFrom: string | undefined, gateAttempt: number) {
        if (this.state.abort) return;
        if (this.state.sessions[role]?.swapRequested) {
            await this.finishAgentSwap(role);
            return;
        }
        if (this.state.sessions[role]?.resumeRequired && !this.state.sessions[role]?.skipRequested) return;
        if (role === 'feedback') {
            if (this.state.workConflict) {
                await this.notifications.send(`${this.state.workConflict}; feedback is stale. Wait for pending work, then /gate.`);
                return;
            }
            if (this.state.sessions.feedback?.skipRequested) {
                await this.finishFeedbackSkip();
                return;
            }
            if (r.outcome === 'succeeded') {
                await this.afterFeedback(r.text);
            }
            return;
        }
        if (role === 'implement' && this.state.feedbackFixing && this.state.feedbackFindingIds?.length) {
            if (r.outcome !== 'succeeded') return;
            if (!(await this.recordFeedbackAnswer(r.text))) return;
            const base = this.state.feedbackFixBase!;
            if ((await repo.commitsSince(this.project.root, base)).length) gateFrom = base;
            if (gateFrom === undefined) this.state.feedbackFindingIds = undefined;
            this.store.save();
        }
        if (role === 'review' && this.state.sessions.review?.trackedFindings) {
            const ref = this.state.sessions.review;
            if (!ref.fixingFindings && gateFrom !== undefined && ref.findingIds?.length) {
                ref.fixingFindings = true;
                ref.fixBase = gateFrom;
                this.store.save();
            }
            if (ref.fixingFindings) {
                if (r.outcome !== 'succeeded' || !(await this.recordFeedbackAnswer(r.text, 'review'))) return;
                if ((await repo.commitsSince(this.project.root, ref.fixBase!)).length) gateFrom = ref.fixBase;
                else {
                    ref.fixingFindings = undefined;
                    ref.findingIds = undefined;
                    this.store.save();
                }
            } else if (!this.state.workConflict && r.outcome === 'succeeded' && gateFrom === undefined &&
                (ref.expectReport || hasFeedbackFence(r.text))) {
                await this.recordReviewReport(r.text);
                return;
            }
        }
        if (role !== 'plan' && this.state.workConflict) {
            await this.notifications.send(`${this.state.workConflict}; automatic flow paused. Wait for pending work, then /gate.`);
            return;
        }
        if (gateFrom !== undefined) {
            await this.afterCommits(role, gateFrom, gateAttempt);
            return;
        }
        if (role === 'implement' && this.state.feedbackFixing && r.outcome === 'succeeded') {
            this.state.feedbackFixing = undefined;
            if (this.state.sessions.feedback) this.state.sessions.feedback.verificationPending = true;
            this.store.save();
            await this.afterImplementGate();
        }
    }

    private async afterCommits(role: Role, from: string, gateAttempt: number) {
        if (role === 'plan') {
            await this.planCommitted(from);
        } else {
            await this.gate(role, from, gateAttempt);
        }
    }

    private markTurn(role: Role, turn: SessionRef['turn']) {
        const ref = this.state.sessions[role];
        if (ref && (turn || ref.turn)) {
            ref.turn = turn;
            if (turn) {
                this.state.continueTarget = role;
                ref.failureNotice = undefined;
                if (role !== 'plan') this.state.gateContinuation = undefined;
            }
            this.store.save();
        }
    }

    private async notifyTurnFailure(role: Role, result: Pick<TurnResult, 'outcome' | 'error'>) {
        const ref = this.state.sessions[role];
        if (!ref || result.outcome === 'succeeded' || ref.skipRequested || ref.swapRequested) return;
        const notice = `turn ${result.outcome}${result.error ? `: ${result.error}` : ''}`;
        if (ref.failureNotice === notice) return;
        await this.notifications.send(`${this.prefix(role)} ${notice}; /continue ${role} to resume it`, role);
        ref.failureNotice = notice;
        this.store.save();
    }

    private async recoverPendingWork() {
        for (const role of roles as Role[]) {
            const ref = this.state.sessions[role];
            if (!ref || ref.workWait) continue;
            let detail: string;
            try {
                const work = await this.session(role).pendingWork();
                if (!work.length) continue;
                detail = work.map((w) => `${w.kind}: ${w.description}`).join('\n');
            } catch (e) { detail = `pending-work status unknown: ${describeError(e)}`; }
            ref.workWait = { since: ref.turn?.since ?? 0, result: { outcome: 'succeeded', text: '' },
                gateAttempt: ref.turn?.gateAttempt ?? 0, readOnly: false, detail };
            this.store.save();
        }
        const knownPending = (roles as Role[]).filter((role) => role !== 'plan' &&
            this.state.sessions[role]?.workWait && !this.state.sessions[role]?.resumeRequired);
        if (knownPending.length > 1) {
            this.state.workConflict = `Recovered overlapping work: ${knownPending.join(', ')}`;
            this.state.focus = this.state.sessions.implement ? 'implement' : knownPending[0];
            this.store.save();
        }
    }

    private async recoverTurns() {
        for (const role of roles as Role[]) {
            const ref = this.state.sessions[role];
            if (!ref?.turn || ref.resumeRequired) {
                continue;
            }
            const { since, doing } = ref.turn;
            const p = this.prefix(role);
            const what = `its turn (${doing}, from ${new Date(since).toTimeString().slice(0, 5)})`;
            let st: TurnState;
            try {
                st = await this.session(role).turnState(since);
            } catch (e) {
                await this.notifications.send(`${p} could not check ${what}: ${describeError(e)}`, role);
                continue;
            }
            if (st.running) {
                await this.notifications.send(`${p} ${what} is still running; its end is handled as usual`, role);
                continue;
            }
            await this.notifications.send(`${p} ${what} ended while Telebaton was down`, role);
            await this.unsolicited(ref.id, { phase: 'ended', outcome: st.outcome, error: st.error });
        }
    }

    // `from`: the commit before the session's new commits, when it committed since it was last checked.
    private async settle(role: Role, r: TurnResult, readOnly = false, postReply = true): Promise<{ waiting: boolean; from?: string }> {
        await this.exportLog(role).catch((e: Error) => this.notifications.send(`log export failed: ${e.message}`));
        if (this.state.abort) return { waiting: false };
        const p = this.prefix(role);
        if (r.text && postReply) {
            await this.notifications.sendMarkdown(p, r.text, role);
        }
        await this.notifyTurnFailure(role, r);
        let detail: string;
        try {
            const ref = this.state.sessions[role]!;
            const allWork = await this.session(role).pendingWork();
            const work = ref.swapRequested ? allWork.filter((w) => w.kind !== 'subagent' || !w.terminal) : allWork;
            detail = work.map((w) => `  ${w.kind}: ${w.description.split('\n')[0].slice(0, 160)}`).join('\n');
            if (this.stoppingWork && (ref.skipRequested || ref.swapRequested)) detail ||= 'stopping session work';
        } catch (e) {
            detail = `pending-work status unknown: ${describeError(e)}`;
        }
        if (detail) {
            const ref = this.state.sessions[role]!;
            const old = ref.workWait;
            ref.workWait = { since: old?.since ?? ref.turn?.since ?? Date.now() - 1,
                result: r, readOnly, gateAttempt: old?.gateAttempt ?? ref.turn?.gateAttempt ?? 0, detail };
            this.store.save();
            this.watchWork();
            if (old?.detail !== detail) await this.notifications.send(`${p} waiting for pending work before advancing:\n${detail}`, role);
            return { waiting: true };
        }
        if (this.state.sessions[role]?.workWait) {
            delete this.state.sessions[role]!.workWait;
            this.store.save();
        }
        const checkpoint = this.state.taskCheckpoint;
        if (checkpoint && checkpoint.turn?.session === this.state.sessions[role]?.id) {
            await recordTaskCommits(checkpoint);
            checkpoint.turn = undefined;
            this.store.save();
        }
        if (this.state.sessions[role]?.swapRequested) return { waiting: false };
        if (r.outcome !== 'succeeded' || this.state.sessions[role]?.resumeRequired) {
            return { waiting: false };
        }
        if (readOnly) {
            return { waiting: false };
        }
        const root = this.project.root;
        const ref = this.state.sessions[role]!;
        const from = ref.checkedSha ?? ref.startSha;
        const committed = (await repo.commitsSince(root, from)).length > 0;
        ref.checkedSha = await repo.head(root);
        this.store.save();
        if (role === 'plan') {
            await this.checkPlanOnly();
        }
        if (role === 'feedback' && committed) {
            await this.notifications.send(`warning: the feedback check committed (it should only report):\n${await repo.commitMessages(root, from)}`);
        }
        return { waiting: false, from: committed ? from : undefined };
    }

    private async unsolicited(sessionId: string, ev: UnsolicitedEvent) {
        const aborted = this.state.abortedSessions?.find((s) => s.id === sessionId);
        if (aborted) {
            if (ev.phase === 'started') {
                const session = this.adapters[aborted.agent.harness].resume(aborted.agent, sessionId, {
                    title: aborted.title, cwd: aborted.cwd, readOnly: true, asker: { permission: async () => 'reject', question: async () => '' },
                    pendingWorkState: aborted.pendingWorkState,
                });
                await session.interrupt();
            }
            return;
        }
        if (this.state.abort) { this.watchWork(); return; }
        if (this.maintenance.owns(sessionId)) {
            await this.maintenance.unsolicited(sessionId, ev);
            if (this.maintenance.pending) this.watchWork();
            return;
        }
        const found = (Object.keys(this.state.sessions) as SessionRole[]).find(
            (r) => this.state.sessions[r]?.id === sessionId,
        );
        if (!found) {
            const retired = this.state.archivedSessions?.find((s) => s.ref.id === sessionId);
            if (retired && ev.phase === 'started') {
                this.state.workConflict = `retired ${retired.role} session ${sessionId} resumed after handoff`;
                this.state.taskComplete = false;
                this.store.save();
                const agent = this.agent(retired.ref.agent);
                const session = this.adapters[agent.harness].resume(agent, sessionId, {
                    title: retired.ref.title, cwd: this.project.root, asker: this.asker(retired.role),
                    pendingWorkState: retired.ref.pendingWorkState,
                });
                await session.interrupt();
                await this.notifications.send(`${this.state.workConflict}; stopped it. /gate to verify the current tree before advancing.`);
            }
            return;
        }
        if (this.state.sessions[found]?.resumeRequired) {
            if (ev.phase === 'ended' && found !== 'chat') this.markTurn(found, undefined);
            if (ev.phase === 'started' && !this.stoppingPaused.has(sessionId)) {
                await this.interruptPausedSession(found);
                await this.notifications.send(`${this.prefix(found)} automatic resume stopped; /continue ${found} to resume`, found);
            }
            return;
        }
        if (found === 'chat') {
            if (ev.phase === 'ended' && !this.chatBusy) {
                await this.exportLog('chat');
                await this.notifications.sendMarkdown(this.prefix('chat'), await this.session('chat').lastReply(), 'chat');
            }
            return;
        }
        const role: Role = found;
        const p = this.prefix(role);
        if (ev.phase === 'started') {
            const otherWaiting = this.waitingRole();
            if (role !== 'plan' && ((this.busy && this.busy !== role) ||
                (otherWaiting && otherWaiting !== role && otherWaiting !== 'plan'))) {
                this.state.workConflict = `${role} resumed during ${this.busy ?? otherWaiting}`;
                this.state.focus = this.state.sessions.implement ? 'implement' : role;
            }
            const ref = this.state.sessions[role]!;
            ref.workWait ??= { since: Date.now() - 1, result: { outcome: 'succeeded', text: '' },
                readOnly: role === 'plan' && this.taskRunning(), gateAttempt: 0, detail: 'session resumed' };
            this.store.save();
            this.watchWork();
            const clash = this.busy && this.busy !== role ? `; warning: ${this.busy} is running too, so two agents are in the tree` : '';
            await this.notifications.send(`${p} resumed on its own (e.g. a background job finished)…${clash}`, role);
            return;
        }
        const ref = this.state.sessions[role]!;
        ref.workWait ??= { since: ref.turn?.since ?? Date.now() - 1,
            result: { outcome: ev.outcome, error: ev.error, text: '' }, readOnly: false,
            gateAttempt: ref.turn?.gateAttempt ?? 0, detail: 'waiting for resumed session to settle' };
        this.markTurn(role, undefined);
        this.store.save();
        this.watchWork();
        await this.drainWork();
    }

    private watchWork() {
        if (this.workPoll) return;
        this.workPoll = setInterval(() => this.detach(this.drainWork()), 2000);
        this.workPoll.unref();
    }

    private async drainWork() {
        if (this.drainingWork || this.cleaningTemps || this.recoveringWork || this.busy || this.planBusy || this.stoppingWork || this.shuttingDown) return;
        await this.cleanupTaskTemps();
        if (this.drainingWork || this.recoveringWork || this.busy || this.planBusy || this.stoppingWork || this.shuttingDown) return;
        if (this.state.abort) { await this.finishAbort(); return; }
        if (this.maintenance.pending) {
            await this.runMaintenance(() => this.maintenance.poll());
            return;
        }
        const role = this.waitingRole();
        if (!role) {
            if (this.temps.pending) return;
            if (this.workPoll) clearInterval(this.workPoll);
            this.workPoll = undefined;
            return;
        }
        this.drainingWork = true;
        this.flowing++;
        this.claim(role);
        const wait = this.state.sessions[role]!.workWait!;
        try {
            const session = this.session(role);
            const st = await session.turnState(wait.since);
            if (st.running) {
                if (this.state.sessions[role]?.resumeRequired) await this.interruptPausedSession(role);
                return;
            }
            await this.notifyTurnFailure(role, { outcome: st.outcome,
                error: st.error ?? (wait.result.outcome === st.outcome ? wait.result.error : undefined) });
            const allWork = await session.pendingWork();
            const work = this.state.sessions[role]?.swapRequested
                ? allWork.filter((w) => w.kind !== 'subagent' || !w.terminal) : allWork;
            if (this.stoppingWork) return;
            if (work.length) {
                if (this.state.sessions[role]?.resumeRequired && work.some((w) => w.kind !== 'inbox' && !w.terminal)) {
                    await this.interruptPausedSession(role);
                }
                const detail = work.map((w) => `${w.kind}: ${w.description.split('\n')[0].slice(0, 160)}`).join('\n');
                if (wait.detail !== detail) {
                    wait.detail = detail;
                    this.store.save();
                    await this.notifications.send(`${this.prefix(role)} waiting for pending work:\n${detail}`, role);
                }
                return;
            }
            const r: TurnResult = { outcome: wait.result.outcome === 'interrupted' ? 'interrupted' : st.outcome,
                error: st.error, text: await session.lastReply() };
            const settled = await this.settle(role, r, wait.readOnly, r.text !== wait.result.text);
            this.busy = null;
            if (!settled.waiting) await this.afterTurn(role, r, settled.from, wait.gateAttempt);
        } catch (e) {
            // Preserve the wait/lock when a status lookup fails; never infer an idle tree.
            const ref = this.state.sessions[role];
            if (!ref?.workWait) throw e;
            const detail = `pending-work status unknown: ${describeError(e)}`;
            if (ref.workWait.detail !== detail) await this.notifications.send(`${this.prefix(role)} ${detail}`, role);
            ref.workWait.detail = detail;
            this.store.save();
        } finally {
            this.busy = null;
            this.flowing--;
            this.drainingWork = false;
        }
    }

    private async recoverWorkflow() {
        void this.notifications.flush();
        this.requireIdleFlow(true);
        this.requireSettledWork();
        if (this.busy || this.recoveringWork || this.shuttingDown) throw new Error('workflow is busy or shutting down');
        this.reload();
        let checkpoint = this.state.gateContinuation;
        // Older versions saved the gate before notifying, leaving repair state behind on delivery failure.
        if (!checkpoint && this.state.feedbackFixing && !this.state.feedbackDispositionPending &&
            !this.state.taskComplete && this.state.task && this.state.focus === 'implement' &&
            this.state.sessions.implement && this.state.lastGate?.ok) {
            checkpoint = {
                task: this.state.task.id, role: 'implement', session: this.state.sessions.implement.id,
                gate: this.state.lastGate, feedbackRound: this.state.feedbackRound,
                feedbackSession: this.state.sessions.feedback?.id,
            };
        }
        if (!checkpoint) {
            await this.notifications.send('no saved gate transition to recover; pending notifications will be retried');
            return;
        }
        this.flowing++;
        try {
            const ref = this.state.sessions[checkpoint.role];
            if (checkpoint.task !== this.state.task?.id || ref?.id !== checkpoint.session || this.state.taskComplete) {
                throw new Error('saved gate belongs to another task or session; /gate to verify the current work');
            }
            const gate = checkpoint.gate;
            if (!gate.ok || !this.state.lastGate?.ok || this.state.lastGate.at !== gate.at ||
                gate.sha !== await repo.head(this.project.root) || await repo.status(this.project.root) ||
                JSON.stringify(gate.commands) !== JSON.stringify(this.project.gate.map((step) => step.cmd))) {
                throw new Error('saved gate is stale or the worktree changed; /gate to verify before advancing');
            }
            for (const role of ['implement', 'feedback', 'review'] as const) {
                const session = this.state.sessions[role];
                if (session && (session.turn || (await this.session(role).pendingWork()).length)) {
                    throw new Error(`${role} has unfinished work; settle it before recovering the gate`);
                }
            }
            this.state.gateContinuation = checkpoint;
            this.state.focus = checkpoint.role;
            this.state.feedbackRound = checkpoint.feedbackRound;
            this.store.save();
            const freshPrompt = this.state.sessions.feedback?.id !== checkpoint.feedbackSession;
            await this.notifications.send(`resuming workflow after the successful gate at ${gate.sha.slice(0, 7)}`);
            await this.advanceAfterGate(checkpoint.role, freshPrompt);
        } finally { this.flowing--; }
    }

    private async gateCommand() {
        this.requireIdleFlow(true);
        const checkpoint = this.state.gateContinuation;
        const role = checkpoint?.role ?? this.state.focus;
        const ref = role ? this.state.sessions[role] : undefined;
        if (!role || !ref || role === 'plan' || role === 'feedback') {
            await this.notifications.send('no implementation or review session to gate');
            return;
        }
        if ((role === 'implement' && this.state.feedbackDispositionPending) || ref.dispositionPending) {
            await this.notifications.send(`finding dispositions are pending; use /continue ${role} before /gate`);
            return;
        }
        const waiting = this.waitingRole();
        if (waiting) throw new Error(`${waiting} still has pending work; wait before /gate`);
        if (this.busy) {
            throw new Error(`busy: ${this.busy} is running (/status, /stop)`);
        }
        this.flowing++;
        try {
            const root = this.project.root;
            if ((await repo.commitsSince(root, ref.startSha)).length === 0) {
                await this.notifications.send(`${this.prefix(role)} has no commits since its session started`);
                return;
            }
            ref.checkedSha = await repo.head(root);
            if (checkpoint && checkpoint.task === this.state.task?.id && checkpoint.session === ref.id) {
                this.state.feedbackRound = checkpoint.feedbackRound;
                this.state.focus = role;
            }
            this.store.save();
            await this.gate(role, ref.startSha, 0);
        }
        finally { this.flowing--; }
    }

    private async checkPlanOnly() {
        const st = await repo.status(this.project.root);
        const others = st
            .split('\n')
            .filter(Boolean)
            .filter((l) => !l.endsWith(' PLAN.md'));
        if (others.length) {
            await this.notifications.send(`warning: the planning session touched more than PLAN.md:\n${others.join('\n')}`);
        }
    }

    private async gate(role: Role, before: string, attempt: number) {
        const checkpoint = this.state.gateContinuation;
        const root = this.project.root;
        this.claim('gate');
        let g: repo.GateResult;
        try {
            const tempDir = this.prepareTaskTemp(role);
            await this.notifications.send(`gate: running ${this.project.gate.map((s) => s.name).join(' + ')}…`);
            g = await repo.runGate(root, this.project.gate, async (cmd) => {
                if (this.state.abort) return { code: 130, output: 'Task aborted before gate step' };
                const result = await this.jobs.run('_gate', cmd, root, temporaryEnvironment(tempDir));
                return { code: result.code, output: readLog(result.log) };
            });
        } finally {
            this.busy = null;
        }
        if (this.state.abort) return;
        const sha = await repo.head(root);
        const gateFile = join(this.project.logDir, `${this.state.task?.id ?? 'task'}-gate.log`);
        mkdirSync(this.project.logDir, { recursive: true });
        const at = new Date().toISOString();
        const record = { ok: g.ok, step: g.failedStep, sha, at,
            commands: this.project.gate.map((s) => s.cmd), seconds: g.seconds, logFile: gateFile };
        const gateEntry = `${JSON.stringify(record)}\n${g.log}\n`;
        writeFileSync(gateFile, (existsSync(gateFile) ? readFileSync(gateFile, 'utf8') : '') + gateEntry);
        this.state.lastGate = record;
        if (g.ok && (role === 'implement' || role === 'review')) {
            this.state.gateContinuation = {
                task: this.state.task!.id, role, session: this.state.sessions[role]!.id,
                gate: record, feedbackRound: this.state.feedbackRound,
                feedbackSession: this.state.sessions.feedback?.id,
            };
        } else this.state.gateContinuation = undefined;
        this.store.save();
        if (!g.ok) {
            await this.notifications.sendLog(`gate failed at ${g.failedStep} (${g.seconds.toFixed(0)} s); log: ${gateFile}`, tail(g.log, 60));
            if (attempt === 0) {
                const text = fill(this.project.prompts.gateFailed, this.vars({ step: g.failedStep ?? '', output: tail(g.log, 60) }));
                await this.turn(role, text, `fixing the gate failure`, { gateAttempt: 1 });
            } else {
                await this.notifications.send('gate failed twice; waiting for you (plain text to the agent, or fix it yourself and /review)');
            }
            return;
        }
        if (this.state.workConflict) {
            this.state.workConflict = undefined;
            this.state.feedbackRound = undefined;
            this.store.save();
        }
        const from = this.state.sessions[role]?.startSha ?? before;
        const messages = await repo.commitMessages(root, from);
        const stat = await repo.diffStat(root, from);
        const dirty = await repo.status(root);
        await this.notifications.send(
            [
                `gate passed (${g.seconds.toFixed(0)} s) at ${sha.slice(0, 7)}`,
                '',
                messages,
                '',
                stat,
                ...(dirty ? ['', `uncommitted:\n${dirty}`] : []),
            ].join('\n'),
        );
        await this.advanceAfterGate(role, !!checkpoint && this.state.sessions.feedback?.id !== checkpoint.feedbackSession);
    }

    private async advanceAfterGate(role: Role, freshPrompt = false) {
        if (role === 'implement') {
            if (this.state.feedbackFixing && this.state.sessions.feedback) {
                this.state.sessions.feedback.verificationPending = true;
            }
            this.state.feedbackFindingIds = undefined;
            this.state.feedbackFixBase = undefined;
            this.state.feedbackDispositionRetried = undefined;
            this.state.feedbackDispositionPending = undefined;
            this.state.feedbackFixing = undefined;
            this.store.save();
            await this.afterImplementGate(freshPrompt);
        } else if (role === 'review') {
            const ref = this.state.sessions.review!;
            ref.fixingFindings = undefined;
            ref.dispositionPending = undefined;
            ref.findingIds = undefined;
            this.state.taskComplete = true;
            this.state.gateContinuation = undefined;
            this.store.save();
            await this.notifications.send(`${this.state.task?.id ?? 'task'} done; /next when ready`);
            await this.advanceQueue();
        }
    }

    private logName(role: SessionRole, ref: SessionRef, planTouched: boolean): string {
        const tag = this.agent(ref.agent).tag;
        const suffix = ref.logSequence ? `-session-${ref.logSequence}` : '';
        if (role === 'chat' || role === 'plan') {
            return `${ref.title}-${tag}${suffix}.md`;
        }
        const id = this.state.task?.id ?? ref.title;
        if (role === 'implement') {
            return `${id}-${tag}${suffix}.md`;
        }
        if (role === 'feedback') {
            return `${id}-feedback-${tag}${suffix}.md`;
        }
        return `${id}-review${planTouched ? '-plan' : ''}-${tag}${suffix}.md`;
    }

    private async exportLog(role: SessionRole) {
        const ref = this.state.sessions[role];
        if (!ref) {
            return;
        }
        const t = await this.session(role).transcript();
        if (!t) {
            return;
        }
        let planTouched = false;
        if (role === 'review') {
            planTouched = (await repo.changedSince(this.project.root, ref.startSha)).includes('PLAN.md');
        }
        const dir = this.project.logDir;
        mkdirSync(dir, { recursive: true });
        const file = join(dir, this.logName(role, ref, planTouched));
        if (ref.logFile && ref.logFile !== file && existsSync(ref.logFile)) {
            renameSync(ref.logFile, file);
            const previousUsage = ref.logFile.replace(/\.md$/, '.usage.json');
            if (existsSync(previousUsage)) renameSync(previousUsage, file.replace(/\.md$/, '.usage.json'));
        }
        writeFileSync(file, renderMarkdown(t));
        writeFileSync(file.replace(/\.md$/, '.usage.json'), JSON.stringify({
            ...usageMetadata(t) as object, agent: this.session(role).agent,
        }, null, 2) + '\n');
        if (ref.logFile !== file) {
            ref.logFile = file;
            this.store.save();
        }
    }

    private async diffCommand(args: string) {
        const hash = args.trim();
        if (hash && !/^[a-f0-9]{4,64}$/i.test(hash)) throw new Error('usage: /diff [commit hash]');
        const root = this.project.root;
        const task = this.state.task;
        const ref = task ? this.state.sessions.implement ?? this.state.sessions.review : undefined;
        const head = await repo.head(root);
        if (!hash && ref) {
            const patch = await git(root, 'diff', '--no-ext-diff', '--no-textconv', ref.startSha, head, '--');
            await this.chat.sendFile(`${task!.id}.diff`, patch, `${task!.id}: ${ref.startSha.slice(0, 7)}..${head.slice(0, 7)}`);
            return;
        }
        let commit: string;
        try { commit = (await git(root, 'rev-parse', '--verify', '--end-of-options', `${hash || head}^{commit}`)).trim(); }
        catch { throw new Error(`unknown commit ${hash || head}`); }
        const patch = await git(root, 'show', '--format=', '--patch', '--no-ext-diff', '--no-textconv', commit, '--');
        await this.chat.sendFile(`${commit.slice(0, 12)}.diff`, patch, `Commit ${commit.slice(0, 7)}`);
    }

    private async exportAll() {
        const done: string[] = [];
        await this.maintenance.exportLog();
        for (const role of Object.keys(this.state.sessions) as SessionRole[]) {
            await this.exportLog(role);
            const f = this.state.sessions[role]?.logFile;
            if (f) {
                done.push(f);
            }
        }
        if (this.state.task && existsSync(join(dirname(this.local.stateFile), 'findings', `${this.state.task.id}.json`))) {
            done.push(this.feedbackTracker.export());
        }
        const review = this.state.maintenance?.active;
        if (review?.session) done.push(review.artifactBase + '-session.md');
        await this.notifications.sendHtml(done.length ? `exported:\n${done.map(code).join('\n')}` : 'no sessions');
    }

    private async logCommand(args: string) {
        let path = args.trim();
        if (!path) { await this.exportAll(); return; }
        this.reload();
        // Accept paths copied from code spans, or quoted paths containing spaces.
        if (path.length > 1 && ['`', '"', "'"].includes(path[0]) && path.at(-1) === path[0]) path = path.slice(1, -1);
        const candidate = isAbsolute(path) ? path : resolve(path === basename(path) ? this.project.logDir : this.project.root, path);
        let file: string;
        try { file = realpathSync(candidate); }
        catch { throw new Error(`log not found: ${path}`); }
        const roots = [this.project.logDir, join(dirname(this.local.stateFile), 'commands'), join(dirname(this.local.stateFile), 'attachments')];
        const allowed = roots.some((root) => {
            if (!existsSync(root)) return false;
            const within = relative(realpathSync(root), file);
            return within !== '' && within !== '..' && !within.startsWith('..' + sep) && !isAbsolute(within);
        });
        if (!allowed) throw new Error('choose a file in the project log directory, command logs, or saved attachments');
        if (!statSync(file).isFile()) throw new Error(`log path is not a file: ${path}`);
        await this.chat.sendFile(basename(file), readFileSync(file, 'utf8'), `Log: ${path}`);
    }

    private async stop(args = '') {
        if (args && ![...roles, 'chat', 'maintenance'].includes(args)) {
            throw new Error('usage: /stop [implement|feedback|review|chat|plan|maintenance]');
        }
        if (args === 'maintenance' || (!args && (this.busy === '/maintenance' ||
            (!this.busy && !this.waitingRole() && (this.maintenance.pending || (!this.chatBusy && !this.planBusy && this.maintenance.hasQueue)))))) {
            await this.maintenance.stop();
            return;
        }
        if ((!args || ['implement', 'feedback', 'review'].includes(args)) && this.state.taskQueue) {
            this.state.taskQueue.paused = true;
            this.store.save();
            await this.notifications.send('task queue paused; /continue resumes the current task and queue, /next resumes after completion, /next cancel clears future tasks');
        }
        if (args) {
            const role = args as SessionRole;
            if (!this.state.sessions[role]) {
                await this.notifications.send(`no ${role} session`);
                return;
            }
            await this.interruptPausedSession(role);
            await this.notifications.send(`interrupt sent to ${this.prefix(role)}; /continue ${role} to resume`);
            return;
        }
        const busy = this.busy ?? this.waitingRole();
        if (this.chatBusy && !busy) {
            await this.interruptPausedSession('chat');
            await this.notifications.send(`interrupt sent to ${this.prefix('chat')}`);
            return;
        }
        if (this.planBusy && (!busy || busy === 'plan')) {
            await this.interruptPausedSession('plan');
            await this.notifications.send(`interrupt sent to ${this.prefix('plan')}`);
            return;
        }
        if (!busy || !roles.includes(busy)) {
            await this.notifications.send(busy ? `${busy} is running; it cannot be stopped yet` : 'nothing is running');
            return;
        }
        const role = busy as Role;
        await this.interruptPausedSession(role);
        await this.notifications.send(`interrupt sent to ${this.prefix(role)}`);
    }

    private requireResumedSession(role: SessionRole) {
        if (this.state.sessions[role]?.resumeRequired) {
            throw new Error(`${role} is paused; /continue ${role} to resume`);
        }
    }

    private sessionNeedsContinuation(role: SessionRole): boolean {
        const ref = this.state.sessions[role];
        return !!ref?.resumeRequired && (role === 'chat' || role === 'plan' ||
            !this.state.taskComplete || !!ref.turn || !!ref.workWait);
    }

    private async interruptPausedSession(role: SessionRole, recovering = false) {
        const ref = this.state.sessions[role]!;
        ref.resumeRequired = true;
        this.store.save();
        if (this.stoppingPaused.has(ref.id)) return;
        this.stoppingPaused.add(ref.id);
        try {
            // Idle recovered sessions still need the wakeup guard, but have no turn to cancel.
            let idle = false;
            if (recovering && !ref.turn && !ref.workWait) {
                try {
                    const session = this.session(role);
                    idle = !(await session.turnState(0)).running && !(await session.pendingWork()).length;
                } catch { /* Unknown work retains the interruption barrier. */ }
            }
            if (role !== 'chat' && !idle) {
                ref.workWait ??= { since: ref.turn?.since ?? 0, result: { outcome: 'interrupted', text: '' },
                    readOnly: false, gateAttempt: ref.turn?.gateAttempt ?? 0, detail: 'stopping paused session work' };
                ref.workWait.result.outcome = 'interrupted';
                this.store.save();
            }
            await this.interruptSession(role);
        }
        finally {
            this.stoppingPaused.delete(ref.id);
            if (role !== 'chat') this.watchWork();
        }
    }

    private async releasePausedSession(role: SessionRole) {
        // Continuing a task also authorizes its existing repair/checker sessions.
        // Planning and chat remain independent of that task's automatic flow.
        const participants: SessionRole[] = ['implement', 'feedback', 'review'].includes(role)
            ? ['implement', 'feedback', 'review'] : [role];
        const paused = participants.filter((r) => this.state.sessions[r]?.resumeRequired);
        if (!paused.length) return;
        if (this.recoveringWork || this.stoppingWork) throw new Error('session work is still stopping; try /continue again after /status');
        // Interrupt once more before granting permission, including any queued
        // automatic wakeup that arrived after the previous stop.
        for (const participant of paused) {
            await this.interruptPausedSession(participant);
            const work = (await this.session(participant).pendingWork()).filter((w) => w.kind !== 'subagent' || !w.terminal);
            if (work.length) throw new Error(`${participant} still has pending work; /status or /stop ${participant}`);
        }
        for (const participant of paused) {
            const ref = this.state.sessions[participant]!;
            ref.resumeRequired = undefined;
            ref.workWait = undefined;
            ref.turn = undefined;
        }
        this.store.save();
    }

    private taskAbortSessions() {
        const refs = (['implement', 'feedback', 'review'] as const).flatMap((role) => {
            const ref = this.state.sessions[role];
            return ref ? [{ role, ref }] : [];
        });
        for (const archived of this.state.archivedSessions ?? []) {
            if (archived.task === this.state.task?.id && archived.role !== 'plan') refs.push({ role: archived.role, ref: archived.ref });
        }
        return [...new Map(refs.map((r) => [r.ref.id, r])).values()];
    }

    private abortSession(role: SessionRole, ref: SessionRef): AgentSession {
        if (this.state.sessions[role]?.id === ref.id) return this.session(role);
        const agent = this.agent(ref.agent);
        return this.adapters[agent.harness].resume(agent, ref.id, { title: ref.title, cwd: this.project.root,
            readOnly: true, asker: { permission: async () => 'reject', question: async () => '' }, pendingWorkState: ref.pendingWorkState });
    }

    private async abortCommand(args: string) {
        if (this.abortRequestBusy) throw new Error('abort is already processing; /status');
        this.abortRequestBusy = true;
        try { await this.requestAbort(args); }
        finally { this.abortRequestBusy = false; }
    }

    private async requestAbort(args: string) {
        const target = args.trim();
        if (!['', 'task', 'maintenance', 'cancel'].includes(target)) throw new Error('usage: /abort [task|maintenance|cancel]');
        if (this.abortBusy) throw new Error('abort is already processing; /status');
        if (target === 'cancel') {
            if (this.state.abort?.phase !== 'stopping') throw new Error('only an abort that has not started rollback can be cancelled');
            this.state.abort = undefined;
            this.store.save();
            await this.notifications.send('abort cancelled; sessions and queues remain stopped. /continue to resume');
            return;
        }
        this.reload();
        const wanted = target || this.state.abort?.target ||
            (this.busy === '/maintenance' || (!this.taskInProgress() && (this.maintenance.hasQueue || this.state.maintenance?.active)) ? 'maintenance' : 'task');
        if (this.state.abort && this.state.abort.target !== wanted) throw new Error(`an abort of ${this.state.abort.target} is already pending`);
        if (!this.state.abort) {
            if (this.recoveringWork || this.shuttingDown || this.planBusy || this.state.sessions.plan?.workWait) throw new Error('wait for startup/planning to settle before /abort');
            if (this.busy && !['implement', 'feedback', 'review', 'gate', '/maintenance'].includes(this.busy)) throw new Error(`${this.busy} must finish before /abort`);
            if (wanted === 'maintenance' && ((this.busy && this.busy !== '/maintenance') || (this.flowing && this.busy !== '/maintenance'))) {
                throw new Error('implementation work must settle before aborting maintenance');
            }
            if (wanted === 'task') {
                if (!this.taskInProgress()) { await this.notifications.send('no unfinished implementation task to abort'); return; }
                const checkpoint = this.state.taskCheckpoint;
                if (!checkpoint || checkpoint.task !== this.state.task!.id) throw new Error('this task has no starting checkpoint (older or adopted task); /stop it and reconcile the changes manually');
                if (checkpoint.root !== resolve(this.project.root)) throw new Error('the checkpoint belongs to another repository');
                if (this.maintenance.pending) throw new Error('abort maintenance first before resetting the implementation tree');
                if (this.state.taskQueue) this.state.taskQueue.paused = true;
            } else if (!this.state.maintenance?.active && !this.maintenance.hasQueue) {
                await this.notifications.send('no maintenance session or queue to abort'); return;
            }
            this.state.abort = { target: wanted as 'task' | 'maintenance', task: this.state.task?.id, phase: 'stopping' };
            this.store.save();
            await this.notifications.send(`aborting ${wanted === 'task' ? this.state.task!.id : 'maintenance'}; stopping owned work…`);
        }
        if (this.state.abort.target === 'task' && (this.state.taskCheckpoint?.task !== this.state.abort.task ||
            this.state.taskCheckpoint?.root !== resolve(this.project.root))) throw new Error('the abort checkpoint does not match the current task/project');
        if (this.state.abort.phase === 'stopping') {
            if (wanted === 'maintenance') await this.maintenance.stopForAbort();
            else {
                await this.jobs.stop('_gate');
                const results = await Promise.allSettled(this.taskAbortSessions().map(({ role, ref }) => this.abortSession(role, ref).interrupt()));
                const errors = results.filter((r) => r.status === 'rejected');
                if (errors.length) {
                    this.state.abort.detail = errors.map((r) => describeError(r.reason)).join('; ');
                    this.store.save(); this.watchWork();
                    throw new Error(`could not stop all task sessions: ${this.state.abort.detail}; /abort to retry`);
                }
            }
        }
        await this.finishAbort(true);
        if (this.state.abort) this.watchWork();
    }

    private async finishAbort(fromCommand = false) {
        const abort = this.state.abort;
        if (!abort || this.abortBusy || (this.abortRequestBusy && !fromCommand) || this.busy || this.flowing || this.planBusy || this.stoppingWork || this.recoveringWork) return;
        this.abortBusy = true;
        this.busy = '/abort';
        try {
            if (abort.target === 'task' && (this.state.taskCheckpoint?.task !== abort.task ||
                this.state.taskCheckpoint?.root !== resolve(this.project.root))) throw new Error('the abort checkpoint does not match the current task/project');
            if (abort.phase === 'stopping') {
                if (abort.target === 'maintenance') {
                    if (!(await this.maintenance.abortReady())) { abort.detail = 'waiting for maintenance work to stop'; this.store.save(); return; }
                    this.rememberAborted(this.maintenance.abortSessions);
                    abort.phase = 'discarding';
                } else {
                    const refs = this.taskAbortSessions();
                    for (const { role, ref } of refs) {
                        const session = this.abortSession(role, ref);
                        if ((await session.turnState(ref.turn?.since ?? ref.workWait?.since ?? 0)).running ||
                            (await session.pendingWork()).some((w) => w.kind !== 'subagent' || !w.terminal)) {
                            abort.detail = `waiting for ${role} and its owned work to stop`; this.store.save(); return;
                        }
                    }
                    const checkpoint = this.state.taskCheckpoint!;
                    await recordTaskCommits(checkpoint);
                    checkpoint.turn = undefined;
                    await validateTaskRollback(checkpoint);
                    for (const role of ['implement', 'feedback', 'review'] as const) await this.exportLog(role);
                    abort.archiveDir ??= join(this.project.logDir, 'aborted', `${abort.task}-${randomUUID()}`);
                    mkdirSync(abort.archiveDir, { recursive: true });
                    const files = refs.map(({ ref }) => ref.logFile).filter((file): file is string => !!file);
                    files.push(join(this.project.logDir, `${abort.task}-gate.log`), join(this.project.logDir, `${abort.task}-findings.md`),
                        join(dirname(this.local.stateFile), 'findings', `${abort.task}.json`));
                    for (const file of files) {
                        if (existsSync(file)) copyFileSync(file, join(abort.archiveDir, basename(file)));
                        const usage = file.replace(/\.md$/, '.usage.json');
                        if (file.endsWith('.md') && existsSync(usage)) copyFileSync(usage, join(abort.archiveDir, basename(usage)));
                    }
                    abort.head = await repo.head(this.project.root);
                    abort.backupRef = await backUpTaskAbort(checkpoint, join(dirname(this.local.stateFile), 'aborts'));
                    if ((await repo.head(this.project.root)) !== abort.head) throw new Error('HEAD changed while preparing the abort');
                    writeFileSync(join(abort.archiveDir, 'rollback.json'), JSON.stringify({ checkpoint, backupRef: abort.backupRef }, null, 2) + '\n');
                    abort.phase = 'resetting';
                }
                abort.detail = undefined;
                this.store.save();
            }
            if (abort.phase === 'resetting') {
                await restoreTaskCheckpoint(this.state.taskCheckpoint!, abort.head);
                this.rememberAborted(this.taskAbortSessions().map(({ ref }) => ({ id: ref.id, agent: this.agent(ref.agent), cwd: this.project.root,
                    title: ref.title, pendingWorkState: ref.pendingWorkState })));
                abort.phase = 'discarding';
                this.store.save();
            }
            if (abort.target === 'maintenance') await this.maintenance.discardAborted();
            else {
                for (const { role, ref } of this.taskAbortSessions()) await this.abortSession(role, ref).discard?.();
                if (abort.task) {
                    this.temps.finish(abort.task);
                    for (const record of Object.values(this.state.taskTemps ?? {})) {
                        if (record.task === abort.task) record.owners = []; // the abort barrier already stopped/discarded these sessions
                    }
                }
                rmSync(join(dirname(this.local.stateFile), 'findings', `${abort.task}.json`), { force: true });
                this.dropTaskSessions();
                this.state.sessions = this.keepSideSessions();
                this.state.focus = this.state.sessions.plan ? 'plan' : undefined;
                for (const key of ['task', 'taskComplete', 'taskQueue', 'taskCheckpoint', 'lastGate', 'gateContinuation', 'feedbackRound',
                    'feedbackFixing', 'feedbackReportRetried', 'feedbackFindingIds', 'feedbackFixBase', 'feedbackDispositionRetried',
                    'feedbackDispositionPending', 'workConflict'] as const) delete this.state[key];
                this.state.archivedSessions = this.state.archivedSessions?.filter((s) => s.task !== abort.task);
                this.state.feedbackSkips = this.state.feedbackSkips?.filter((s) => s.task !== abort.task);
            }
            this.state.abort = undefined;
            this.store.save();
            await this.cleanupTaskTemps();
            await this.notifications.sendMarkdown('[abort]', abort.target === 'maintenance'
                ? 'Maintenance session and queue aborted. Completed campaign reports are retained.'
                : `Aborted ${abort.task}; restored its starting repository state and cleared the task queue.\nLogs: \`${abort.archiveDir}\`\nRecovery snapshot: \`${abort.backupRef}\``);
        } catch (error) {
            const detail = describeError(error);
            const changed = abort.detail !== detail;
            abort.detail = detail;
            this.store.save();
            if (changed) await this.notifications.send(`abort paused: ${detail}; /abort to retry${abort.phase === 'stopping' ? ' or /abort cancel' : ''}`);
        } finally {
            this.busy = null;
            this.abortBusy = false;
        }
    }

    private rememberAborted(sessions: NonNullable<State['abortedSessions']>) {
        this.state.abortedSessions = [...new Map([...(this.state.abortedSessions ?? []), ...sessions].map((s) => [s.id, s])).values()];
    }

    private async interruptSession(role: SessionRole) {
        this.stoppingWork++;
        const markStopped = () => {
            const wait = this.state.sessions[role]?.workWait;
            if (wait) {
                wait.result = { ...wait.result, outcome: 'interrupted' };
                this.store.save();
            }
        };
        markStopped();
        try {
            await this.session(role).interrupt();
        } finally {
            markStopped();
            this.stoppingWork--;
        }
    }

    private queuedTaskAwaitingSession(): boolean {
        const s = this.state;
        return !!s.task && s.taskQueue?.ids[0] === s.task.id &&
            !s.sessions.implement && !s.sessions.feedback && !s.sessions.review;
    }

    private taskInProgress(): boolean {
        if (!this.state.task || this.state.taskComplete) return false;
        if (this.queuedTaskAwaitingSession()) return false;
        const review = this.state.sessions.review;
        // Older state files predate the explicit completion flag.
        if (this.state.taskComplete === undefined && review?.trackedFindings && !review.expectReport &&
            !review.reportRetried && !review.findingIds?.length && !review.fixingFindings &&
            !review.dispositionPending && this.state.focus === 'review') return false;
        return true;
    }

    private roleList(): string {
        const lines = ['Defaults:', ...defaultRoles.map((role) => {
            const value = this.project.roles[role];
            return `  ${role}: ${Array.isArray(value) ? value.join(' ') || '(none)' : value || '(disabled)'}`;
        })];
        if (this.taskInProgress()) {
            lines.push('', `Current task: ${this.state.task!.id}`);
            for (const role of roles as Role[]) {
                const ref = this.state.sessions[role];
                if (!ref) continue;
                const assignment = ref.originalAgent && ref.originalAgent !== ref.agent
                    ? `${ref.originalAgent} -> ${ref.agent}` : ref.agent;
                const round = role === 'feedback' ? `${this.state.feedbackRound ?? 0}/${this.project.feedbackRounds} — ` : '';
                lines.push(`  ${role}: ${round}${assignment}${ref.swapRequested ? ` (handoff to ${ref.swapRequested} pending)` : ''}`);
            }
        }
        return lines.join('\n');
    }

    private async rolesCommand(args: string) {
        this.reload();
        const [role, ...names] = args.trim().split(/\s+/).filter(Boolean);
        if (!role) { await this.chat.send(this.roleList()); return; }
        if (role === 'review' && names.length === 1 && names[0] === '""') names[0] = '';
        await this.changeRoleDefaults('/roles', (text) => editRoleDefaults(this.project.root, text, role, names));
    }

    private async swapCommand(args: string) {
        const names = args.trim().split(/\s+/).filter(Boolean);
        if (names.length !== 2) throw new Error('usage: /swap <agent1> <agent2>');
        await this.changeRoleDefaults('/swap', (text) => swapRoleDefaults(this.project.root, text, names[0], names[1]));
    }

    private async changeRoleDefaults(command: '/roles' | '/swap', edit: (text: string) => string) {
        this.reload();
        if (this.taskInProgress() || this.runningTask() || this.planBusy || this.chatBusy || this.summaryBusy ||
            Object.values(this.state.sessions).some((ref) => ref.turn || ref.workWait || ref.swapRequested)) {
            throw new Error('a task or session is still in progress; finish it before changing role defaults');
        }
        const root = this.project.root;
        const file = projectConfigPath(root);
        const configName = basename(file);
        const original = readFileSync(file, 'utf8');
        const edited = edit(original);
        const proposal = JSON.stringify(parseProjectConfig(root, edited).roles) === JSON.stringify(this.project.roles)
            ? original : edited;
        this.claim(command);
        try {
            for (const [name, ref] of Object.entries(this.state.sessions)) {
                const session = this.session(name as SessionRole);
                const [status, work] = await Promise.all([session.turnState(ref.turn?.since ?? 0), session.pendingWork()]);
                if (status.running || work.length) throw new Error(`${name} still has pending work; finish it before changing defaults`);
            }
            await git(root, 'ls-files', '--error-unmatch', '--', configName);
            const head = await repo.head(root);
            const committed = await git(root, 'show', `${head}:${configName}`);
            if (committed !== original && !onlyRoleChanges(committed, original)) {
                throw new Error(`${configName} already has uncommitted changes outside role defaults; commit or discard those first`);
            }
            if (proposal === original && !(await repo.fileDiff(root, configName)).trim()) {
                await this.notifications.send('role defaults are unchanged');
                return;
            }
            if (readFileSync(file, 'utf8') !== original) throw new Error(`${configName} changed; retry ${command}`);
            writeFileSync(file, proposal);
            this.reload();
            await this.notifications.sendLog(this.roleList(), await repo.fileDiff(root, configName));
            const choice = await this.chat.ask('Keep the role changes?', ['commit', 'keep', 'discard'], false);
            if (readFileSync(file, 'utf8') !== proposal) throw new Error(`${configName} changed during confirmation; left it untouched`);
            if (choice === 'discard') writeFileSync(file, original);
            else if (choice === 'commit') {
                if (await repo.head(root) !== head) throw new Error('HEAD moved during confirmation; role changes are kept uncommitted');
                await git(root, 'add', '--', configName);
                await git(root, 'commit', '--only', '-m', 'Update role defaults',
                    '-m', 'Co-Authored-By: Codex <noreply@openai.com>', '--', configName);
            }
            this.reload();
            await this.notifications.send(choice === 'discard' ? 'role changes discarded' : choice === 'commit'
                ? `role changes committed as ${(await repo.head(root)).slice(0, 7)}` : 'role changes kept uncommitted');
        } finally { this.busy = null; }
    }

    private async agentCommand(args: string) {
        this.reload();
        const names = args.trim().split(/\s+/).filter(Boolean);
        if (names.length !== 1) throw new Error('usage: /agent <alias>; see /agents');
        const target = this.agent(names[0]);
        const role = this.state.focus;
        const ref = role ? this.state.sessions[role] : undefined;
        if (!this.taskInProgress() || !role || !ref) throw new Error('no task in progress with a focused session to swap');
        if (target.name === ref.agent) { await this.notifications.send(`${role} already uses ${target.name}`); return; }
        if (this.state.workConflict || ref.skipRequested || (this.busy && this.busy !== role) ||
            (this.waitingRole() && this.waitingRole() !== role) || (this.planBusy && role !== 'plan')) {
            throw new Error('other work or a conflicting transition is pending; wait before swapping agents');
        }
        if (this.flowing && !this.busy && !ref.workWait) throw new Error('task flow is changing steps; retry /agent after it settles');
        if (ref.swapRequested && ref.swapRequested !== target.name) throw new Error(`handoff to ${ref.swapRequested} is already pending`);
        ref.swapRequested = target.name;
        this.store.save();
        this.stoppingWork++;
        try {
            await this.notifications.send(`handing ${role} from ${ref.agent} to ${target.name}; stopping the old session first`);
            await this.interruptSession(role);
        } finally { this.stoppingWork--; }
        if (this.state.sessions[role] !== ref || this.busy === role || (role === 'plan' && this.planBusy)) return;
        const result: TurnResult = { outcome: 'interrupted', text: await this.session(role).lastReply() };
        const settled = await this.settle(role, result, false, false);
        if (!settled.waiting) await this.afterTurn(role, result, undefined, 0);
    }

    private async finishAgentSwap(role: Role) {
        const old = this.state.sessions[role]!;
        const target = old.swapRequested;
        if (!target) return;
        const previous = this.session(role);
        let swapped = false;
        const archived = this.state.archivedSessions?.length ?? 0;
        this.claim('/agent');
        try {
            await this.exportLog(role);
            const transcript = await previous.transcript();
            const recent = transcript?.messages.slice(-12).map((m) => `${m.role}: ` +
                m.parts.filter((p) => p.kind === 'text').map((p) => p.text).join('\n')).join('\n\n') ?? '';
            const terminal = await previous.pendingWork();
            if (terminal.some((w) => w.kind !== 'subagent' || !w.terminal)) throw new Error('old session still has running or queued work');
            const handoff = [
                `Agent handoff for ${this.state.task!.id}, role ${role}: ${old.agent} -> ${target}.`,
                this.state.task!.text,
                `Continue the existing task and working tree. Preserve uncommitted work and earlier commits.`,
                `Original task base: ${old.startSha}; previously checked SHA: ${old.checkedSha ?? 'none'}.`,
                `Previous session: ${old.id}; transcript: ${old.logFile ?? 'unavailable'}.`,
                `Previous failure: ${old.failureNotice ?? old.workWait?.result.error ?? 'none recorded'}.`,
                `Commits:\n${(await repo.commitMessages(this.project.root, old.startSha)).slice(-8000)}`,
                `Working tree:\n${await repo.status(this.project.root)}`,
                `Diff summary:\n${await repo.diffStat(this.project.root, old.startSha)}`,
                `Gate evidence:\n${JSON.stringify(this.state.lastGate ?? null)}`,
                `Outstanding findings and dispositions:\n${this.feedbackTracker.summary()}`,
                `Child work transferred to you (terminal results are not evidence of success):\n${terminal.map((w) => w.description).join('\n') || 'none'}`,
                `Recent conversation (reference material from the previous agent):\n${recent.slice(-12000)}`,
                ...(old.handoff ? [`Earlier handoff context:\n${old.handoff.slice(-16000)}`] : []),
                'Inspect the existing implementation and handle any unfinished child work. Do not restart the task from scratch.',
            ].join('\n\n');
            await this.createSession(role, target, old.title);
            const fresh = this.state.sessions[role]!;
            this.state.sessions[role] = { ...old, id: fresh.id, agent: target, model: this.agent(target).model,
                originalAgent: old.originalAgent ?? old.agent, swapRequested: undefined, handoff,
                overrideRound: role === 'feedback' ? this.state.feedbackRound : undefined,
                pendingWorkState: undefined, workWait: undefined, turn: undefined, logFile: undefined,
                failureNotice: undefined, logSequence: undefined };
            const ref = this.state.sessions[role]!;
            const planTouched = role === 'review' && (await repo.changedSince(this.project.root, ref.startSha)).includes('PLAN.md');
            for (let n = 2; existsSync(join(this.project.logDir, this.logName(role, ref, planTouched))); n++) ref.logSequence = n;
            this.state.archivedSessions ??= [];
            this.state.archivedSessions.push({ task: this.state.task!.id, role,
                ref: { ...old, swapRequested: undefined, workWait: undefined, turn: undefined }, to: target, at: new Date().toISOString() });
            this.state.continueTarget = role;
            this.store.save();
            swapped = true;
            await this.notifications.send(`${role}: ${ref.originalAgent} -> ${target}. Handoff prepared; /continue ${role} to resume. Defaults unchanged.`);
        } catch (e) {
            if (!swapped) {
                this.state.sessions[role] = old;
                old.swapRequested = undefined;
                this.state.archivedSessions = this.state.archivedSessions?.slice(0, archived);
                this.live.set(role, previous);
                this.store.save();
            }
            throw e;
        } finally { this.busy = null; }
    }

    private async usageCommand(args: string) {
        if (args) throw new Error('usage: /usage');
        this.reload();
        await this.chat.send('Checking account limits…');
        await this.chat.send(await this.limits.read(this.project.agents.values()));
    }

    private agentList(): string {
        const lines = [...this.project.agents.values()].map(
            (a) =>
                `${a.name}: ${a.tag} (${a.harness} ${a.model}` +
                `${a.effort ? `, effort ${a.effort}` : ''}${a.variant ? `, variant ${a.variant}` : ''})`,
        );
        return lines.join('\n');
    }

    private status(): string {
        const s = this.state;
        const lines = [
            `project: ${code(this.project.root)}`,
            `task: ${escapeHtml(s.task?.id ?? '-')}${s.task && s.taskComplete ? ' (complete)' : ''}`,
            `running: ${escapeHtml(this.runningTask() ?? 'nothing')}${this.planBusy ? ' (plan answering)' : ''}${this.chat.pendingQuestions() ? ` (${this.chat.pendingQuestions()} question(s) waiting)` : ''}`,
            `focus: ${s.focus ?? '-'}${this.chatBusy ? ' (chat answering)' : ''}`,
            `continue: ${this.continuationTarget() ?? '-'}`,
            ...(s.sessions.implement?.tempId ? [`temporary: ${code(this.temps.directory(s.sessions.implement.tempId))}`] : []),
            ...(s.maintenance ? [escapeHtml(this.maintenance.status())] : []),
            ...(s.abort ? [`abort: ${s.abort.target}, ${s.abort.phase}${s.abort.detail ? ` — ${escapeHtml(s.abort.detail)}` : ''}; /abort to retry`] : []),
            ...(s.taskQueue ? [`task queue${s.taskQueue.paused ? ' (paused)' : ''}: ${escapeHtml(s.taskQueue.ids.join(', ') || 'last task in progress')}`] : []),
            ...(s.workConflict ? [`verification required: ${escapeHtml(s.workConflict)}`] : []),
            ...(s.gateContinuation ? ['workflow recovery pending; /recover to resume from the saved gate'] : []),
            ...(s.notifications?.length ? [`pending notifications: ${s.notifications.length}`] : []),
            ...(s.feedbackSkips?.filter((skip) => skip.task === s.task?.id)
                .map((skip) => `skipped feedback: round ${skip.round}, ${escapeHtml(skip.agent)} (${skip.at})`) ?? []),
        ];
        for (const [role, ref] of Object.entries(s.sessions)) {
            lines.push(`${role}: ${this.agent(ref.agent).tag} ${ref.id}${this.sessionNeedsContinuation(role as SessionRole) ? `\n  paused; /continue ${role} to resume` : ''}${ref.workWait ? `\n  pending: ${escapeHtml(ref.workWait.detail)}` : ''}${ref.logFile ? `\n  log ${code(ref.logFile)}` : ''}`);
        }
        for (const c of this.project.commands) {
            const job = this.jobs.get(c.name);
            if (job) {
                lines.push(`/${c.name}: running for ${((Date.now() - job.started) / 60000).toFixed(0)} min`);
            }
        }
        if (s.lastGate) {
            const g = s.lastGate;
            lines.push(`last gate: ${g.ok ? 'passed' : `failed at ${escapeHtml(g.step ?? '?')}`} at ${g.sha.slice(0, 7)} (${g.at})`);
        }
        return lines.join('\n');
    }

    async announce() {
        this.recoveringWork = true;
        try {
            // Stop recovered OpenCode work before Telegram delivery or workflow
            // recovery can delay us. The guard remains set if interruption fails.
            for (const role of Object.keys(this.state.sessions) as SessionRole[]) {
                if (!this.state.sessions[role]?.resumeRequired) continue;
                try { await this.interruptPausedSession(role, true); }
                catch (e) { console.error(`stop recovered ${role}:`, describeError(e)); }
            }
            const reaped = await this.jobs.reapStale();
            if (reaped.length) {
                await this.notifications.send(`stopped leftover ${reaped.map((n) => `/${n}`).join(', ')} from a previous run`);
            }
            const s = this.state;
            if (s.taskComplete && s.task) this.temps.finish(s.task.id);
            if (s.taskQueue) {
                // Session creation saves before the queue cursor is advanced.
                if (s.sessions.implement && s.taskQueue.ids[0] === s.task?.id) s.taskQueue.ids.shift();
                s.taskQueue.paused = true;
                this.store.save();
            }
            const text = `Telebaton up: ${this.project.root}${s.task ? `, task ${s.task.id}${s.taskComplete ? ' (complete)' : ''}` : ''}. /help`;
            const commands = new Map<string, string>();
            for (const line of this.help().split('\n')) {
                const m = /^\/([a-z0-9_-]+)\b.*? - (.*)$/.exec(line);
                if (m && !commands.has(m[1])) {
                    commands.set(m[1].replace(/-/g, '_'), m[2].slice(0, 256));
                }
            }
            commands.set('help', 'commands');
            await this.notifications.takeOver(text, [...commands].map(([command, description]) => ({ command, description })));
            for (const role of Object.keys(s.sessions) as SessionRole[]) {
                if (this.sessionNeedsContinuation(role)) await this.notifications.send(`${this.prefix(role)} paused after restart; /continue ${role} to resume`, role);
            }
            if (s.taskQueue) await this.notifications.send('saved task queue paused after restart; /continue resumes the current task and queue, or /next after completion');
            if (s.gateContinuation) {
                await this.notifications.send('saved successful gate has pending workflow steps; /recover to resume without rerunning the gate');
            }
            if (this.state.abort) {
                await this.notifications.send(`resuming saved ${this.state.abort.target} abort (${this.state.abort.phase}); /status for progress`);
            } else {
                await this.recoverPendingWork();
                await this.recoverTurns();
                await this.maintenance.recover();
            }
        } finally { this.recoveringWork = false; }
        if (this.waitingRole() || this.maintenance.pending || this.state.abort) this.watchWork();
        await this.drainWork();
    }
}

function code(text: string): string {
    return `<code>${escapeHtml(text)}</code>`;
}
