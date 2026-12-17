const assert = require('node:assert/strict');
const Module = require('module');
const originalLoad = Module._load;
class Modal {
	constructor(app) { this.app = app; this.titleEl = { setText() { } }; this.contentEl = { createEl() { }, empty() { } }; }
	open() { this.onOpen?.(); }
	close() { this.onClose?.(); }
}
class Setting {
	constructor() { }
	addButton(cb) { const b = { setButtonText(t) { this.label = t; return this; }, setWarning() { return this; }, onClick(fn) { this.click = fn; return this; } }; cb(b); buttons.push(b); return this; }
}
let buttons = [];
Module._load = function (name, ...args) { if (name === 'obsidian')
	return { Modal, Setting, Plugin: class {
		}, PluginSettingTab: class {
		}, setIcon() { } }; return originalLoad.call(this, name, ...args); };
// Compile source in memory for mock tests; this is not a substitute for npm run check.
const ts = require('typescript');
const fs = require('node:fs');
require.extensions['.ts'] = (module, filename) => {
	const code = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
		compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2018 }
	}).outputText;
	module._compile(code, filename);
};
const { GraphManager } = require('../src/graphManager.ts');
const { normalizeSettings } = require('../src/settings.ts');
const { requestShuffle } = require('../src/graphActions.ts');
let clock = 0, serial = 0, tasks = new Map();
global.performance = { now: () => clock };
global.window = { setTimeout(fn, delay) { const id = ++serial; tasks.set(id, { fn, at: clock + delay }); return id; }, clearTimeout(id) { tasks.delete(id); }, requestAnimationFrame(fn) { return this.setTimeout(() => fn(clock), 16); }, cancelAnimationFrame(id) { this.clearTimeout(id); }, setInterval() { return ++serial; }, clearInterval() { } };
const tick = ms => { const end = clock + ms; for (;;) {
	const item = [...tasks].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
	if (!item)
		break;
	tasks.delete(item[0]);
	clock = item[1].at;
	item[1].fn();
} clock = end; };
const container = () => ({ querySelector() { return null; }, addEventListener() { }, removeEventListener() { } });
global.activeDocument = { body: { querySelector() { return { createDiv() { return { detach() { } }; }, children: [], detach() { } }; } } };
const graph = (x = 1) => { const nodes = [{ id: 'A', x, y: 2 }, { id: 'B', x: 3, y: 4 }], messages = [], fixed = new Map(); const worker = { postMessage(msg) { messages.push(JSON.parse(JSON.stringify(msg))); if (msg.forceNode) {
		const { id, x, y } = msg.forceNode;
		if (x === null && y === null)
			fixed.delete(id);
		else
			fixed.set(id, { x, y });
	} } }; return { containerEl: container(), getViewType: () => 'graph', renderer: { nodes, worker }, dataEngine: { getOptions: () => ({}), setOptions() { } }, messages, fixed }; };
