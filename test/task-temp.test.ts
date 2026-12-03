import assert from 'node:assert/strict';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Store } from '../src/state.ts';
import { TaskTemps, temporaryEnvironment, temporaryFilesInUse, temporaryPrompt } from '../src/task-temp.ts';

function setup() {
    const dir = mkdtempSync(join(tmpdir(), 'telebaton-temp-test-'));
    const file = join(dir, 'state.json');
    const store = new Store(file);
    const temps = new TaskTemps(store, file);
    return { dir, file, store, temps, close() { rmSync(temps.root, { recursive: true, force: true }); rmSync(dir, { recursive: true, force: true }); } };
}

test('only finished tracked task directories are removed; external files and paused tasks survive', async () => {
    const f = setup();
    try {
        const done = f.temps.allocate('0001-done');
        const paused = f.temps.allocate('0002-paused');
        writeFileSync(join(f.temps.directory(done), 'probe'), 'discard compiled data');
        writeFileSync(join(f.temps.directory(paused), 'evidence'), 'keep for continuation');
        writeFileSync(join(f.dir, 'unowned'), 'keep');
        f.temps.finish('0001-done');
        await f.temps.clean(async () => undefined, () => undefined);
        assert.equal(existsSync(f.temps.directory(done)), false);
        assert.equal(readFileSync(join(f.temps.directory(paused), 'evidence'), 'utf8'), 'keep for continuation');
        assert.equal(readFileSync(join(f.dir, 'unowned'), 'utf8'), 'keep');
        assert.equal(f.store.state.taskTemps![done].cleaned, true);
        assert.equal(f.temps.pending, false);
        assert.deepEqual(await f.temps.clean(async () => { throw new Error('already cleaned'); }), []);
    } finally { f.close(); }
});

test('pending and unknown work retain temp data across restart and cleanup retries without repeated notices', async () => {
    const f = setup();
    try {
        const id = f.temps.allocate('0001-task');
        writeFileSync(join(f.temps.directory(id), 'probe'), 'data');
        f.temps.finish('0001-task');
        const restored = new TaskTemps(new Store(f.file), f.file);
        const first = await restored.clean(async () => 'background job still running', () => undefined);
        assert.equal(first[0].blocker, 'background job still running');
        assert.equal(restored.pending, true);
        assert.equal(existsSync(restored.directory(id)), true);
        assert.deepEqual(await restored.clean(async () => 'background job still running', () => undefined), []);
        await restored.clean(async () => { throw new Error('provider status unknown'); }, () => undefined);
        assert.equal(existsSync(restored.directory(id)), true);
        await restored.clean(async () => undefined, () => undefined);
        assert.equal(existsSync(restored.directory(id)), false);
    } finally { f.close(); }
});

test('live process references block deletion even after the session finishes', async () => {
    const f = setup();
    let fd: number | undefined;
    try {
        const id = f.temps.allocate('0001-task');
        const directory = f.temps.directory(id);
        writeFileSync(join(directory, 'held'), 'open file');
        fd = openSync(join(directory, 'held'), 'r');
        assert.match(temporaryFilesInUse(directory) ?? '', /process/);
        f.temps.finish('0001-task');
        await f.temps.clean(async () => undefined);
        assert.equal(existsSync(directory), true);
        closeSync(fd); fd = undefined;
        await f.temps.clean(async () => undefined, () => undefined);
        assert.equal(existsSync(directory), false);
    } finally { if (fd !== undefined) closeSync(fd); f.close(); }
});

test('symlink replacement cannot delete unrelated data and a resumed task recreates its cleaned directory', async () => {
    const f = setup();
    try {
        const id = f.temps.allocate('0001-task');
        const directory = f.temps.directory(id);
        const external = join(f.dir, 'important');
        writeFileSync(external, 'retain');
        rmSync(directory, { recursive: true });
        symlinkSync(f.dir, directory, 'dir');
        f.temps.finish('0001-task');
        await f.temps.clean(async () => undefined, () => undefined);
        assert.equal(readFileSync(external, 'utf8'), 'retain');
        assert.match(f.store.state.taskTemps![id].blocker ?? '', /replaced/);
        rmSync(directory);
        f.temps.activate(id);
        writeFileSync(join(directory, 'fresh'), 'new data');
        f.temps.finish('0001-task');
        await f.temps.clean(async () => undefined, () => undefined);
        f.temps.activate(id);
        assert.equal(existsSync(directory), true);
        assert.equal(existsSync(join(directory, 'fresh')), false);
        assert.equal(f.store.state.taskTemps![id].finished, false);
    } finally { f.close(); }
});

test('cleanup does not race a task continuation that reactivates its directory during status checks', async () => {
    const f = setup();
    try {
        const id = f.temps.allocate('0001-task');
        f.temps.finish('0001-task');
        await f.temps.clean(async () => { f.temps.activate(id); return undefined; }, () => undefined);
        assert.equal(existsSync(f.temps.directory(id)), true);
        assert.equal(f.store.state.taskTemps![id].cleaned, false);
    } finally { f.close(); }
});

test('temporary instructions and environment point probes and browser profiles at the owned directory', () => {
    const directory = "/tmp/a task's data";
    const env = temporaryEnvironment(directory)!;
    assert.equal(env.TMPDIR, directory);
    assert.equal(env.TMP, directory);
    assert.equal(env.TEMP, directory);
    assert.equal(env.PATH, process.env.PATH);
    const prompt = temporaryPrompt('Review the task', directory);
    assert.match(prompt, /export TMPDIR='/);
    assert.match(prompt, /browser profiles/);
    assert.match(prompt, /Telebaton removes it after the task finishes/);
    assert.equal(temporaryPrompt('Unmanaged chat'), 'Unmanaged chat');
    assert.equal(temporaryEnvironment(), undefined);
});
