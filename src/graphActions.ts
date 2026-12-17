import { Modal, Setting, setIcon } from 'obsidian';
import type { GraphManager } from './graphManager';
import type GraphSavePlugin from './main';
import { showNotice } from './notice';
import { SnapshotHistoryModal, SnapshotNameModal } from './snapshotModal';
import { CustomLeaf } from './types';

const SAVE_BUTTON_CLASS = 'graph-save-save-btn';
const RESTORE_BUTTON_CLASS = 'graph-save-restore-btn';
const SHUFFLE_BUTTON_CLASS = 'graph-save-shuffle-btn';
export const PLAY_BUTTON_CLASS = 'graph-save-play-pause-btn';
const BUTTON_CLASSES = [SAVE_BUTTON_CLASS, RESTORE_BUTTON_CLASS, SHUFFLE_BUTTON_CLASS, PLAY_BUTTON_CLASS];

export function addGraphActions(leaf: CustomLeaf, graphManager: GraphManager, plugin: GraphSavePlugin) {
	const actions = leaf.view.containerEl.querySelector('.view-actions');
	if (!actions) return;
	if (!BUTTON_CLASSES.every(cls => actions.querySelector(`.${cls}`))) {
		removeGraphActions(leaf);
		const doc = actions.ownerDocument;
		const saveButton = createAction(doc, 'save', 'Graph Save: save snapshot', SAVE_BUTTON_CLASS, () =>
			new SnapshotNameModal(plugin, graphManager, leaf).open());
		const restoreButton = createAction(doc, 'rotate-ccw', 'Graph Save: restore snapshot', RESTORE_BUTTON_CLASS, () =>
			new SnapshotHistoryModal(plugin, graphManager, leaf).open());
		const shuffleButton = createAction(doc, 'shuffle', 'Graph Save: shuffle layout', SHUFFLE_BUTTON_CLASS, () =>
			requestShuffle(plugin, graphManager, leaf));
		const playButton = createAction(doc, 'pause', 'Graph Save: pause force simulation', PLAY_BUTTON_CLASS, () =>
			graphManager.togglePlayback(leaf));
		actions.prepend(saveButton, restoreButton, shuffleButton, playButton);
	}
	graphManager.updatePlaybackButton(leaf);
}

export function removeGraphActions(leaf: CustomLeaf, container = leaf.view?.containerEl) {
	for (const cls of BUTTON_CLASSES) container?.querySelector(`.${cls}`)?.remove();
}

function createAction(doc: Document, icon: string, label: string, className: string, onClick: () => void) {
	const button = doc.createElement('div');
	button.className = `clickable-icon view-action ${className}`;
	button.setAttribute('aria-label', label);
	button.setAttribute('title', label);
	button.setAttribute('role', 'button');
	button.tabIndex = 0;
	setIcon(button, icon);
	button.addEventListener('click', onClick);
	button.addEventListener('keydown', event => {
		if (event.key !== 'Enter' && event.key !== ' ') return;
		event.preventDefault();
		event.stopPropagation();
		onClick();
	});
	return button;
}

export function requestShuffle(plugin: GraphSavePlugin, manager: GraphManager, leaf = manager.findGraphLeaf({ silent: true })) {
	if (plugin.unloaded || !leaf || !manager.ensureLeaf(leaf)?.worker) {
		showNotice('Graph Save: no graph view found');
		return;
	}
	const context = manager.ensureLeaf(leaf);
	if (!context || plugin.shuffleModals.has(leaf)) return;
	const modal = new class extends Modal {
		onOpen() {
			this.titleEl.setText('Shuffle graph layout?');
			this.contentEl.createEl('p', { text: 'This will randomize unpinned nodes. The current layout may be lost unless you have saved a snapshot. Continue?' });
			new Setting(this.contentEl)
				.addButton(button => button.setButtonText('Cancel').onClick(() => this.close()))
				.addButton(button => button.setButtonText('Shuffle').setWarning().onClick(() => {
					this.close();
					if (plugin.unloaded || !plugin.app.workspace.getLeavesOfType('graph').includes(leaf) || manager.ensureLeaf(leaf) !== context) return;
					if (manager.shuffleLayout(leaf)) {
						void plugin.saveSettings();
						showNotice('Graph Save: layout shuffled');
					}
				}));
		}
		onClose() {
			plugin.shuffleModals.delete(leaf);
			this.contentEl.empty();
		}
	}(plugin.app);
	plugin.shuffleModals.set(leaf, modal);
	modal.open();
}
