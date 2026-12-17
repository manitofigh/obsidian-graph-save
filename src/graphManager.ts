import { TAbstractFile, WorkspaceLeaf, setIcon } from 'obsidian';
import { AppWithInternalPlugins, CustomLeaf, GraphData, GraphInternals, GraphOptions, GraphSnapshot, NodePosition, GraphRenderer, GraphWorker } from './types';
import GraphSavePlugin from './main';
import { showNotice } from './notice';
import { PinManager } from './pinManager';
import { removeGraphActions, PLAY_BUTTON_CLASS } from './graphActions';

interface FindGraphLeafOptions {
	silent?: boolean;
}

interface SaveGraphDataOptions {
	silent?: boolean;
}

interface FlushAutoSaveOptions {
	allowDuringShuffle?: boolean;
}

interface RestoreGraphDataOptions {
	immediate?: boolean;
	navigation?: boolean;
}

export type CreateSnapshotResult = 'created' | 'unchanged' | 'missing-graph';

interface NodeMigration {
	id: string;
	startX: number;
	startY: number;
	targetX: number;
	targetY: number;
	startedAt: number;
	duration: number;
}

interface RestoreRunState {
	lastNodeCount: number;
	stableIterations: number;
	totalIterations: number;
	migrations: Map<string, NodeMigration>;
	completedNodeIds: Set<string>;
	animationFrame: number | null;
	lastAnimationAt: number;
	lastForcedAt: number;
	navigation: boolean;
	startedAt: number;
	nodeObjects?: Map<string, NodePosition>;
}

const RESTORE_TICK_MS = 50;
const RESTORE_STABLE_ITERATIONS = 3;
const RESTORE_MAX_ITERATIONS = 100;
const RESTORE_RELEASE_DELAY_MS = 250;
const MIGRATION_MIN_DURATION_MS = 260;
const MIGRATION_MAX_DURATION_MS = 700;
const MIGRATION_FRAME_THROTTLE_MS = 16;
const MIGRATION_SETTLE_DISTANCE = 1;
const DEFAULT_AUTO_SAVE_INTERVAL_SECONDS = 1;
const SHUFFLE_RELEASE_DELAY_MS = 120;
const SHUFFLE_SIMULATION_MS = 2200;
const SHUFFLE_ALPHA_TARGET = 0.7;
const SHUFFLE_SAVE_DELAYS_MS = [2600, 4200, 6500];

interface RestoreRequest {
	data: GraphData;
	immediate: boolean;
	navigation: boolean;
}

interface NavigationLayout {
	data: GraphData;
	paused: boolean;
}

interface LeafContext {
	view: CustomLeaf['view'];
	container: HTMLElement;
	workspace: string | null;
	paused: boolean;
	renderer: GraphRenderer | null;
	worker: GraphWorker | null;
	seen: Map<string, NodePosition>;
	timers: Set<number>;
	migration: RestoreRunState | null;
	restoreRequest: RestoreRequest | null;
	pendingRestore: RestoreRequest | null;
	lastLayout: GraphData | null;
	departureLayout: GraphData | null;
	pointerUp?: () => void;
	navigationCleanup?: (() => void)[];
}

export class GraphManager {
	private autoSaveInterval: number | null = null;
	private autoSaveInFlight = false;
	private autoSaveLastSignature: string | null = null;
	private autoRestoredLeaves = new WeakSet<CustomLeaf>();
	private restoringLeaves = new WeakSet<CustomLeaf>();
	private restoreRunIds = new WeakMap<CustomLeaf, number>();
	private shuffleRunIds = new WeakMap<CustomLeaf, number>();
	private shuffleSavingLeaves = new WeakSet<CustomLeaf>();
	private leafContexts = new Map<CustomLeaf, LeafContext>();
	private navigationLayouts = new WeakMap<CustomLeaf, Map<string | null, NavigationLayout>>();
	private disposed = false;
	public pinManager: PinManager;

	constructor(private plugin: GraphSavePlugin) {
		this.pinManager = new PinManager(plugin);
	}

	private get app() {
		return this.plugin.app;
	}

	private get settings() {
		return this.plugin.settings;
	}

	getActiveLeaf(): CustomLeaf | null {
		const leaf = this.app.workspace.getMostRecentLeaf();
		return leaf?.view.getViewType() === 'graph' ? leaf as CustomLeaf : null;
	}

	findGraphLeaf(options: FindGraphLeafOptions = {}): CustomLeaf | undefined {
		const activeLeaf = this.getActiveLeaf();
		if (activeLeaf) return activeLeaf;

		const graphLeaves = this.app.workspace.getLeavesOfType('graph');
		if (graphLeaves.length != 1) {
			if (!options.silent) {
				if (graphLeaves.length < 1) {
					showNotice('Graph Save: no graph view open');
				} else {
					showNotice('Graph Save: more than one graph view open');
				}
			}
			return;
		}
		return graphLeaves[0] as CustomLeaf;
	}

	getActiveWorkspaceName(): string | null {
		if (!this.settings.enableWorkspaces) {
			return null;
		}
		const workspaces = (this.app as AppWithInternalPlugins).internalPlugins?.getPluginById('workspaces');

		return workspaces?.instance.activeWorkspace || null;
	}

	getGraphData(): GraphData {
		const workspaceName = this.getActiveWorkspaceName();
		if (workspaceName && this.settings.workspacesGraphData[workspaceName]) {
			return this.settings.workspacesGraphData[workspaceName];
		}
		return {
			nodePositions: this.settings.nodePositions,
			options: this.settings.globalOptions || {}
		};
	}

