import { Menu, Modal, Plugin, TAbstractFile } from 'obsidian';
import { addGraphActions, requestShuffle } from './graphActions';
import { GraphManager } from './graphManager';
import { GraphSaveSettings, GraphSaveSettingTab, normalizeSettings } from './settings';
import { SnapshotHistoryModal, SnapshotNameModal } from './snapshotModal';
import { CustomLeaf } from './types';

export default class GraphSavePlugin extends Plugin {
	settings!: GraphSaveSettings;
	graphManager!: GraphManager;
	private graphPoll: number | null = null;
	unloaded = false;
	readonly shuffleModals = new Map<CustomLeaf, Modal>();
	private saveQueue: Promise<void> = Promise.resolve();

	async onload() {
		this.unloaded = false;
		await this.loadSettings();
		if (this.unloaded) return;
		this.graphManager = new GraphManager(this);

		this.app.workspace.onLayoutReady(() => {
			if (this.unloaded) return;
			this.setupGraphLeaves();
			if (this.graphPoll === null) this.graphPoll = window.setInterval(() => this.setupGraphLeaves(), 150);
		});
		this.registerEvents();
		this.registerCommands();
		this.addSettingTab(new GraphSaveSettingTab(this.app, this));

		if (this.settings.enableAutoSave) this.graphManager.startAutoSave();
	}

	onunload() {
		this.unloaded = true;
		if (this.graphPoll !== null) window.clearInterval(this.graphPoll);
		this.graphPoll = null;
		for (const modal of [...this.shuffleModals.values()]) modal.close();
		if (!this.graphManager) return;
		this.graphManager.stopAutoSave();
		if (this.settings.enableAutoSave) void this.graphManager.flushAutoSaveNow();
		this.graphManager.dispose();
	}

	private setupGraphLeaves() {
		if (this.unloaded || !this.graphManager) return;
		const leaves = this.app.workspace.getLeavesOfType('graph') as CustomLeaf[];
		this.graphManager.reconcileLeaves(leaves);
		for (const [leaf, modal] of this.shuffleModals) {
			if (!leaves.includes(leaf)) modal.close();
		}
		for (const leaf of leaves) {
			if (!leaf.view?.containerEl) continue;
			this.graphManager.setupLeaf(leaf);
			addGraphActions(leaf, this.graphManager, this);
		}
	}

	private registerEvents() {
		this.registerEvent(this.app.workspace.on('layout-change', () => this.setupGraphLeaves()));
		this.registerEvent(this.app.metadataCache.on('resolved', () => this.graphManager.pruneSavedData()));
		this.registerEvent(this.app.vault.on('rename', (file: TAbstractFile, oldPath: string) => this.graphManager.handleRename(file, oldPath)));
		this.registerEvent(this.app.vault.on('delete', (file: TAbstractFile) => this.graphManager.handleDelete(file)));
		this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => this.addPinMenuItem(menu, file.path)));
	}

	private addPinMenuItem(menu: Menu, nodeId: string) {
		const leaf = this.graphManager.getActiveLeaf();
		if (!leaf) return;

		const pinned = this.graphManager.pinManager.isPinned(nodeId);
		menu.addItem((item) => item
			.setTitle(pinned ? 'Unpin node' : 'Pin node')
			.setIcon(pinned ? 'pin-off' : 'pin')
			.onClick(() => pinned
				? this.graphManager.pinManager.unpinNode(nodeId, leaf)
				: this.graphManager.pinManager.pinNode(nodeId, leaf)));
	}

	private registerCommands() {
		this.addCommand({
			id: 'save-snapshot',
			name: 'Save graph snapshot',
			callback: () => new SnapshotNameModal(this, this.graphManager).open(),
		});

		this.addCommand({
			id: 'restore-snapshot',
			name: 'Restore graph snapshot',
			callback: () => new SnapshotHistoryModal(this, this.graphManager).open(),
		});

		this.addCommand({
			id: 'shuffle-layout',
			name: 'Shuffle graph layout',
			callback: () => requestShuffle(this, this.graphManager),
		});
		this.addCommand({
			id: 'toggle-force-simulation',
			name: 'Play or pause graph force simulation',
			callback: () => {
				const leaf = this.graphManager.findGraphLeaf();
				if (leaf) this.graphManager.togglePlayback(leaf);
			},
		});
	}

	async loadSettings() {
		this.settings = normalizeSettings(await this.loadData());
	}

	async saveSettings() {
		const data = JSON.parse(JSON.stringify(this.settings)) as GraphSaveSettings;
		const task = this.saveQueue.catch(() => {}).then(() => this.saveData(data));
		this.saveQueue = task;
		return task;
	}
}
