import { CustomLeaf, GraphRenderer, GraphWorker, GraphWorkerMessage, NodePosition } from './types';
import type GraphSavePlugin from './main';

interface WorkerRecord {
	worker: GraphWorker;
	renderer: GraphRenderer;
	original: GraphWorker['postMessage'];
	patched: GraphWorker['postMessage'];
	forced: Set<string>;
	dragPositions: Map<string, NodePosition>;
}

export class PinManager {
	private pinnedNodes: Set<string>;
	private lockedNodes = new WeakMap<CustomLeaf, Set<string>>();
	readonly records = new Map<CustomLeaf, WorkerRecord>();

	constructor(private plugin: GraphSavePlugin) {
		this.pinnedNodes = new Set(plugin.settings.pinnedNodes);
	}

	isPinned(id: string) { return this.pinnedNodes.has(id); }

	async pinNode(id: string, leaf: CustomLeaf) {
		if (this.plugin.unloaded)
			return;
		const changed = !this.isPinned(id);
		if (changed) {
			this.plugin.settings.pinnedNodes.push(id);
			this.pinnedNodes.add(id);
		}
		this.plugin.graphManager?.ensureLeaf(leaf);
		for (const [target, record] of this.records)
			if (this.isLiveRecord(target, record))
				this.forceCurrentNode(id, target);
		if (changed)
			await this.plugin.saveSettings();
	}

	async unpinNode(id: string, leaf: CustomLeaf) {
		if (this.plugin.unloaded)
			return;
		const changed = this.isPinned(id);
		if (changed) {
			this.plugin.settings.pinnedNodes = this.plugin.settings.pinnedNodes.filter(n => n !== id);
			this.pinnedNodes.delete(id);
		}
		this.plugin.graphManager?.ensureLeaf(leaf);
		for (const [target, record] of this.records) {
			if (this.isLiveRecord(target, record) && !this.isLocked(target, id) && record.renderer.nodes.some(n => n.id === id)) {
				this.releaseNode(target, id);
				this.warm(target);
			}
		}
		if (changed)
			await this.plugin.saveSettings();
	}

	private isLiveRecord(leaf: CustomLeaf, record: WorkerRecord) { return this.plugin.app.workspace.getLeavesOfType('graph').includes(leaf) && leaf.view?.renderer === record.renderer && record.renderer.worker === record.worker; }

	lockNodes(leaf: CustomLeaf, ids: string[]) { this.lockedNodes.set(leaf, new Set(ids)); }

	lockNode(leaf: CustomLeaf, id: string) { let set = this.lockedNodes.get(leaf); if (!set) {
		set = new Set();
		this.lockedNodes.set(leaf, set);
	} set.add(id); }

	unlockNodes(leaf: CustomLeaf) { this.lockedNodes.delete(leaf); }

	isLocked(leaf: CustomLeaf, id: string) { return !!this.lockedNodes.get(leaf)?.has(id); }

	private getGraphParts(leaf: CustomLeaf) {
		const renderer = leaf?.view?.renderer;
		return Array.isArray(renderer?.nodes) && typeof renderer.worker?.postMessage === 'function' ? { nodes: renderer.nodes, worker: renderer.worker, renderer } : null;
	}

	patchWorker(leaf: CustomLeaf): WorkerRecord | null {
		const parts = this.getGraphParts(leaf), old = this.records.get(leaf);
		if (old && parts && old.worker === parts.worker && old.renderer === parts.renderer)
			return old;
		if (old)
			this.unpatchWorker(leaf);
		if (!parts)
			return null;
		const { worker, renderer } = parts;
		// A renderer normally has its own worker. Do not stack two patches on a shared worker.
		if ([...this.records.values()].some(record => record.worker === worker))
			return null;
		const original = worker.postMessage;
		const record: WorkerRecord = { worker, renderer, original, forced: new Set(), dragPositions: new Map(), patched: original };
		record.patched = (message: GraphWorkerMessage, ...args: unknown[]) => {
			const force = message?.forceNode;
			if (force && (this.isPinned(force.id) || this.isLocked(leaf, force.id))) {
				if (force.x === null && force.y === null) {
					const dragged = record.dragPositions.get(force.id);
					record.dragPositions.delete(force.id);
					// Native pointer-up must keep a paused or manually pinned node at its last drag position.
					if (dragged)
						this.forcePosition(leaf, dragged, true);
					else
						this.forceCurrentNode(force.id, leaf);
					return;
				}
				if (Number.isFinite(force.x) && Number.isFinite(force.y)) {
					record.dragPositions.set(force.id, { id: force.id, x: force.x!, y: force.y! });
					record.forced.add(force.id);
				}
			}
			return original.call(worker, message, ...args);
		};
		worker.postMessage = record.patched;
		this.records.set(leaf, record);
		return record;
	}

