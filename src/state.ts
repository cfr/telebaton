import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { PendingWorkState, TurnResult } from './agents/types.ts';
import type { Role, SessionRole } from './config.ts';
import type { PlanItem } from './plan.ts';
import type { Notification } from './notifications.ts';
import type { MaintenanceState } from './maintenance.ts';
import type { TaskCheckpoint } from './abort.ts';
import type { AgentConfig } from './config.ts';
import type { TaskTemp } from './task-temp.ts';

export interface SessionRef {
    tempId?: string;
    agent: string;
    model?: string;
    id: string;
    title: string;
    startSha: string;
    checkedSha?: string;
    logFile?: string;
    reportSha?: string;
    trackedFindings?: boolean;
    reportRetried?: boolean;
    expectReport?: boolean;
    findingIds?: string[];
    verificationPending?: boolean;
    fixBase?: string;
    fixingFindings?: boolean;
    dispositionRetried?: boolean;
    dispositionPending?: boolean;
    pendingWorkState?: PendingWorkState;
    skipRequested?: boolean;
    failureNotice?: string;
    // Recovered OpenCode sessions and explicitly stopped sessions need /continue.
    resumeRequired?: boolean;
    swapRequested?: string;
    originalAgent?: string;
    overrideRound?: number;
    handoff?: string;
    logSequence?: number;
    workWait?: { since: number; result: TurnResult; readOnly: boolean; gateAttempt: number; detail: string };
    // set while a turn runs, so a restart can tell how it ended
    turn?: { since: number; doing: string; gateAttempt?: number };
    // planning commits kept so far; other commits land beside a planning session
    planCommits?: string[];
}

export interface GateRecord {
    ok: boolean;
    step?: string;
    sha: string;
    at: string;
    commands?: string[];
    seconds?: number;
    logFile?: string;
}

export interface State {
    taskTemps?: Record<string, TaskTemp>;
    maintenance?: MaintenanceState;
    taskCheckpoint?: TaskCheckpoint;
    abort?: { target: 'task' | 'maintenance'; task?: string; phase: 'stopping' | 'resetting' | 'discarding'; backupRef?: string; archiveDir?: string; head?: string; detail?: string };
    abortedSessions?: { id: string; agent: AgentConfig; cwd: string; title: string; pendingWorkState?: PendingWorkState }[];
    task?: PlanItem;
    taskComplete?: boolean;
    taskQueue?: { ids: string[]; agent?: string; paused?: boolean; current?: string };
    archivedSessions?: { task: string; role: Role; ref: SessionRef; to: string; at: string }[];
    focus?: Role;
    continueTarget?: SessionRole | 'maintenance';
    sessions: Partial<Record<SessionRole, SessionRef>>;
    lastGate?: GateRecord;
    gateContinuation?: {
        task: string;
        role: 'implement' | 'review';
        session: string;
        gate: GateRecord;
        feedbackRound?: number;
        feedbackSession?: string;
    };
    notifications?: Notification[];
    planTopic?: string;
    // feedback checks run for the current task, and whether the implementer is answering one
    feedbackRound?: number;
    feedbackSkips?: { task: string; agent: string; round: number; at: string; logFile?: string }[];
    feedbackFixing?: boolean;
    // Persist the retry budget across restarts and failed retry turns.
    feedbackReportRetried?: boolean;
    feedbackFindingIds?: string[];
    feedbackFixBase?: string;
    feedbackDispositionRetried?: boolean;
    feedbackDispositionPending?: boolean;
    workConflict?: string;
}

export class Store {
    state: State;
    private file: string;

    constructor(file: string) {
        this.file = file;
        this.state = existsSync(file)
            ? (JSON.parse(readFileSync(file, 'utf8')) as State)
            : { sessions: {} };
    }

    save() {
        mkdirSync(dirname(this.file), { recursive: true });
        const tmp = this.file + '.tmp';
        writeFileSync(tmp, JSON.stringify(this.state, null, 2) + '\n');
        renameSync(tmp, this.file);
    }
}