	saveGraphData(graphLeaf?: CustomLeaf, options: SaveGraphDataOptions = {}): boolean {
		if (graphLeaf === undefined) {
			graphLeaf = this.findGraphLeaf({ silent: options.silent });
		}
		if (!graphLeaf) return false;

		const wName = this.getActiveWorkspaceName();
		const graphData = this.readGraphData(graphLeaf);
		if (!graphData) return false;

		if (wName) {
			this.settings.workspacesGraphData[wName] = graphData;
			this.markAutoSaveClean(graphLeaf);
			return true;
		}

		this.settings.nodePositions = graphData.nodePositions;
		this.settings.globalOptions = graphData.options;
		this.markAutoSaveClean(graphLeaf);

		return true;
	}

	createSnapshot(name: string, graphLeaf?: CustomLeaf): CreateSnapshotResult {
		if (graphLeaf === undefined) {
			graphLeaf = this.findGraphLeaf({ silent: true });
		}
		if (!graphLeaf) return 'missing-graph';

		const data = this.readGraphData(graphLeaf);
		if (!data) return 'missing-graph';

		const workspace = this.getActiveWorkspaceName();
		const signature = this.getGraphDataSignature(data, workspace);
		const latest = this.getSnapshots()[0];
		if (latest?.signature === signature) {
			return 'unchanged';
		}

		this.settings.snapshots.unshift({
			id: this.createSnapshotId(),
			name: name.trim() || this.createDefaultSnapshotName(),
			createdAt: Date.now(),
			workspace,
			signature,
			data,
		});

		return 'created';
	}

	getSnapshots(): GraphSnapshot[] {
		const workspace = this.getActiveWorkspaceName();
		return this.settings.snapshots
			.filter((snapshot) => snapshot.workspace === workspace)
			.sort((a, b) => b.createdAt - a.createdAt);
	}

	restoreSnapshot(id: string, graphLeaf?: CustomLeaf): boolean {
		const snapshot = this.settings.snapshots.find((item) => item.id === id);
		if (!snapshot) return false;

		return this.restoreGraphData(snapshot.data, graphLeaf, { immediate: true });
	}

	renameSnapshot(id: string, name: string): boolean {
		const snapshot = this.settings.snapshots.find((item) => item.id === id);
		const nextName = name.trim();
		if (!snapshot || !nextName) return false;

		snapshot.name = nextName;
		return true;
	}

	deleteSnapshot(id: string): boolean {
		const nextSnapshots = this.settings.snapshots.filter((snapshot) => snapshot.id !== id);
		if (nextSnapshots.length === this.settings.snapshots.length) return false;

		this.settings.snapshots = nextSnapshots;
		return true;
	}

	private getNavigationLayout(leaf: CustomLeaf, workspace: string | null) { return this.navigationLayouts.get(leaf)?.get(workspace) || null; }

	private rememberNavigationLayout(leaf: CustomLeaf, ctx: LeafContext, layout: GraphData | null) {
		if (!layout?.nodePositions?.length)
			return;
		let cache = this.navigationLayouts.get(leaf);
		if (!cache) {
			cache = new Map();
			this.navigationLayouts.set(leaf, cache);
		}
		cache.set(ctx.workspace, { data: layout, paused: ctx.paused });
	}

	private captureLeafLayout(leaf: CustomLeaf, ctx: LeafContext): GraphData | null {
		if (ctx.departureLayout)
			return ctx.departureLayout;
		// Never cache the random start or an intermediate frame of a restore. If
		// navigation interrupts a restore, keep its intended destination instead.
		const request = ctx.restoreRequest || ctx.pendingRestore;
		if (request?.data?.nodePositions?.length) {
			return { nodePositions: request.data.nodePositions.filter(n => this.isFinitePosition(n)).map(n => ({ id: n.id, x: n.x, y: n.y })), options: {} };
		}
		if (leaf.view === ctx.view && leaf.view?.getViewType?.() === 'graph' && ctx.renderer && leaf.view.renderer === ctx.renderer && ctx.renderer.worker === ctx.worker) {
			const record = this.pinManager.records.get(leaf);
			const nodes = ctx.renderer.nodes.filter(n => this.isFinitePosition(n)).map(n => {
				const drag = record?.dragPositions.get(n.id), pos = drag || n;
				return { id: n.id, x: pos.x, y: pos.y };
			});
			if (nodes.length)
				ctx.lastLayout = { nodePositions: nodes, options: {} };
		}
		return ctx.lastLayout;
	}

	private installNavigationHooks(leaf: CustomLeaf, ctx: LeafContext) {
		ctx.navigationCleanup = [];
		const manager = this;
		function hook<K extends 'openFile' | 'setViewState'>(name: K, shouldCapture: (args: Parameters<WorkspaceLeaf[K]>) => boolean) {
			const original = leaf[name] as (...args: Parameters<WorkspaceLeaf[K]>) => Promise<void>;
			if (typeof original !== 'function') return;
			const own = Object.prototype.hasOwnProperty.call(leaf, name);
			const wrapped = function (this: CustomLeaf, ...args: Parameters<WorkspaceLeaf[K]>): Promise<void> {
				const leaving = this === leaf && !manager.disposed && manager.leafContexts.get(leaf) === ctx && leaf.view === ctx.view && shouldCapture(args);
				if (leaving && !ctx.departureLayout) {
					try {
						ctx.departureLayout = manager.captureLeafLayout(leaf, ctx);
						manager.rememberNavigationLayout(leaf, ctx, ctx.departureLayout);
					} catch (error) {
						console.debug('Graph Save: could not capture graph before navigation', error);
					}
				}
				const clearIfStillGraph = () => {
					if (leaving && manager.leafContexts.get(leaf) === ctx && leaf.view === ctx.view && leaf.view.getViewType() === 'graph')
						ctx.departureLayout = null;
				};
				let result: Promise<void>;
				try {
					result = original.apply(this, args);
				}
				catch (error) {
					clearIfStillGraph();
					throw error;
				}
				void Promise.resolve(result).then(clearIfStillGraph, clearIfStillGraph);
				return result;
			};
			try {
				leaf[name] = wrapped as CustomLeaf[K];
				ctx.navigationCleanup.push(() => {
					if (leaf[name] !== wrapped)
						return;
					if (own)
						leaf[name] = original as CustomLeaf[K];
					else
						delete leaf[name];
				});
			}
			catch (error) {
				console.debug('Graph Save: navigation hook unavailable', name, error);
			}
		}
		hook('openFile', () => true);
		hook('setViewState', ([state]) => typeof state?.type === 'string' && state.type !== 'graph');
	}

