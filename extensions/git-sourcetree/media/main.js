/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// @ts-check
(function () {
	'use strict';

	const vscode = acquireVsCodeApi();

	const LANE_WIDTH = 14;
	const ROW_HEIGHT = 26;
	const NODE_RADIUS = 4;
	const LANE_COLORS = [
		'#4e8cc9', '#4ec94e', '#d7ba7d', '#c74e9c', '#4ec9c9',
		'#c9784e', '#8c4ec9', '#c9c94e', '#4ec98c', '#c94e4e',
	];

	/** @type {any} */
	let state = { repositories: [], currentRepo: -1 };
	/** current selection: 'workingcopy' | commit hash | null */
	let selection = null;
	/** cache of commit details keyed by hash */
	const detailCache = new Map();
	const collapsed = loadCollapsed();

	const el = {
		repoSelect: /** @type {HTMLSelectElement} */(document.getElementById('repo-select')),
		headInfo: document.getElementById('head-info'),
		aheadBadge: document.getElementById('ahead-badge'),
		behindBadge: document.getElementById('behind-badge'),
		sidebar: document.getElementById('sidebar'),
		graph: document.getElementById('graph'),
		detail: document.getElementById('detail'),
	};

	// -- persisted UI state --------------------------------------------------
	function loadCollapsed() {
		const prev = vscode.getState();
		return new Set((prev && prev.collapsed) || []);
	}
	function saveCollapsed() {
		vscode.setState({ collapsed: [...collapsed] });
	}

	// -- helpers -------------------------------------------------------------
	function h(tag, props, children) {
		const node = document.createElement(tag);
		if (props) {
			for (const k of Object.keys(props)) {
				if (k === 'class') { node.className = props[k]; }
				else if (k === 'text') { node.textContent = props[k]; }
				else if (k === 'html') { node.innerHTML = props[k]; }
				else if (k.startsWith('on') && typeof props[k] === 'function') { node.addEventListener(k.slice(2), props[k]); }
				else if (k === 'dataset') { Object.assign(node.dataset, props[k]); }
				else if (props[k] !== undefined && props[k] !== null) { node.setAttribute(k, props[k]); }
			}
		}
		for (const c of [].concat(children || [])) {
			if (c === null || c === undefined || c === false) { continue; }
			node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
		}
		return node;
	}
	function clear(node) { while (node.firstChild) { node.removeChild(node.firstChild); } }
	function laneColor(i) { return LANE_COLORS[((i % LANE_COLORS.length) + LANE_COLORS.length) % LANE_COLORS.length]; }
	function laneX(col) { return LANE_WIDTH / 2 + col * LANE_WIDTH; }
	function splitPath(p) {
		const idx = p.lastIndexOf('/');
		return idx === -1 ? { dir: '', name: p } : { dir: p.slice(0, idx + 1), name: p.slice(idx + 1) };
	}

	function post(msg) { vscode.postMessage(msg); }

	// -- toolbar -------------------------------------------------------------
	document.getElementById('toolbar').addEventListener('click', ev => {
		const btn = ev.target.closest('button.tool');
		if (!btn) { return; }
		const action = btn.dataset.action;
		if (action === 'refresh') { post({ type: 'refresh' }); }
		else if (action === 'fetch') { post({ type: 'fetch' }); }
		else if (action === 'pull') { post({ type: 'pull' }); }
		else if (action === 'push') { post({ type: 'push' }); }
		else if (action === 'branch') { post({ type: 'createBranch' }); }
		else if (action === 'stash') { post({ type: 'createStash' }); }
	});

	el.repoSelect.addEventListener('change', () => {
		post({ type: 'selectRepo', index: Number(el.repoSelect.value) });
	});

	function renderToolbar() {
		clear(el.repoSelect);
		for (const r of state.repositories) {
			el.repoSelect.appendChild(h('option', { value: String(r.index), text: r.name }));
		}
		el.repoSelect.value = String(state.currentRepo);
		el.repoSelect.style.display = state.repositories.length > 1 ? '' : 'none';

		clear(el.headInfo);
		const head = state.head;
		if (head) {
			el.headInfo.appendChild(h('span', { class: 'head-branch', text: head.name }));
			if (head.upstream) { el.headInfo.appendChild(document.createTextNode(' → ' + head.upstream)); }
		}
		badge(el.aheadBadge, head && head.ahead);
		badge(el.behindBadge, head && head.behind);
	}
	function badge(node, n) {
		if (n) { node.textContent = String(n); node.classList.add('visible'); }
		else { node.textContent = ''; node.classList.remove('visible'); }
	}

	// -- sidebar -------------------------------------------------------------
	function section(id, title, count, children) {
		const isCollapsed = collapsed.has(id);
		const header = h('div', { class: 'tree-header' }, [
			h('span', { class: 'twisty', text: '▾' }),
			h('span', { text: title }),
			h('span', { class: 'count', text: count ? String(count) : '' }),
		]);
		const sec = h('div', { class: 'tree-section' + (isCollapsed ? ' collapsed' : '') }, [
			header,
			h('div', { class: 'tree-children' }, children),
		]);
		header.addEventListener('click', () => {
			sec.classList.toggle('collapsed');
			if (sec.classList.contains('collapsed')) { collapsed.add(id); } else { collapsed.delete(id); }
			saveCollapsed();
		});
		return sec;
	}

	function renderSidebar() {
		clear(el.sidebar);
		const refs = state.refs;
		if (!refs) { return; }

		// Local branches
		const localItems = refs.localBranches.map(b => {
			const track = (b.ahead || b.behind)
				? h('span', { class: 'track', text: (b.ahead ? '↑' + b.ahead : '') + (b.behind ? '↓' + b.behind : '') })
				: null;
			const item = h('div', {
				class: 'tree-item' + (b.current ? ' current' : ''),
				title: b.name,
			}, [h('span', { class: 'ico', text: '⎇' }), h('span', { class: 'label', text: b.name }), track]);
			item.addEventListener('dblclick', () => { if (!b.current) { post({ type: 'checkout', ref: b.name }); } });
			item.addEventListener('click', () => selectCommit(b.commit));
			item.addEventListener('contextmenu', ev => branchMenu(ev, b));
			return item;
		});

		// Remotes (grouped)
		const remoteChildren = [];
		for (const remote of refs.remotes) {
			remoteChildren.push(h('div', { class: 'tree-remote-group', text: remote.name }));
			for (const b of remote.branches) {
				const item = h('div', { class: 'tree-item remote-branch', title: b.fullName }, [
					h('span', { class: 'ico', text: '⎇' }), h('span', { class: 'label', text: b.name }),
				]);
				item.addEventListener('dblclick', () => post({ type: 'checkout', ref: b.fullName }));
				item.addEventListener('click', () => selectCommit(b.commit));
				item.addEventListener('contextmenu', ev => remoteBranchMenu(ev, b));
				remoteChildren.push(item);
			}
		}

		// Tags
		const tagItems = refs.tags.map(t => {
			const item = h('div', { class: 'tree-item', title: t.name }, [
				h('span', { class: 'ico', text: '🏷' }), h('span', { class: 'label', text: t.name }),
			]);
			item.addEventListener('click', () => selectCommit(t.commit));
			item.addEventListener('contextmenu', ev => tagMenu(ev, t));
			return item;
		});

		// Stashes
		const stashItems = refs.stashes.map(s => {
			const item = h('div', { class: 'tree-item', title: s.description }, [
				h('span', { class: 'ico', text: '❏' }), h('span', { class: 'label', text: s.description }),
			]);
			item.addEventListener('contextmenu', ev => stashMenu(ev, s));
			item.addEventListener('click', ev => stashMenu(ev, s));
			return item;
		});

		el.sidebar.appendChild(section('branches', 'Branches', localItems.length, localItems));
		el.sidebar.appendChild(section('remotes', 'Remotes', refs.remotes.reduce((n, r) => n + r.branches.length, 0), remoteChildren));
		el.sidebar.appendChild(section('tags', 'Tags', tagItems.length, tagItems));
		el.sidebar.appendChild(section('stashes', 'Stashes', stashItems.length, stashItems));
	}

	// -- graph ---------------------------------------------------------------
	function maxColumns() {
		let max = 1;
		for (const c of state.graph || []) {
			max = Math.max(max, c.column + 1, ...(c.outgoing || []).map(x => x + 1), ...(c.parentColumns || []).map(x => x + 1));
		}
		return max;
	}

	function rowSvg(width, incoming, outgoing, nodeCol, parentColumns, nodeColorIdx) {
		const h2 = ROW_HEIGHT / 2;
		const parts = [];
		const cols = new Set([...incoming, ...outgoing]);
		for (const c of cols) {
			if (c === nodeCol) { continue; }
			const x = laneX(c);
			const top = incoming.includes(c);
			const bottom = outgoing.includes(c);
			if (top && bottom) {
				parts.push(`<line x1="${x}" y1="0" x2="${x}" y2="${ROW_HEIGHT}" stroke="${laneColor(c)}" stroke-width="1.6"/>`);
			} else if (top && !bottom) {
				// lane merges into the node
				const nx = laneX(nodeCol);
				parts.push(`<path d="M${x} 0 C ${x} ${h2}, ${nx} ${h2 - 6}, ${nx} ${h2}" fill="none" stroke="${laneColor(c)}" stroke-width="1.6"/>`);
			}
		}
		// incoming line into the node's own lane
		if (incoming.includes(nodeCol)) {
			const nx = laneX(nodeCol);
			parts.push(`<line x1="${nx}" y1="0" x2="${nx}" y2="${h2}" stroke="${laneColor(nodeCol)}" stroke-width="1.6"/>`);
		}
		// node -> parents
		const nx = laneX(nodeCol);
		for (const pc of parentColumns) {
			const px = laneX(pc);
			if (px === nx) {
				parts.push(`<line x1="${nx}" y1="${h2}" x2="${px}" y2="${ROW_HEIGHT}" stroke="${laneColor(pc)}" stroke-width="1.6"/>`);
			} else {
				parts.push(`<path d="M${nx} ${h2} C ${nx} ${h2 + 6}, ${px} ${h2}, ${px} ${ROW_HEIGHT}" fill="none" stroke="${laneColor(pc)}" stroke-width="1.6"/>`);
			}
		}
		parts.push(`<circle cx="${nx}" cy="${h2}" r="${NODE_RADIUS}" fill="${laneColor(nodeColorIdx)}" stroke="var(--vscode-editor-background)" stroke-width="1"/>`);
		return `<svg width="${width}" height="${ROW_HEIGHT}" viewBox="0 0 ${width} ${ROW_HEIGHT}">${parts.join('')}</svg>`;
	}

	function refChip(r) {
		const cls = r.type === 'head' ? 'head' : r.type === 'remote' ? 'remote' : r.type === 'tag' ? 'tag' : 'branch';
		return h('span', { class: 'ref-chip ' + cls, text: r.name, title: r.name });
	}

	function renderGraph() {
		clear(el.graph);
		if (state.currentRepo < 0) {
			el.graph.appendChild(h('div', { class: 'empty-state', text: 'No Git repository is open.' }));
			return;
		}
		const width = maxColumns() * LANE_WIDTH;
		const tbody = h('tbody', {}, []);
		const table = h('table', { class: 'graph-table' }, [tbody]);

		// Working copy pseudo-row
		const wt = state.workingTree || { staged: [], unstaged: [], merge: [] };
		const wcCount = wt.staged.length + wt.unstaged.length + wt.merge.length;
		const firstCol = state.graph && state.graph.length ? state.graph[0].column : 0;
		if (wcCount > 0) {
			const svg = rowSvg(width, [], [firstCol], firstCol, [firstCol], firstCol);
			const row = h('tr', { class: 'graph-row wc-row' + (selection === 'workingcopy' ? ' selected' : '') }, [
				h('td', { class: 'cell-graph', html: svg }),
				h('td', { class: 'cell-subject' }, [
					document.createTextNode('Uncommitted changes'),
					h('span', { class: 'wc-badge', text: String(wcCount) }),
				]),
				h('td', { class: 'cell-author', text: '' }),
				h('td', { class: 'cell-date', text: '' }),
				h('td', { class: 'cell-hash', text: '' }),
			]);
			row.addEventListener('click', () => selectWorkingCopy());
			tbody.appendChild(row);
		}

		let prevOutgoing = wcCount > 0 ? [firstCol] : [];
		for (const c of state.graph || []) {
			const svg = rowSvg(width, prevOutgoing, c.outgoing, c.column, c.parentColumns, c.column);
			prevOutgoing = c.outgoing;

			const subjectCell = h('td', { class: 'cell-subject' });
			for (const r of c.refs || []) { subjectCell.appendChild(refChip(r)); }
			subjectCell.appendChild(document.createTextNode(c.subject));
			subjectCell.title = c.subject;

			const row = h('tr', {
				class: 'graph-row' + (selection === c.hash ? ' selected' : ''),
				dataset: { hash: c.hash },
			}, [
				h('td', { class: 'cell-graph', html: svg }),
				subjectCell,
				h('td', { class: 'cell-author', text: c.authorName, title: c.authorEmail }),
				h('td', { class: 'cell-date', text: c.relativeDate, title: c.date || '' }),
				h('td', { class: 'cell-hash', text: c.shortHash }),
			]);
			row.addEventListener('click', () => selectCommit(c.hash));
			row.addEventListener('contextmenu', ev => commitMenu(ev, c));
			tbody.appendChild(row);
		}

		el.graph.appendChild(table);
		if (state.hasMore) {
			el.graph.appendChild(h('div', { class: 'grow-msg', text: 'Showing the ' + state.commitCount + ' most recent commits. Increase gitSourceTree.commitLimit to see more.' }));
		}
	}

	// -- selection & detail --------------------------------------------------
	function selectWorkingCopy() {
		selection = 'workingcopy';
		renderGraph();
		renderWorkingCopyDetail();
	}
	function selectCommit(hash) {
		if (!hash) { return; }
		selection = hash;
		renderGraph();
		if (detailCache.has(hash)) { renderCommitDetail(detailCache.get(hash)); }
		else { renderDetailLoading(); post({ type: 'showCommit', hash }); }
	}

	function renderDetailLoading() {
		clear(el.detail);
		el.detail.appendChild(h('div', { class: 'detail-empty', text: 'Loading commit…' }));
	}

	function fileItem(file, onOpen, actions) {
		const sp = splitPath(file.path);
		const item = h('div', { class: 'file-item', title: file.path + ' — ' + file.statusText }, [
			h('span', { class: 'stat ' + file.status, text: file.status }),
			h('span', { class: 'path' }, [sp.dir ? h('span', { class: 'dir', text: sp.dir }) : null, document.createTextNode(sp.name)]),
			actions ? h('span', { class: 'file-actions' }, actions) : null,
		]);
		item.addEventListener('click', ev => { if (!ev.target.closest('.file-actions')) { onOpen(); } });
		return item;
	}

	function renderCommitDetail(details) {
		clear(el.detail);
		const c = details.commit;
		const meta = h('div', { class: 'commit-meta' }, [
			h('div', { class: 'subject', text: c.message }),
			h('div', { class: 'kv', html:
				'<code>' + escapeHtml(c.hash.slice(0, 10)) + '</code> &middot; ' +
				escapeHtml(c.authorName || '') + ' &lt;' + escapeHtml(c.authorEmail || '') + '&gt;<br>' +
				escapeHtml(formatDate(c.authorDate)) +
				(c.parents && c.parents.length > 1 ? '<br>Merge of ' + c.parents.length + ' parents' : '') }),
		]);
		el.detail.appendChild(meta);
		const list = h('div', { class: 'file-list' });
		if (!details.files.length) {
			list.appendChild(h('div', { class: 'detail-empty', text: 'No file changes.' }));
		}
		for (const f of details.files) {
			list.appendChild(fileItem(f, () => post({ type: 'openCommitFile', hash: c.hash, uri: f.uri, originalUri: f.originalUri, status: f.code })));
		}
		el.detail.appendChild(list);
	}

	function renderWorkingCopyDetail() {
		clear(el.detail);
		const wt = state.workingTree || { staged: [], unstaged: [], merge: [] };

		const openChange = f => post({ type: 'openChange', uri: f.uri, originalUri: f.originalUri, section: f.section, status: f.code });

		// Merge conflicts
		if (wt.merge.length) {
			el.detail.appendChild(h('div', { class: 'wc-section-title' }, ['Merge Changes']));
			const list = h('div', { class: 'file-list' });
			for (const f of wt.merge) {
				list.appendChild(fileItem(f, () => openChange(f), [
					h('a', { text: 'Stage', onclick: () => post({ type: 'stage', paths: [f.path] }) }),
				]));
			}
			el.detail.appendChild(list);
		}

		// Staged
		const stagedTitle = h('div', { class: 'wc-section-title' }, [
			'Staged',
			h('span', { class: 'act' }, [wt.staged.length ? h('a', { text: 'Unstage All', onclick: () => post({ type: 'unstage', paths: wt.staged.map(f => f.path) }) }) : null]),
		]);
		el.detail.appendChild(stagedTitle);
		const stagedList = h('div', { class: 'file-list' });
		if (!wt.staged.length) { stagedList.appendChild(h('div', { class: 'detail-empty', text: 'Nothing staged.' })); }
		for (const f of wt.staged) {
			stagedList.appendChild(fileItem(f, () => openChange(f), [
				h('a', { text: 'Unstage', onclick: () => post({ type: 'unstage', paths: [f.path] }) }),
			]));
		}
		el.detail.appendChild(stagedList);

		// Unstaged
		const unstagedTitle = h('div', { class: 'wc-section-title' }, [
			'Unstaged',
			h('span', { class: 'act' }, [
				wt.unstaged.length ? h('a', { text: 'Stage All', onclick: () => post({ type: 'stage', paths: wt.unstaged.map(f => f.path) }) }) : null,
				wt.unstaged.length ? h('a', { text: 'Discard All', onclick: () => post({ type: 'discard', paths: wt.unstaged.map(f => f.path) }) }) : null,
			]),
		]);
		el.detail.appendChild(unstagedTitle);
		const unstagedList = h('div', { class: 'file-list' });
		if (!wt.unstaged.length) { unstagedList.appendChild(h('div', { class: 'detail-empty', text: 'No local changes.' })); }
		for (const f of wt.unstaged) {
			unstagedList.appendChild(fileItem(f, () => openChange(f), [
				h('a', { text: 'Stage', onclick: () => post({ type: 'stage', paths: [f.path] }) }),
				h('a', { text: 'Discard', onclick: () => post({ type: 'discard', paths: [f.path] }) }),
			]));
		}
		el.detail.appendChild(unstagedList);

		// Commit box
		const textarea = h('textarea', { placeholder: 'Commit message', rows: '2' });
		const amend = h('input', { type: 'checkbox' });
		const box = h('div', { class: 'commit-box' }, [
			textarea,
			h('div', { class: 'row' }, [
				h('button', { text: 'Commit', onclick: () => doCommit(textarea, amend.checked, false) }),
				h('button', { class: 'secondary', text: 'Commit & Push', onclick: () => doCommit(textarea, amend.checked, true) }),
				h('label', {}, [amend, document.createTextNode('Amend')]),
			]),
		]);
		el.detail.appendChild(box);
	}

	function doCommit(textarea, amend, push) {
		post({ type: 'commit', message: textarea.value, amend, push });
	}

	// -- context menus -------------------------------------------------------
	let menuEl = null;
	function closeMenu() { if (menuEl) { menuEl.remove(); menuEl = null; } }
	document.addEventListener('click', closeMenu);
	document.addEventListener('scroll', closeMenu, true);
	window.addEventListener('blur', closeMenu);

	function showMenu(ev, items) {
		ev.preventDefault();
		ev.stopPropagation();
		closeMenu();
		const menu = h('div', { id: 'context-menu', class: 'open' });
		for (const it of items) {
			if (it === '-') { menu.appendChild(h('div', { class: 'sep' })); continue; }
			menu.appendChild(h('div', { class: 'mi', text: it.label, onclick: () => { closeMenu(); it.run(); } }));
		}
		document.body.appendChild(menu);
		const x = Math.min(ev.clientX, window.innerWidth - menu.offsetWidth - 4);
		const y = Math.min(ev.clientY, window.innerHeight - menu.offsetHeight - 4);
		menu.style.left = x + 'px';
		menu.style.top = y + 'px';
		menuEl = menu;
	}

	function commitMenu(ev, c) {
		showMenu(ev, [
			{ label: 'Checkout Commit…', run: () => post({ type: 'checkoutDetached', hash: c.hash }) },
			{ label: 'Create Branch Here…', run: () => post({ type: 'createBranch', ref: c.hash }) },
			{ label: 'Create Tag Here…', run: () => post({ type: 'createTag', hash: c.hash }) },
			'-',
			{ label: 'Merge into Current Branch', run: () => post({ type: 'merge', ref: c.hash }) },
			{ label: 'Rebase Current Branch onto Here', run: () => post({ type: 'rebase', ref: c.hash }) },
			'-',
			{ label: 'Copy Commit Hash', run: () => copy(c.hash) },
		]);
	}
	function branchMenu(ev, b) {
		const items = [{ label: 'Checkout', run: () => post({ type: 'checkout', ref: b.name }) }];
		if (!b.current) {
			items.push({ label: 'Merge into Current Branch', run: () => post({ type: 'merge', ref: b.name }) });
			items.push({ label: 'Rebase Current onto ' + b.name, run: () => post({ type: 'rebase', ref: b.name }) });
			items.push('-');
			items.push({ label: 'Delete Branch…', run: () => post({ type: 'deleteBranch', name: b.name }) });
		}
		items.push('-', { label: 'Copy Branch Name', run: () => copy(b.name) });
		showMenu(ev, items);
	}
	function remoteBranchMenu(ev, b) {
		showMenu(ev, [
			{ label: 'Checkout', run: () => post({ type: 'checkout', ref: b.fullName }) },
			{ label: 'Create Local Branch…', run: () => post({ type: 'createBranch', ref: b.fullName }) },
			{ label: 'Merge into Current Branch', run: () => post({ type: 'merge', ref: b.fullName }) },
			'-',
			{ label: 'Copy Branch Name', run: () => copy(b.fullName) },
		]);
	}
	function tagMenu(ev, t) {
		showMenu(ev, [
			{ label: 'Checkout', run: () => post({ type: 'checkoutDetached', hash: t.commit }) },
			{ label: 'Delete Tag…', run: () => post({ type: 'deleteTag', name: t.name }) },
			'-',
			{ label: 'Copy Tag Name', run: () => copy(t.name) },
		]);
	}
	function stashMenu(ev, s) {
		showMenu(ev, [
			{ label: 'Apply Stash', run: () => post({ type: 'applyStash', index: s.index }) },
			{ label: 'Pop Stash', run: () => post({ type: 'popStash', index: s.index }) },
			{ label: 'Drop Stash…', run: () => post({ type: 'dropStash', index: s.index, description: s.description }) },
		]);
	}

	function copy(text) {
		if (navigator.clipboard) { navigator.clipboard.writeText(text); }
	}

	function escapeHtml(s) {
		return String(s || '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
	}
	function formatDate(iso) {
		if (!iso) { return ''; }
		try { return new Date(iso).toLocaleString(); } catch { return iso; }
	}

	// -- resizers ------------------------------------------------------------
	setupResizer(document.getElementById('resizer-left'), delta => {
		const s = el.sidebar;
		const w = Math.max(140, Math.min(480, s.getBoundingClientRect().width + delta));
		s.style.width = w + 'px';
	}, 'x');
	setupResizer(document.getElementById('resizer-bottom'), delta => {
		const d = el.detail;
		const rect = d.getBoundingClientRect();
		const hgt = Math.max(90, Math.min(window.innerHeight - 160, rect.height - delta));
		d.style.height = hgt + 'px';
	}, 'y');

	function setupResizer(handle, apply, axis) {
		if (!handle) { return; }
		handle.addEventListener('mousedown', ev => {
			ev.preventDefault();
			let last = axis === 'x' ? ev.clientX : ev.clientY;
			const move = e => {
				const cur = axis === 'x' ? e.clientX : e.clientY;
				apply(cur - last);
				last = cur;
			};
			const up = () => { document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up); };
			document.addEventListener('mousemove', move);
			document.addEventListener('mouseup', up);
		});
	}

	// -- message handling ----------------------------------------------------
	window.addEventListener('message', ev => {
		const msg = ev.data;
		if (msg.type === 'state') {
			state = msg.state;
			detailCache.clear();
			if (selection && selection !== 'workingcopy' && !(state.graph || []).some(c => c.hash === selection)) {
				selection = null;
			}
			renderToolbar();
			renderSidebar();
			renderGraph();
			if (selection === 'workingcopy') { renderWorkingCopyDetail(); }
			else if (selection) { selectCommit(selection); }
			else { renderEmptyDetail(); }
		} else if (msg.type === 'commitDetails') {
			detailCache.set(msg.hash, { commit: msg.commit, files: msg.files });
			if (selection === msg.hash) { renderCommitDetail(detailCache.get(msg.hash)); }
		} else if (msg.type === 'commitDone') {
			// message box cleared by the subsequent state refresh
			if (selection === 'workingcopy') { /* re-rendered on state */ }
		}
	});

	function renderEmptyDetail() {
		clear(el.detail);
		el.detail.appendChild(h('div', { class: 'detail-empty', text: 'Select a commit to see its details, or the “Uncommitted changes” row to stage and commit.' }));
	}

	renderEmptyDetail();
	post({ type: 'ready' });
})();