function env(raw = {}) { clock = 0; tasks.clear(); let leaves = []; let active = null; const plugin = { unloaded: false, shuffleModals: new Map(), settings: normalizeSettings({ automaticallyRestoreNodePositions: false, ...raw }), app: { workspace: { getLeavesOfType: t => leaves.filter(l => l.view.getViewType() === t), getMostRecentLeaf: () => active, iterateAllLeaves: cb => leaves.forEach(cb) }, vault: { getAbstractFileByPath: () => null } }, saveSettings: async () => { } }; const m = new GraphManager(plugin); plugin.graphManager = m; function add(x) { const l = { view: graph(x), async openFile() { this.view = { containerEl: container(), getViewType: () => 'markdown' }; }, async setViewState(state) { this.view = state.type === 'graph' ? graph(999) : { containerEl: container(), getViewType: () => state.type }; } }; leaves.push(l); active = l; return l; } function setup() { let gs = plugin.app.workspace.getLeavesOfType('graph'); m.reconcileLeaves(gs); gs.forEach(l => m.setupLeaf(l)); } return { m, plugin, add, setup, remove(l) { leaves = leaves.filter(x => x !== l); }, activate(l) { active = l; } }; }
const snap = { id: 'id', name: 'historical', createdAt: 1, workspace: null, signature: 'old', data: { nodePositions: [{ id: 'A', x: 101, y: 102 }, { id: 'B', x: 103, y: 104 }], options: {} } };
const pos = l => l.view.renderer.nodes.map(({ id, x, y }) => ({ id, x, y }));
const tests = [];
function test(name, fn) { tests.push([name, fn]); }
test('play/pause uses current coordinates, releases without shuffle', () => { let e = env(), l = e.add(); e.setup(); let before = pos(l); assert.equal(e.m.togglePlayback(l), true); assert.equal(l.view.fixed.size, 2); assert.deepEqual(pos(l), before); e.m.togglePlayback(l); assert.equal(l.view.fixed.size, 0); assert.deepEqual(pos(l), before); assert.deepEqual(l.view.messages.at(-1), { run: true, alpha: 0.12, alphaTarget: 0 }); });
test('paused drag uses last native force coordinates', () => { let e = env(), l = e.add(); e.setup(); e.m.togglePlayback(l); let w = l.view.renderer.worker; w.postMessage({ forceNode: { id: 'A', x: 88, y: 99 } }); w.postMessage({ forceNode: { id: 'A', x: null, y: null } }); assert.deepEqual(l.view.fixed.get('A'), { x: 88, y: 99 }); assert.equal(pos(l)[0].x, 88); });
test('pin stays fixed after play; unpin while paused stays frozen', async () => { let e = env(), l = e.add(); e.setup(); await e.m.pinManager.pinNode('A', l); e.m.togglePlayback(l); e.m.togglePlayback(l); assert.deepEqual([...l.view.fixed.keys()], ['A']); e.m.togglePlayback(l); await e.m.pinManager.unpinNode('A', l); assert.equal(l.view.fixed.size, 2); e.m.togglePlayback(l); assert.equal(l.view.fixed.size, 0); });
test('snapshot restoration releases when playing', () => { let e = env({ snapshots: [snap] }), l = e.add(); e.setup(); assert(e.m.restoreSnapshot('id', l)); assert.deepEqual(pos(l), snap.data.nodePositions); assert.equal(l.view.fixed.size, 2); tick(300); assert.equal(l.view.fixed.size, 0); });
test('snapshot restoration remains frozen when paused', () => { let e = env({ snapshots: [snap] }), l = e.add(); e.setup(); e.m.togglePlayback(l); e.m.restoreSnapshot('id', l); tick(500); assert.equal(l.view.fixed.size, 2); assert.deepEqual(pos(l), snap.data.nodePositions); });
test('automatic migration completes and releases temporary locks', () => { let e = env({ automaticallyRestoreNodePositions: true, nodePositions: snap.data.nodePositions }), l = e.add(); e.setup(); tick(2000); assert.deepEqual(pos(l), snap.data.nodePositions); assert.equal(l.view.fixed.size, 0); assert.equal(tasks.size, 0); });
test('toggle cancels stale restore callbacks', () => { let e = env({ automaticallyRestoreNodePositions: true, nodePositions: snap.data.nodePositions }), l = e.add(); e.setup(); tick(100); e.m.togglePlayback(l); let before = pos(l); tick(2000); assert.deepEqual(pos(l), before); assert.equal(l.view.fixed.size, 2); e.m.togglePlayback(l); assert.equal(l.view.fixed.size, 0); });
test('same-leaf return uses latest positions and paused state with autosave off', async () => { let e = env({ enableAutoSave: false }), l = e.add(); e.setup(); e.m.togglePlayback(l); l.view.renderer.worker.postMessage({ forceNode: { id: 'A', x: 555, y: 666 } }); l.view.renderer.worker.postMessage({ forceNode: { id: 'A', x: null, y: null } }); let before = pos(l); await l.openFile({}); e.setup(); await l.setViewState({ type: 'graph' }); e.setup(); tick(1000); assert.deepEqual(pos(l), before); assert.equal(l.view.fixed.size, 2); });
test('same-leaf return playing uses 0.05 after restore', async () => { let e = env(), l = e.add(); e.setup(); l.view.renderer.nodes[0].x = 555; let before = pos(l); await l.openFile({}); e.setup(); await l.setViewState({ type: 'graph' }); e.setup(); tick(1000); assert.deepEqual(pos(l), before); assert.equal(l.view.fixed.size, 0); assert.equal(l.view.messages.at(-1).alpha, 0.05); });
test('different leaves independent', () => { let e = env(), a = e.add(), b = e.add(); e.setup(); e.m.togglePlayback(a); assert.equal(a.view.fixed.size, 2); assert.equal(b.view.fixed.size, 0); });
test('dispose cancels tasks and restores original worker function', () => { let e = env({ automaticallyRestoreNodePositions: true, nodePositions: snap.data.nodePositions }), l = e.add(); let original = l.view.renderer.worker.postMessage; e.setup(); e.m.dispose(); assert.equal(tasks.size, 0); assert.equal(l.view.renderer.worker.postMessage, original); assert.equal(l.view.fixed.size, 0); });
test('shuffle confirmation: cancel unchanged; confirm respects pause and pins', async () => { let e = env({ enableAutoSave: false }), l = e.add(); e.setup(); await e.m.pinManager.pinNode('A', l); e.m.togglePlayback(l); let before = pos(l); buttons = []; requestShuffle(e.plugin, e.m, l); assert.deepEqual(pos(l), before); buttons[0].click(); assert.deepEqual(pos(l), before); buttons = []; requestShuffle(e.plugin, e.m, l); buttons[1].click(); assert.deepEqual(pos(l)[0], before[0]); assert.notDeepEqual(pos(l)[1], before[1]); assert.equal(l.view.fixed.size, 2); });
test('named historical data survives missing files, deletes and 20+ snapshots', () => { let old = { ...snap, data: { nodePositions: [{ id: 'missing.md', x: 5, y: 6 }], options: {} } }; let e = env({ snapshots: [old] }), l = e.add(); e.setup(); let saved = JSON.stringify(e.plugin.settings.snapshots[0]); e.m.pruneSavedData(); e.m.handleDelete({ path: 'missing.md' }); assert.equal(JSON.stringify(e.plugin.settings.snapshots[0]), saved); for (let i = 0; i < 25; i++) {
	l.view.renderer.nodes[0].x = i + 200;
	e.m.createSnapshot('S' + i, l);
} assert.equal(e.plugin.settings.snapshots.length, 26); });
test('renderer replacement restores previous layout', () => { let e = env(), l = e.add(); e.setup(); e.m.togglePlayback(l); let before = pos(l), old = l.view.renderer.worker; l.view.renderer = graph(999).renderer; e.setup(); tick(1000); assert.deepEqual(pos(l), before); assert.equal(e.m.pinManager.records.get(l).worker, l.view.renderer.worker); assert.notEqual(old, l.view.renderer.worker); });
(async () => { let passed = 0; for (const [name, fn] of tests) {
	try {
		await fn();
		console.log('PASS', name);
		passed++;
	}
	catch (err) {
		console.error('FAIL', name, err);
		process.exitCode = 1;
	}
} console.log(`${passed}/${tests.length} passed`); })();