	private removeNavigationHooks(leaf: CustomLeaf, ctx: LeafContext) {
		for (const cleanup of ctx.navigationCleanup || [])
			cleanup();
		ctx.navigationCleanup = [];
	}

	ensureLeaf(leaf: CustomLeaf): LeafContext | null {
		if (this.disposed || !leaf?.view?.containerEl || leaf.view.getViewType?.() !== 'graph')
			return null;
		const view = leaf.view, container = view.containerEl, workspace = this.getActiveWorkspaceName();
		let ctx = this.leafContexts.get(leaf);
		if (ctx && (ctx.view !== view || ctx.container !== container || ctx.workspace !== workspace)) {
			this.detachLeaf(leaf);
			ctx = null;
		}
		if (!ctx) {
			const cached = this.getNavigationLayout(leaf, workspace);
			ctx = {
				view, container, workspace,
				paused: cached?.paused ?? false,
				renderer: null, worker: null,
				seen: new Map(), timers: new Set(), migration: null,
				restoreRequest: null,
				pendingRestore: cached ? { data: cached.data, immediate: false, navigation: true } : null,
				lastLayout: cached?.data || null,
				departureLayout: null,
			};
			ctx.pointerUp = () => {
				if (this.disposed) return;
				this.captureLeafLayout(leaf, ctx);
				if (this.settings.enableAutoSave) void this.flushAutoSaveNow();
			};
			container.addEventListener('pointerup', ctx.pointerUp);
			this.leafContexts.set(leaf, ctx);
			this.installNavigationHooks(leaf, ctx);
		}
		const internals = this.getGraphInternals(leaf), renderer = internals?.renderer || null, worker = renderer?.worker || null;
		if (ctx.renderer !== renderer || ctx.worker !== worker) {
			// When Obsidian rebuilds the worker without changing the leaf, restore the
			// previous live positions, rather than trusting the new random coordinates.
			const previous = ctx.departureLayout || ctx.lastLayout;
			const pending = ctx.restoreRequest || ctx.pendingRestore || (ctx.renderer && previous ? { data: previous, immediate: false, navigation: true } : null);
			this.cancelJobs(leaf, ctx);
			this.pinManager.unpatchWorker(leaf);
			ctx.renderer = renderer;
			ctx.worker = worker;
			ctx.seen.clear();
			ctx.pendingRestore = pending;
			ctx.departureLayout = null;
		}
		if (worker && !this.pinManager.patchWorker(leaf))
			return ctx;
		return ctx;
	}

	setupLeaf(leaf: CustomLeaf) {
		const ctx = this.ensureLeaf(leaf);
		if (!ctx)
			return;
		if (!ctx.worker || !this.pinManager.records.has(leaf))
			return;
		this.syncLeafNodes(leaf, ctx);
		if (ctx.pendingRestore) {
			const req = ctx.pendingRestore;
			if (req.immediate && !ctx.renderer?.nodes.length)
				return;
			ctx.pendingRestore = null;
			if (!this.restoreGraphData(req.data, leaf, { immediate: req.immediate, navigation: req.navigation }))
				this.applyPlayback(leaf, ctx);
		}
		else
			this.queueAutoRestore(leaf);
		if (!this.restoringLeaves.has(leaf) && !ctx.pendingRestore)
			this.captureLeafLayout(leaf, ctx);
	}

	updatePlaybackButton(leaf: CustomLeaf) {
		const button = leaf.view?.containerEl?.querySelector<HTMLElement>(`.${PLAY_BUTTON_CLASS}`), ctx = this.leafContexts.get(leaf);
		if (!button)
			return;
		const paused = !!ctx?.paused, label = paused ? 'Graph Save: resume force simulation' : 'Graph Save: pause force simulation';
		if (button.getAttribute('aria-label') !== label) {
			setIcon(button, paused ? 'play' : 'pause');
			button.setAttribute('aria-label', label);
			button.setAttribute('title', label);
		}
		button.setAttribute('aria-pressed', String(paused));
	}
	// Use a tracked timeout tied to the same view, renderer and worker.

	private leafTimeout(leaf: CustomLeaf, ctx: LeafContext, callback: () => void, delay: number) {
		const id = window.setTimeout(() => {
			ctx.timers.delete(id);
			if (this.isCurrentLeaf(leaf, ctx)) callback();
		}, delay);
		ctx.timers.add(id);
		return id;
	}

	private isCurrentLeaf(leaf: CustomLeaf, ctx: LeafContext) {
		return !this.disposed && this.leafContexts.get(leaf) === ctx && leaf.view === ctx.view && leaf.view.renderer === ctx.renderer && ctx.renderer?.worker === ctx.worker && this.app.workspace.getLeavesOfType('graph').includes(leaf);
	}

	private cancelJobs(leaf: CustomLeaf, ctx = this.leafContexts.get(leaf)) {
		this.restoreRunIds.set(leaf, (this.restoreRunIds.get(leaf) || 0) + 1);
		this.shuffleRunIds.set(leaf, (this.shuffleRunIds.get(leaf) || 0) + 1);
		this.restoringLeaves.delete(leaf);
		this.shuffleSavingLeaves.delete(leaf);
		if (!ctx)
			return;
		for (const timer of ctx.timers)
			window.clearTimeout(timer);
		ctx.timers.clear();
		if (ctx.migration) {
			this.cancelMigrationFrame(ctx.migration);
			ctx.migration.migrations.clear();
			ctx.migration = null;
		}
		ctx.restoreRequest = null;
		ctx.pendingRestore = null;
	}