	raw(leaf: CustomLeaf, message: GraphWorkerMessage) { const record = this.records.get(leaf); if (record)
		record.original.call(record.worker, message); }

	warm(leaf: CustomLeaf, alpha = 0.12, alphaTarget = 0) { this.raw(leaf, { run: true, alpha, alphaTarget }); }

	forcePosition(leaf: CustomLeaf, pos: NodePosition, updateRenderer = false) {
		const record = this.records.get(leaf);
		if (!record || !Number.isFinite(pos.x) || !Number.isFinite(pos.y))
			return false;
		const node = record.renderer.nodes.find(n => n.id === pos.id);
		if (!node)
			return false;
		if (updateRenderer) {
			node.x = pos.x;
			node.y = pos.y;
		}
		record.forced.add(pos.id);
		record.dragPositions.delete(pos.id);
		this.raw(leaf, { forceNode: { id: pos.id, x: pos.x, y: pos.y } });
		return true;
	}

	forceCurrentNode(id: string, leaf: CustomLeaf) {
		const node = this.records.get(leaf)?.renderer.nodes.find(n => n.id === id);
		return !!node && this.forcePosition(leaf, node);
	}

	releaseNode(leaf: CustomLeaf, id: string) {
		const record = this.records.get(leaf);
		if (!record)
			return false;
		// Use the original worker method, not the wrapper which protects locked nodes.
		this.raw(leaf, { forceNode: { id, x: null, y: null } });
		record.forced.delete(id);
		record.dragPositions.delete(id);
		return true;
	}

	releaseUnpinned(leaf: CustomLeaf) {
		const record = this.records.get(leaf);
		if (!record)
			return 0;
		const visible = new Set(record.renderer.nodes.map(n => n.id));
		let count = 0;
		for (const id of [...record.forced])
			if (visible.has(id) && !this.isPinned(id) && !this.isLocked(leaf, id)) {
				this.releaseNode(leaf, id);
				count++;
			}
		return count;
	}

	unpatchWorker(leaf: CustomLeaf) {
		const record = this.records.get(leaf);
		this.unlockNodes(leaf);
		if (!record)
			return;
		// On disable/close release only locks that this plugin owns, including its manual pins.
		// The saved pin list is not modified and will be reapplied on re-enable.
		const visible = new Set((record.renderer.nodes || []).map(n => n.id));
		try {
			let released = 0;
			for (const id of record.forced)
				if (visible.has(id)) {
					record.original.call(record.worker, { forceNode: { id, x: null, y: null } });
					released++;
				}
			if (released)
				record.original.call(record.worker, { run: true, alpha: 0.12, alphaTarget: 0 });
		}
		catch (error) {
			console.debug('Graph Save: old graph worker is unavailable', error);
		}
		if (record.worker.postMessage === record.patched)
			record.worker.postMessage = record.original;
		this.records.delete(leaf);
	}

	handleRename(newPath: string, oldPath: string): boolean {
		let changed = false;
		if (!this.plugin.settings.pinnedNodes) return false;

		this.plugin.settings.pinnedNodes = this.plugin.settings.pinnedNodes.map(pNode => {
			if (pNode === oldPath) {
				changed = true;
				return newPath;
			}
			if (pNode.startsWith(oldPath + '/')) {
				changed = true;
				return newPath + pNode.substring(oldPath.length);
			}
			return pNode;
		});

		if (changed) {
			this.pinnedNodes = new Set(this.plugin.settings.pinnedNodes);
		}

		return changed;
	}

	handleDelete(deletedPath: string): boolean {
		if (!this.plugin.settings.pinnedNodes) return false;

		const nextPinnedNodes = this.plugin.settings.pinnedNodes.filter((nodeId) =>
			nodeId !== deletedPath && !nodeId.startsWith(deletedPath + '/'));
		const changed = nextPinnedNodes.length !== this.plugin.settings.pinnedNodes.length;

		if (changed) {
			this.plugin.settings.pinnedNodes = nextPinnedNodes;
			this.pinnedNodes = new Set(nextPinnedNodes);
		}

		return changed;
	}
}