	private detachLeaf(leaf: CustomLeaf, remember = true) {
		const ctx = this.leafContexts.get(leaf);
		if (!ctx)
			return;
		if (remember && !this.disposed)
			this.rememberNavigationLayout(leaf, ctx, this.captureLeafLayout(leaf, ctx));
		this.removeNavigationHooks(leaf, ctx);
		this.cancelJobs(leaf, ctx);
		this.pinManager.unpatchWorker(leaf);
		ctx.container.removeEventListener('pointerup', ctx.pointerUp);
		removeGraphActions(leaf, ctx.container);
		this.autoRestoredLeaves.delete(leaf);
		this.leafContexts.delete(leaf);
		this.plugin.shuffleModals.get(leaf)?.close();
	}

	reconcileLeaves(leaves: CustomLeaf[]) {
		const open = new Set(leaves), workspace = this.app.workspace;
		// A leaf holding a note is still part of the workspace. A genuinely closed
		// leaf should start afresh. WeakMap avoids retaining closed tabs in memory.
		let all: Set<WorkspaceLeaf> | null = null;
		if (typeof workspace.iterateAllLeaves === 'function') {
			all = new Set();
			workspace.iterateAllLeaves(leaf => all.add(leaf));
		}
		for (const leaf of [...this.leafContexts.keys()])
			if (!open.has(leaf)) {
				const remains = !all || all.has(leaf);
				this.detachLeaf(leaf, remains);
				if (!remains)
					this.navigationLayouts.delete(leaf);
			}
	}

	dispose() {
		this.stopAutoSave();
		this.disposed = true;
		for (const leaf of [...this.leafContexts.keys()])
			this.detachLeaf(leaf);
		this.navigationLayouts = new WeakMap();
	}

	private syncLeafNodes(leaf: CustomLeaf, ctx: LeafContext) {
		const pins = this.pinManager, record = pins.records.get(leaf);
		if (!record)
			return;
		const now = new Map(record.renderer.nodes.map(node => [node.id, node]));
		let newlyForced = 0;
		for (const [id, node] of now) {
			if (!this.isFinitePosition(node))
				continue;
			const isNew = ctx.seen.get(id) !== node;
			if (ctx.paused && !pins.isLocked(leaf, id)) {
				pins.lockNode(leaf, id);
				if (pins.forcePosition(leaf, node))
					newlyForced++;
			}
			else if ((ctx.paused || pins.isPinned(id)) && (isNew || !record.forced.has(id))) {
				if (pins.forcePosition(leaf, node))
					newlyForced++;
			}
		}
		// Keep tracking temporarily hidden nodes so they can be released if they reappear.
		ctx.seen = now;
		const released = pins.releaseUnpinned(leaf);
		if (newlyForced || released)
			pins.warm(leaf);
	}

	private freezeCurrent(leaf: CustomLeaf) {
		const pins = this.pinManager, record = pins.records.get(leaf);
		if (!record)
			return 0;
		const nodes = record.renderer.nodes.filter(n => this.isFinitePosition(n));
		pins.lockNodes(leaf, nodes.map(n => n.id));
		let count = 0;
		for (const node of nodes)
			if (pins.forcePosition(leaf, node))
				count++;
		return count;
	}

	private applyPlayback(leaf: CustomLeaf, ctx: LeafContext, alpha = 0.12) {
		const pins = this.pinManager, record = pins.records.get(leaf);
		if (!record)
			return;
		if (ctx.paused) {
			if (this.freezeCurrent(leaf))
				pins.warm(leaf);
		}
		else {
			pins.unlockNodes(leaf);
			// Never randomize/reinitialize coordinates. Unlock only nodes forced by this plugin.
			pins.releaseUnpinned(leaf);
			if (record.renderer.nodes.length)
				pins.warm(leaf, alpha, 0);
		}
		this.updatePlaybackButton(leaf);
	}

	togglePlayback(leaf: CustomLeaf) {
		if (this.disposed)
			return false;
		const ctx = this.ensureLeaf(leaf);
		if (!ctx?.worker || !this.pinManager.records.has(leaf))
			return false;
		// An explicit playback click supersedes an in-progress restore or shuffle.
		this.cancelJobs(leaf, ctx);
		this.autoRestoredLeaves.add(leaf);
		ctx.paused = !ctx.paused;
		this.applyPlayback(leaf, ctx);
		this.captureLeafLayout(leaf, ctx);
		return true;
	}

	shuffleLayout(leaf?: CustomLeaf) {
		if (leaf === void 0)
			leaf = this.findGraphLeaf({ silent: true });
		const ctx = leaf && this.ensureLeaf(leaf), internals = leaf && this.getGraphInternals(leaf);
		if (!ctx || !internals || !this.pinManager.records.has(leaf))
			return false;
		this.autoRestoredLeaves.add(leaf);
		this.cancelJobs(leaf, ctx);
		const id = this.shuffleRunIds.get(leaf)!;
		if (this.settings.enableAutoSave)
			this.shuffleSavingLeaves.add(leaf);
		this.shuffleNodes(leaf, internals, id);
		this.schedulePostShuffleSaves(leaf, id);
		return true;
	}

	private queueAutoRestore(leaf: CustomLeaf) {
		if (this.disposed || !this.settings.automaticallyRestoreNodePositions || this.autoRestoredLeaves.has(leaf))
			return;
		const ctx = this.leafContexts.get(leaf), internals = this.getGraphInternals(leaf);
		if (!ctx?.worker || !internals || !this.pinManager.records.has(leaf))
			return;
		const data = this.getGraphData();
		this.autoRestoredLeaves.add(leaf);
		if (!data.nodePositions?.length)
			return;
		const options = this.getInitialGraphOptions(data);
		internals.dataEngine.setOptions({ ...options, 'collapse-filter': false });
		if (!this.restoreGraphData(data, leaf))
			this.autoRestoredLeaves.delete(leaf);
	}

	private getInitialGraphOptions(data: GraphData) { return Object.keys(data.options || {}).includes('search') ? data.options : {}; }

	private restoreGraphData(data: GraphData, leaf?: CustomLeaf, opts: RestoreGraphDataOptions = {}) {
		if (leaf === void 0)
			leaf = this.findGraphLeaf();
		if (!leaf || this.disposed || !data.nodePositions?.length)
			return false;
		const ctx = this.ensureLeaf(leaf), internals = this.getGraphInternals(leaf);
		if (!ctx?.worker || !internals || !this.pinManager.records.has(leaf))
			return false;
		const positions = new Map(data.nodePositions.filter(n => this.isFinitePosition(n)).map(n => [n.id, n]));
		if (!positions.size)
			return false;
		if (opts.immediate && !internals.renderer.nodes.some(node => positions.has(node.id)))
			return false;
		this.cancelJobs(leaf, ctx);
		this.autoRestoredLeaves.add(leaf);
		this.restoringLeaves.add(leaf);
		ctx.restoreRequest = { data, immediate: !!opts.immediate, navigation: !!opts.navigation };
		// Keep existing temporary locks until the new restore owns them, instead of unpinning
		// and letting the worker move the graph between two successive restores.
		if (ctx.paused)
			this.freezeCurrent(leaf);
		const run = this.restoreRunIds.get(leaf)!;
		if (opts.immediate)
			return this.restoreGraphDataImmediately(data, leaf, positions);
		const state: RestoreRunState = { lastNodeCount: -1, stableIterations: 0, totalIterations: 0, migrations: new Map(), completedNodeIds: new Set(), animationFrame: null, lastAnimationAt: 0, lastForcedAt: -Infinity, navigation: !!opts.navigation, startedAt: performance.now() };
		ctx.migration = state;
		this.runIncrementalRestore(leaf, positions, run, state);
		return true;
	}

	private restoreGraphDataImmediately(data: GraphData, leaf: CustomLeaf, positions: Map<string, NodePosition>) {
		const ctx = this.leafContexts.get(leaf), internals = this.getGraphInternals(leaf), run = this.restoreRunIds.get(leaf)!;
		if (!ctx || !internals)
			return false;
		for (const node of internals.renderer.nodes) {
			const target = positions.get(node.id);
			if (target)
				this.forceNode(leaf, target);
		}
		this.pinManager.warm(leaf);
		this.saveRestoredGraphData(data, leaf, positions);
		// Let at least a few worker ticks consume the forced coordinates before releasing them.
		this.leafTimeout(leaf, ctx, () => { if (this.restoreRunIds.get(leaf) === run)
			this.completeRestore(leaf, ctx); }, RESTORE_RELEASE_DELAY_MS);
		return true;
	}

	private runIncrementalRestore(leaf: CustomLeaf, positions: Map<string, NodePosition>, run: number, state: RestoreRunState): void {
		const ctx = this.leafContexts.get(leaf);
		if (!ctx || !this.isCurrentLeaf(leaf, ctx) || this.restoreRunIds.get(leaf) !== run)
			return;
		const internals = this.getGraphInternals(leaf);
		if (!internals)
			return;
		this.startVisibleNodeMigrations(leaf, positions, run, state);
		const count = internals.renderer.nodes.length, stable = count === state.lastNodeCount ? state.stableIterations + 1 : 0;
		// On history return, wait for the previous visible nodes to arrive, subject
		// to the existing bounded retry window (filters/deletions may hide some).
		const ready = !state.navigation || (performance.now() - state.startedAt >= 350 && [...positions.keys()].every(id => state.completedNodeIds.has(id)));
		if ((ready && !this.isObsidianGraphSearchLoading(leaf) && count > 0 && stable >= RESTORE_STABLE_ITERATIONS) || state.totalIterations >= RESTORE_MAX_ITERATIONS) {
			this.finishRestore(leaf, positions, run, state);
			return;
		}
		state.lastNodeCount = count;
		state.stableIterations = stable;
		state.totalIterations++;
		this.leafTimeout(leaf, ctx, () => this.runIncrementalRestore(leaf, positions, run, state), RESTORE_TICK_MS);
	}

	private finishRestore(leaf: CustomLeaf, positions: Map<string, NodePosition>, run: number, state: RestoreRunState): void {
		const ctx = this.leafContexts.get(leaf);
		if (!ctx || !this.isCurrentLeaf(leaf, ctx) || this.restoreRunIds.get(leaf) !== run)
			return;
		this.startVisibleNodeMigrations(leaf, positions, run, state);
		this.leafTimeout(leaf, ctx, () => {
			if (this.restoreRunIds.get(leaf) !== run)
				return;
			// Detect nodes arriving during the final hold, not only during the initial polling.
			this.startVisibleNodeMigrations(leaf, positions, run, state);
			if (state.migrations.size || performance.now() - state.lastForcedAt < 100) {
				this.finishRestore(leaf, positions, run, state);
				return;
			}
			this.completeRestore(leaf, ctx);
		}, RESTORE_RELEASE_DELAY_MS);
	}

	private completeRestore(leaf: CustomLeaf, ctx: LeafContext) {
		if (!this.isCurrentLeaf(leaf, ctx))
			return;
		if (ctx.migration) {
			this.cancelMigrationFrame(ctx.migration);
			ctx.migration = null;
		}
		const navigation = !!ctx.restoreRequest?.navigation;
		ctx.restoreRequest = null;
		this.restoringLeaves.delete(leaf);
		this.applyPlayback(leaf, ctx, navigation ? 0.05 : 0.12);
		this.markAutoSaveClean(leaf);
		this.captureLeafLayout(leaf, ctx);
	}

	private startVisibleNodeMigrations(leaf: CustomLeaf, positions: Map<string, NodePosition>, run: number, state: RestoreRunState): void {
		const internals = this.getGraphInternals(leaf);
		if (!internals)
			return;
		let started = false;
		for (const node of internals.renderer.nodes) {
			const target = positions.get(node.id);
			if (!target || state.migrations.has(node.id))
				continue;
			if (state.completedNodeIds.has(node.id)) {
				if (!state.navigation || state.nodeObjects?.get(node.id) === node)
					continue;
				state.completedNodeIds.delete(node.id);
			}
			if (state.navigation) {
				if (!state.nodeObjects)
					state.nodeObjects = new Map();
				state.nodeObjects.set(node.id, node);
			}
			started = true;
			const x = Number.isFinite(node.x) ? node.x : target.x, y = Number.isFinite(node.y) ? node.y : target.y;
			const distance = Math.hypot(target.x - x, target.y - y);
			state.lastForcedAt = performance.now();
			// History navigation should look like returning to the same graph, not
			// replaying a migration animation from the worker's randomized positions.
			if (state.navigation || distance <= MIGRATION_SETTLE_DISTANCE) {
				this.forceNode(leaf, target);
				state.completedNodeIds.add(node.id);
				continue;
			}
			this.forceNode(leaf, { id: node.id, x, y });
			state.migrations.set(node.id, { id: node.id, startX: x, startY: y, targetX: target.x, targetY: target.y, startedAt: performance.now(), duration: this.getMigrationDuration(distance) });
		}
		if (started)
			this.pinManager.warm(leaf);
		this.scheduleMigrationFrame(leaf, run, state);
	}

	private scheduleMigrationFrame(leaf: CustomLeaf, run: number, state: RestoreRunState): void {
		const ctx = this.leafContexts.get(leaf);
		if (!ctx || !state.migrations.size || state.animationFrame !== null)
			return;
		state.animationFrame = window.requestAnimationFrame(now => {
			state.animationFrame = null;
			if (this.isCurrentLeaf(leaf, ctx) && this.restoreRunIds.get(leaf) === run) this.animateMigrations(leaf, run, state, now);
		});
	}

	private animateMigrations(leaf: CustomLeaf, run: number, state: RestoreRunState, now: number): void {
		if (this.restoreRunIds.get(leaf) !== run || !this.getGraphInternals(leaf)) {
			this.cancelMigrationFrame(state);
			return;
		}
		if (state.lastAnimationAt > 0 && now - state.lastAnimationAt < MIGRATION_FRAME_THROTTLE_MS) {
			this.scheduleMigrationFrame(leaf, run, state);
			return;
		}
		state.lastAnimationAt = now;
		for (const [id, move] of state.migrations) {
			const progress = Math.min(1, Math.max(0, (now - move.startedAt) / move.duration)), eased = this.easeOutCubic(progress);
			this.forceNode(leaf, { id, x: move.startX + (move.targetX - move.startX) * eased, y: move.startY + (move.targetY - move.startY) * eased });
			state.lastForcedAt = now;
			if (progress >= 1) {
				this.forceNode(leaf, { id, x: move.targetX, y: move.targetY });
				state.migrations.delete(id);
				state.completedNodeIds.add(id);
			}
		}
		this.scheduleMigrationFrame(leaf, run, state);
	}

	private forceNode(leaf: CustomLeaf, pos: NodePosition) { this.pinManager.lockNode(leaf, pos.id); this.pinManager.forcePosition(leaf, pos, true); }

	private saveRestoredGraphData(data: GraphData, leaf: CustomLeaf, positions: Map<string, NodePosition>) {
		const internals = this.getGraphInternals(leaf);
		if (!internals)
			return;
		const visible = internals.renderer.nodes.map(node => { const target = positions.get(node.id); return target ? { id: node.id, x: target.x, y: target.y } : { id: node.id, x: node.x, y: node.y }; });
		const next = { nodePositions: this.mergeNodePositions(this.getGraphData().nodePositions, visible), options: this.settings.enableSaveOptions ? data.options : {} };
		const workspace = this.getActiveWorkspaceName();
		if (workspace)
			this.settings.workspacesGraphData[workspace] = next;
		else {
			this.settings.nodePositions = next.nodePositions;
			this.settings.globalOptions = next.options;
		}
	}

	private shuffleNodes(leaf: CustomLeaf, internals: GraphInternals, run: number) {
		const ctx = this.leafContexts.get(leaf), pins = this.pinManager, nodes = internals.renderer.nodes.filter(n => this.isFinitePosition(n));
		if (!ctx || !nodes.length)
			return;
		const center = this.getNodeCenter(nodes), radius = Math.max(700, Math.min(5000, Math.sqrt(nodes.length) * 130));
		for (const node of nodes) {
			if (pins.isPinned(node.id))
				continue;
			const angle = Math.random() * Math.PI * 2, length = radius * (.35 + Math.sqrt(Math.random()) * .65);
			this.forceNode(leaf, { id: node.id, x: center.x + Math.cos(angle) * length, y: center.y + Math.sin(angle) * length });
		}
		if (ctx.paused) {
			this.applyPlayback(leaf, ctx);
			return;
		}
		pins.warm(leaf, 1, SHUFFLE_ALPHA_TARGET);
		this.leafTimeout(leaf, ctx, () => {
			if (this.shuffleRunIds.get(leaf) !== run)
				return;
			pins.unlockNodes(leaf);
			pins.releaseUnpinned(leaf);
			pins.warm(leaf, 1, SHUFFLE_ALPHA_TARGET);
		}, SHUFFLE_RELEASE_DELAY_MS);
		this.leafTimeout(leaf, ctx, () => { if (this.shuffleRunIds.get(leaf) === run)
			pins.raw(leaf, { run: true, alphaTarget: 0 }); }, SHUFFLE_SIMULATION_MS);
	}

	private schedulePostShuffleSaves(leaf: CustomLeaf, run: number) {
		const ctx = this.leafContexts.get(leaf);
		if (!ctx || !this.settings.enableAutoSave)
			return;
		SHUFFLE_SAVE_DELAYS_MS.forEach((delay, index) => this.leafTimeout(leaf, ctx, () => {
			if (this.shuffleRunIds.get(leaf) !== run)
				return;
			if (index === SHUFFLE_SAVE_DELAYS_MS.length - 1)
				this.shuffleSavingLeaves.delete(leaf);
			// Existing data schema has one automatic layout per workspace; do not let an
			// inactive graph's delayed shuffle saves overwrite the currently selected graph.
			if (this.settings.enableAutoSave && this.findGraphLeaf({ silent: true }) === leaf)
				this.flushAutoSaveNow(leaf, { allowDuringShuffle: true });
		}, delay));
	}

	private getNodeCenter(nodes: NodePosition[]): { x: number; y: number } {
		const sum = nodes.reduce((total, node) => ({
			x: total.x + node.x,
			y: total.y + node.y,
		}), { x: 0, y: 0 });

		return {
			x: sum.x / nodes.length,
			y: sum.y / nodes.length,
		};
	}

	private cancelMigrationFrame(state: RestoreRunState) {
		if (state.animationFrame !== null) {
			window.cancelAnimationFrame(state.animationFrame);
			state.animationFrame = null;
		}
	}

	private isFinitePosition(node: NodePosition): boolean {
		return Number.isFinite(node.x) && Number.isFinite(node.y);
	}

	private getMigrationDuration(distance: number): number {
		return Math.max(
			MIGRATION_MIN_DURATION_MS,
			Math.min(MIGRATION_MAX_DURATION_MS, MIGRATION_MIN_DURATION_MS + distance * 0.35),
		);
	}

	private easeOutCubic(progress: number): number {
		const inverse = 1 - progress;
		return 1 - inverse * inverse * inverse;
	}

	pruneSavedData() {
		let changed = false;
		const prune = (nodes: NodePosition[]) => nodes.filter((node) => this.shouldKeepSavedNode(node.id));
		const setNodes = (data: GraphData) => {
			const nextNodes = prune(data.nodePositions);
			if (nextNodes.length !== data.nodePositions.length) changed = true;
			data.nodePositions = nextNodes;
		};

		const nextGlobalNodes = prune(this.settings.nodePositions);
		if (nextGlobalNodes.length !== this.settings.nodePositions.length) changed = true;
		this.settings.nodePositions = nextGlobalNodes;

		Object.keys(this.settings.workspacesGraphData).forEach((name) => setNodes(this.settings.workspacesGraphData[name]));

		if (this.settings.enableWorkspaces) {
			const workspaces = (this.app as AppWithInternalPlugins).internalPlugins?.getPluginById('workspaces');
			const workspaceNames = workspaces?.instance.workspaces
				? Object.keys(workspaces.instance.workspaces)
				: null;

			if (workspaceNames) {
				Object.keys(this.settings.workspacesGraphData).forEach(name => {
					if (workspaceNames.includes(name)) return;
					delete this.settings.workspacesGraphData[name];
					changed = true;
				});
			}
		}

		if (changed) void this.plugin.saveSettings();
	}

	startAutoSave() {
		this.stopAutoSave();
		const graphLeaf = this.findGraphLeaf({ silent: true });
		this.autoSaveLastSignature = graphLeaf ? this.getLeafSignature(graphLeaf) : null;
		const intervalMs = this.getAutoSaveIntervalMs();

		this.autoSaveInterval = window.setInterval(() => {
			void this.flushAutoSaveNow();
		}, intervalMs);
	}

	stopAutoSave() {
		if (this.autoSaveInterval !== null) {
			window.clearInterval(this.autoSaveInterval);
			this.autoSaveInterval = null;
		}
	}

	async shutdownAutoSave() {
		this.stopAutoSave();
		await this.flushAutoSaveNow();
	}

	async flushAutoSaveNow(graphLeaf?: CustomLeaf, options: FlushAutoSaveOptions = {}) {
		if (this.disposed || !this.settings.enableAutoSave || this.autoSaveInFlight) {
			return;
		}

		if (graphLeaf === undefined) {
			graphLeaf = this.findGraphLeaf({ silent: true });
		}
		if (!graphLeaf || !this.canAutoSave(graphLeaf, options)) {
			return;
		}

		const signature = this.getLeafSignature(graphLeaf);
		if (signature === this.autoSaveLastSignature) {
			return;
		}

		this.autoSaveInFlight = true;
		try {
			if (this.saveGraphData(graphLeaf, { silent: true })) {
				await this.plugin.saveSettings();
				this.autoSaveLastSignature = signature;
			}
		} finally {
			this.autoSaveInFlight = false;
		}
	}

	private canAutoSave(leaf: CustomLeaf, options: FlushAutoSaveOptions = {}): boolean {
		const graph = this.getGraphInternals(leaf);
		const ctx = this.leafContexts.get(leaf);
		return !this.disposed && !!ctx && this.isCurrentLeaf(leaf, ctx) && !!graph
			&& !ctx.pendingRestore && !ctx.departureLayout
			&& (!this.settings.automaticallyRestoreNodePositions || this.autoRestoredLeaves.has(leaf))
			&& !this.restoringLeaves.has(leaf)
			&& (options.allowDuringShuffle || !this.shuffleSavingLeaves.has(leaf))
			&& !this.isObsidianGraphSearchLoading(leaf) && graph.renderer.nodes.length > 0;
	}

	private markAutoSaveClean(graphLeaf: CustomLeaf) {
		this.autoSaveLastSignature = this.getLeafSignature(graphLeaf);
	}

	private getAutoSaveIntervalMs(): number {
		const seconds = Number.isFinite(this.settings.autoSaveIntervalSeconds)
			? this.settings.autoSaveIntervalSeconds
			: DEFAULT_AUTO_SAVE_INTERVAL_SECONDS;
		return Math.max(1, seconds) * 1000;
	}

	private getLeafSignature(graphLeaf: CustomLeaf): string {
		const graph = this.getGraphInternals(graphLeaf);
		if (!graph) return '';

		return this.getGraphDataSignature({
			nodePositions: graph.renderer.nodes,
			options: this.settings.enableSaveOptions ? graph.dataEngine.getOptions() : {},
		}, this.getActiveWorkspaceName());
	}

	private readGraphData(graphLeaf: CustomLeaf): GraphData | null {
		const graph = this.getGraphInternals(graphLeaf);
		if (this.disposed || !graph) return null;

		const visibleNodes = graph.renderer.nodes.filter(node => this.isFinitePosition(node)).map((node) => ({
			id: node.id,
			x: node.x,
			y: node.y,
		}));

		return {
			nodePositions: this.mergeNodePositions(this.getGraphData().nodePositions, visibleNodes),
			options: this.settings.enableSaveOptions ? JSON.parse(JSON.stringify(graph.dataEngine.getOptions())) : {},
		};
	}

	private getGraphDataSignature(data: GraphData, workspace: string | null): string {
		const nodes = data.nodePositions
			.map((node) => ({
				id: node.id,
				x: Math.round(node.x),
				y: Math.round(node.y),
			}))
			.sort((a, b) => a.id.localeCompare(b.id));

		return JSON.stringify({
			workspace,
			nodes,
			options: this.settings.enableSaveOptions ? data.options : null,
		});
	}

	private createSnapshotId(): string {
		return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
	}

	private createDefaultSnapshotName(): string {
		return new Date().toLocaleString(undefined, {
			month: 'short',
			day: 'numeric',
			hour: 'numeric',
			minute: '2-digit',
		});
	}

	private refreshSnapshotSignatures() {
		this.settings.snapshots.forEach((snapshot) => {
			snapshot.signature = this.getGraphDataSignature(snapshot.data, snapshot.workspace);
		});
	}

	private isObsidianGraphSearchLoading(graphLeaf: CustomLeaf): boolean {
		return !!graphLeaf.view.containerEl.querySelector('.mod-search-setting')?.classList?.contains('is-loading');
	}

	private getGraphInternals(graphLeaf: CustomLeaf): GraphInternals | null {
		const view = graphLeaf.view;
		if (!view?.containerEl || !view?.renderer || !view?.dataEngine) return null;
		if (!Array.isArray(view.renderer.nodes)) return null;
		if (typeof view.renderer.worker?.postMessage !== 'function') return null;
		if (typeof view.dataEngine.getOptions !== 'function') return null;
		if (typeof view.dataEngine.setOptions !== 'function') return null;

		return {
			containerEl: view.containerEl,
			dataEngine: view.dataEngine,
			renderer: view.renderer,
		};
	}

	private mergeNodePositions(saved: NodePosition[], visible: NodePosition[]): NodePosition[] {
		const byId = new Map<string, NodePosition>();
		saved.filter((node) => this.shouldKeepSavedNode(node.id)).forEach((node) => byId.set(node.id, { ...node }));
		visible.forEach((node) => byId.set(node.id, { ...node }));
		return [...byId.values()];
	}

	private shouldKeepSavedNode(id: string): boolean {
		return !this.looksLikeVaultPath(id) || !!this.app.vault.getAbstractFileByPath(id);
	}

	private looksLikeVaultPath(id: string): boolean {
		return id.includes('/') || /\.[A-Za-z0-9]{1,8}$/.test(id);
	}

	handleRename(file: TAbstractFile, oldPath: string) {
		let changed = false;

		const updateNodeIds = (nodes: NodePosition[]) => {
			nodes.forEach(node => {
				if (node.id === oldPath) {
					node.id = file.path;
					changed = true;
				}
				else if (node.id.startsWith(oldPath + '/')) {
					node.id = file.path + node.id.substring(oldPath.length);
					changed = true;
				}
			});
		};

		if (this.settings.nodePositions) {
			updateNodeIds(this.settings.nodePositions);
		}

		if (this.settings.workspacesGraphData) {
			Object.keys(this.settings.workspacesGraphData).forEach(name => {
				const data = this.settings.workspacesGraphData[name];
				if (data.nodePositions) {
					updateNodeIds(data.nodePositions);
				}
			});
		}
		this.settings.snapshots.forEach((snapshot) => updateNodeIds(snapshot.data.nodePositions));

		if (this.pinManager.handleRename(file.path, oldPath)) changed = true;

		if (changed) {
			this.refreshSnapshotSignatures();
			void this.plugin.saveSettings();
		}
	}

	handleDelete(file: TAbstractFile) {
		let changed = false;
		const removeDeleted = (nodes: NodePosition[]) => nodes.filter((node) => {
			const keep = node.id !== file.path && !node.id.startsWith(file.path + '/');
			if (!keep) changed = true;
			return keep;
		});

		this.settings.nodePositions = removeDeleted(this.settings.nodePositions);
		Object.keys(this.settings.workspacesGraphData).forEach((name) => {
			this.settings.workspacesGraphData[name].nodePositions = removeDeleted(this.settings.workspacesGraphData[name].nodePositions);
		});
		if (this.pinManager.handleDelete(file.path)) changed = true;
		if (changed) {
			this.refreshSnapshotSignatures();
			void this.plugin.saveSettings();
		}
	}
}
