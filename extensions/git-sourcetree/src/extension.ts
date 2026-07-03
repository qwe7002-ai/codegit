/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import * as cp from 'child_process';
import { API, Change, ForcePushMode, GitExtension, Ref, RefType, Repository, Status } from './typings/git';
import { computeGraph, GraphInputCommit } from './graph';

let outputChannel: vscode.LogOutputChannel;

/** Git's canonical empty-tree object hash, used to diff root commits. */
const EMPTY_TREE_HASH = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

export function activate(context: vscode.ExtensionContext): void {
	outputChannel = vscode.window.createOutputChannel('Git Source Tree', { log: true });
	context.subscriptions.push(outputChannel);

	const gitExtension = vscode.extensions.getExtension<GitExtension>('vscode.git');
	if (!gitExtension) {
		outputChannel.error('The built-in Git extension (vscode.git) is not available.');
		return;
	}

	const activateProvider = (api: API) => {
		const provider = new SourceTreeViewProvider(context, api);
		context.subscriptions.push(
			vscode.window.registerWebviewViewProvider(SourceTreeViewProvider.viewType, provider, {
				webviewOptions: { retainContextWhenHidden: true }
			})
		);
		context.subscriptions.push(
			vscode.commands.registerCommand('gitSourceTree.open', () => vscode.commands.executeCommand('gitSourceTree.view.focus')),
			vscode.commands.registerCommand('gitSourceTree.refresh', () => provider.refresh()),
			vscode.commands.registerCommand('gitSourceTree.fetch', () => provider.runRepoAction(repo => repo.fetch({ all: true, prune: true }), 'Fetching…')),
			vscode.commands.registerCommand('gitSourceTree.pull', () => provider.runRepoAction(repo => repo.pull(), 'Pulling…')),
			vscode.commands.registerCommand('gitSourceTree.push', () => provider.runRepoAction(repo => repo.push(), 'Pushing…')),
		);
	};

	if (gitExtension.isActive) {
		activateProvider(gitExtension.exports.getAPI(1));
	} else {
		gitExtension.activate().then(ext => activateProvider(ext.getAPI(1)));
	}
}

export function deactivate(): void { /* nothing to clean up beyond subscriptions */ }

interface FileEntry {
	readonly path: string;
	readonly uri: string;
	readonly originalUri: string;
	/** Single-letter status for display (M, A, D, …). */
	readonly status: string;
	/** Raw numeric `Status` enum value, used by the backend to pick a diff. */
	readonly code: number;
	readonly statusText: string;
	readonly section: 'staged' | 'unstaged' | 'merge';
}

class SourceTreeViewProvider implements vscode.WebviewViewProvider {

	static readonly viewType = 'gitSourceTree.view';

	private view?: vscode.WebviewView;
	private repoIndex = 0;
	private readonly disposables: vscode.Disposable[] = [];
	private readonly repoListeners: vscode.Disposable[] = [];
	private refreshTimer?: NodeJS.Timeout;

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly api: API,
	) {
		this.disposables.push(
			api.onDidOpenRepository(() => this.onRepositoriesChanged()),
			api.onDidCloseRepository(() => this.onRepositoriesChanged()),
		);
		context.subscriptions.push(new vscode.Disposable(() => this.dispose()));
		this.bindActiveRepository();
	}

	resolveWebviewView(webviewView: vscode.WebviewView): void {
		this.view = webviewView;
		webviewView.webview.options = {
			enableScripts: true,
			localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'media')],
		};
		webviewView.webview.html = this.getHtml(webviewView.webview);
		webviewView.webview.onDidReceiveMessage(msg => this.handleMessage(msg), undefined, this.disposables);
		webviewView.onDidChangeVisibility(() => { if (webviewView.visible) { this.refresh(); } }, undefined, this.disposables);
		this.refresh();
	}

	// -- repository tracking ------------------------------------------------

	private get repositories(): Repository[] {
		return this.api.repositories;
	}

	private get repo(): Repository | undefined {
		return this.repositories[this.repoIndex];
	}

	private onRepositoriesChanged(): void {
		if (this.repoIndex >= this.repositories.length) {
			this.repoIndex = 0;
		}
		this.bindActiveRepository();
		this.scheduleRefresh();
	}

	private bindActiveRepository(): void {
		this.repoListeners.forEach(d => d.dispose());
		this.repoListeners.length = 0;
		const repo = this.repo;
		if (repo) {
			this.repoListeners.push(
				repo.state.onDidChange(() => this.scheduleRefresh()),
				repo.ui.onDidChange(() => this.scheduleRefresh()),
			);
		}
	}

	private scheduleRefresh(): void {
		if (this.refreshTimer) {
			clearTimeout(this.refreshTimer);
		}
		this.refreshTimer = setTimeout(() => { void this.refresh(); }, 250);
	}

	// -- actions ------------------------------------------------------------

	async runRepoAction(action: (repo: Repository) => Promise<unknown>, progressTitle: string): Promise<void> {
		const repo = this.repo;
		if (!repo) {
			void vscode.window.showInformationMessage('No Git repository is open.');
			return;
		}
		try {
			await vscode.window.withProgress({ location: { viewId: SourceTreeViewProvider.viewType }, title: progressTitle }, () => action(repo));
		} catch (err) {
			this.reportError(err);
		} finally {
			await this.refresh();
		}
	}

	private reportError(err: unknown): void {
		const message = err instanceof Error ? err.message : String(err);
		outputChannel.error(message);
		void vscode.window.showErrorMessage(`Git Source Tree: ${message}`);
	}

	private post(message: unknown): void {
		void this.view?.webview.postMessage(message);
	}

	private async handleMessage(msg: any): Promise<void> {
		try {
			switch (msg?.type) {
				case 'ready':
				case 'refresh':
					await this.refresh();
					break;
				case 'selectRepo':
					this.repoIndex = Math.max(0, Math.min(this.repositories.length - 1, Number(msg.index) || 0));
					this.bindActiveRepository();
					await this.refresh();
					break;
				case 'checkout':
					await this.runRepoAction(repo => repo.checkout(msg.ref), `Checking out ${msg.ref}…`);
					break;
				case 'checkoutDetached':
					await this.runRepoAction(repo => repo.checkout(msg.hash), `Checking out ${short(msg.hash)}…`);
					break;
				case 'createBranch':
					await this.createBranch(msg.ref);
					break;
				case 'deleteBranch':
					await this.deleteBranch(msg.name, !!msg.remote);
					break;
				case 'merge':
					await this.runRepoAction(repo => repo.merge(msg.ref), `Merging ${msg.ref}…`);
					break;
				case 'rebase':
					await this.runRepoAction(repo => repo.rebase(msg.ref), `Rebasing onto ${msg.ref}…`);
					break;
				case 'createTag':
					await this.createTag(msg.hash);
					break;
				case 'deleteTag':
					await this.runRepoAction(repo => repo.deleteTag(msg.name), `Deleting tag ${msg.name}…`);
					break;
				case 'stage':
					await this.runRepoAction(repo => repo.add(msg.paths), 'Staging…');
					break;
				case 'unstage':
					await this.runRepoAction(repo => repo.revert(msg.paths), 'Unstaging…');
					break;
				case 'discard':
					await this.discard(msg.paths);
					break;
				case 'commit':
					await this.commit(msg.message, { amend: !!msg.amend, push: !!msg.push });
					break;
				case 'fetch':
					await this.runRepoAction(repo => repo.fetch({ all: true, prune: true }), 'Fetching…');
					break;
				case 'pull':
					await this.runRepoAction(repo => repo.pull(), 'Pulling…');
					break;
				case 'push':
					await this.runRepoAction(repo => repo.push(undefined, undefined, msg.setUpstream ?? false, msg.force ? ForcePushMode.ForceWithLease : undefined), 'Pushing…');
					break;
				case 'createStash':
					await this.createStash();
					break;
				case 'applyStash':
					await this.runRepoAction(repo => repo.applyStash(msg.index), 'Applying stash…');
					break;
				case 'popStash':
					await this.runRepoAction(repo => repo.popStash(msg.index), 'Popping stash…');
					break;
				case 'dropStash':
					await this.dropStash(msg.index, msg.description);
					break;
				case 'openChange':
					await this.openWorkingTreeDiff(msg.uri, msg.originalUri, msg.section, msg.status);
					break;
				case 'showCommit':
					await this.sendCommitDetails(msg.hash);
					break;
				case 'openCommitFile':
					await this.openCommitFileDiff(msg.hash, msg.uri, msg.originalUri, msg.status);
					break;
				default:
					break;
			}
		} catch (err) {
			this.reportError(err);
		}
	}

	private async createBranch(ref?: string): Promise<void> {
		const repo = this.repo;
		if (!repo) { return; }
		const name = await vscode.window.showInputBox({ prompt: 'New branch name', placeHolder: 'feature/my-branch' });
		if (!name) { return; }
		await this.runRepoAction(r => r.createBranch(name, true, ref), `Creating branch ${name}…`);
	}

	private async deleteBranch(name: string, remote: boolean): Promise<void> {
		if (remote) {
			void vscode.window.showInformationMessage('Deleting remote branches is not supported from Source Tree.');
			return;
		}
		const choice = await vscode.window.showWarningMessage(`Delete branch '${name}'?`, { modal: true }, 'Delete', 'Force Delete');
		if (!choice) { return; }
		await this.runRepoAction(repo => repo.deleteBranch(name, choice === 'Force Delete'), `Deleting branch ${name}…`);
	}

	private async createTag(hash: string): Promise<void> {
		const name = await vscode.window.showInputBox({ prompt: 'Tag name' });
		if (!name) { return; }
		const message = await vscode.window.showInputBox({ prompt: 'Tag message (optional)' }) ?? '';
		await this.runRepoAction(repo => repo.tag(name, message, hash), `Tagging ${short(hash)}…`);
	}

	private async discard(paths: string[]): Promise<void> {
		const choice = await vscode.window.showWarningMessage(
			paths.length === 1 ? `Discard changes in '${paths[0]}'?` : `Discard changes in ${paths.length} files?`,
			{ modal: true }, 'Discard');
		if (choice !== 'Discard') { return; }
		await this.runRepoAction(repo => repo.clean(paths), 'Discarding…');
	}

	private async commit(message: string, opts: { amend: boolean; push: boolean }): Promise<void> {
		const repo = this.repo;
		if (!repo) { return; }
		if (!message.trim() && !opts.amend) {
			void vscode.window.showWarningMessage('Please enter a commit message.');
			return;
		}
		await this.runRepoAction(async r => {
			await r.commit(message, { amend: opts.amend });
			if (opts.push) {
				await r.push();
			}
		}, opts.push ? 'Committing & pushing…' : 'Committing…');
		this.post({ type: 'commitDone' });
	}

	private async createStash(): Promise<void> {
		const message = await vscode.window.showInputBox({ prompt: 'Stash message (optional)' });
		if (message === undefined) { return; }
		const includeUntracked = await vscode.window.showQuickPick(['No', 'Yes'], { placeHolder: 'Include untracked files?' });
		if (includeUntracked === undefined) { return; }
		await this.runRepoAction(repo => repo.createStash({ message: message || undefined, includeUntracked: includeUntracked === 'Yes' }), 'Stashing…');
	}

	private async dropStash(index: number, description: string): Promise<void> {
		const choice = await vscode.window.showWarningMessage(`Drop stash '${description}'?`, { modal: true }, 'Drop');
		if (choice !== 'Drop') { return; }
		await this.runRepoAction(repo => repo.dropStash(index), 'Dropping stash…');
	}

	// -- diffs --------------------------------------------------------------

	private async openWorkingTreeDiff(uriString: string, originalUriString: string, section: string, status: number): Promise<void> {
		const uri = vscode.Uri.parse(uriString);
		const original = vscode.Uri.parse(originalUriString);
		const name = uri.path.split('/').pop() ?? uri.path;

		if (status === Status.UNTRACKED || status === Status.INTENT_TO_ADD) {
			await vscode.commands.executeCommand('vscode.open', uri);
			return;
		}
		if (status === Status.DELETED || status === Status.INDEX_DELETED) {
			const left = this.api.toGitUri(original, section === 'staged' ? 'HEAD' : '~');
			await vscode.commands.executeCommand('vscode.open', left);
			return;
		}

		if (section === 'staged') {
			// Index vs HEAD.
			const left = this.api.toGitUri(original, 'HEAD');
			const right = this.api.toGitUri(uri, '~');
			await vscode.commands.executeCommand('vscode.diff', left, right, `${name} (Staged)`);
		} else {
			// Working tree vs index/HEAD.
			const left = this.api.toGitUri(original, '~');
			await vscode.commands.executeCommand('vscode.diff', left, uri, `${name} (Working Tree)`);
		}
	}

	private async openCommitFileDiff(hash: string, uriString: string, originalUriString: string, status: number): Promise<void> {
		const uri = vscode.Uri.parse(uriString);
		const original = vscode.Uri.parse(originalUriString);
		const name = uri.path.split('/').pop() ?? uri.path;
		const parent = `${hash}^`;

		if (status === Status.INDEX_ADDED || status === Status.ADDED_BY_US || status === Status.UNTRACKED) {
			await vscode.commands.executeCommand('vscode.open', this.api.toGitUri(uri, hash));
			return;
		}
		if (status === Status.DELETED || status === Status.INDEX_DELETED) {
			await vscode.commands.executeCommand('vscode.open', this.api.toGitUri(original, parent));
			return;
		}
		const left = this.api.toGitUri(original, parent);
		const right = this.api.toGitUri(uri, hash);
		await vscode.commands.executeCommand('vscode.diff', left, right, `${name} (${short(hash)})`);
	}

	private async sendCommitDetails(hash: string): Promise<void> {
		const repo = this.repo;
		if (!repo) { return; }
		try {
			const [commit, changes] = await Promise.all([
				repo.getCommit(hash),
				this.getCommitChanges(repo, hash),
			]);
			this.post({
				type: 'commitDetails',
				hash,
				commit: {
					hash: commit.hash,
					message: commit.message,
					authorName: commit.authorName,
					authorEmail: commit.authorEmail,
					authorDate: commit.authorDate?.toISOString(),
					commitDate: commit.commitDate?.toISOString(),
					parents: commit.parents,
				},
				files: changes,
			});
		} catch (err) {
			this.reportError(err);
		}
	}

	private async getCommitChanges(repo: Repository, hash: string): Promise<Array<{ path: string; uri: string; originalUri: string; status: string; code: number; statusText: string }>> {
		let changes: Change[] = [];
		try {
			changes = await repo.diffBetween(`${hash}^`, hash);
		} catch {
			// Root commit: diff against Git's well-known empty-tree object.
			try {
				changes = await repo.diffBetween(EMPTY_TREE_HASH, hash);
			} catch {
				changes = [];
			}
		}
		return changes.map(c => ({
			path: vscode.workspace.asRelativePath(c.uri, false),
			uri: c.uri.toString(),
			originalUri: (c.originalUri ?? c.uri).toString(),
			status: statusLetter(c.status),
			code: c.status,
			statusText: statusText(c.status),
		}));
	}

	// -- state --------------------------------------------------------------

	async refresh(): Promise<void> {
		if (!this.view) { return; }
		const repo = this.repo;
		if (!repo) {
			this.post({ type: 'state', state: { repositories: [], currentRepo: -1 } });
			return;
		}

		try {
			const config = vscode.workspace.getConfiguration('gitSourceTree');
			const limit = config.get<number>('commitLimit', 300);

			const [commits, refs, stashes] = await Promise.all([
				repo.log({ maxEntries: limit }),
				repo.getRefs({}),
				this.getStashes(repo),
			]);

			const refsByCommit = this.indexRefs(repo, refs);
			const graph = computeGraph(commits.map<GraphInputCommit>(c => ({ hash: c.hash, parents: c.parents })));

			const graphCommits = commits.map((c, i) => ({
				hash: c.hash,
				shortHash: short(c.hash),
				subject: (c.message.split('\n')[0] || '').trim(),
				authorName: c.authorName ?? '',
				authorEmail: c.authorEmail ?? '',
				date: (c.authorDate ?? c.commitDate)?.toISOString(),
				relativeDate: relativeDate(c.authorDate ?? c.commitDate),
				column: graph[i].column,
				parentColumns: graph[i].parentColumns,
				outgoing: graph[i].outgoing,
				refs: refsByCommit.get(c.hash) ?? [],
			}));

			const head = repo.state.HEAD;
			const state = {
				repositories: this.repositories.map((r, index) => ({ index, name: basename(r.rootUri.fsPath), path: r.rootUri.fsPath })),
				currentRepo: this.repoIndex,
				head: head ? {
					name: head.name ?? (head.commit ? short(head.commit) : 'HEAD'),
					detached: !head.name,
					commit: head.commit,
					upstream: head.upstream ? `${head.upstream.remote}/${head.upstream.name}` : undefined,
					ahead: head.ahead ?? 0,
					behind: head.behind ?? 0,
				} : undefined,
				refs: this.buildRefTree(repo, refs, stashes),
				workingTree: this.buildWorkingTree(repo),
				graph: graphCommits,
				commitCount: commits.length,
				hasMore: commits.length >= limit,
			};
			this.post({ type: 'state', state });
		} catch (err) {
			this.reportError(err);
		}
	}

	private indexRefs(repo: Repository, refs: Ref[]): Map<string, Array<{ name: string; type: string; current: boolean }>> {
		const map = new Map<string, Array<{ name: string; type: string; current: boolean }>>();
		const headName = repo.state.HEAD?.name;
		const add = (hash: string | undefined, entry: { name: string; type: string; current: boolean }) => {
			if (!hash) { return; }
			const list = map.get(hash) ?? [];
			list.push(entry);
			map.set(hash, list);
		};
		for (const ref of refs) {
			if (!ref.name) { continue; }
			if (ref.type === RefType.Head) {
				add(ref.commit, { name: ref.name, type: 'head', current: ref.name === headName });
			} else if (ref.type === RefType.RemoteHead) {
				add(ref.commit, { name: ref.name, type: 'remote', current: false });
			} else if (ref.type === RefType.Tag) {
				add(ref.commit, { name: ref.name, type: 'tag', current: false });
			}
		}
		return map;
	}

	private buildRefTree(repo: Repository, refs: Ref[], stashes: Array<{ index: number; description: string }>) {
		const headName = repo.state.HEAD?.name;
		const locals: Array<{ name: string; commit?: string; current: boolean; ahead: number; behind: number }> = [];
		const remotes = new Map<string, Array<{ name: string; fullName: string; commit?: string }>>();
		const tags: Array<{ name: string; commit?: string }> = [];

		for (const ref of refs) {
			if (!ref.name) { continue; }
			if (ref.type === RefType.Head) {
				locals.push({ name: ref.name, commit: ref.commit, current: ref.name === headName, ahead: 0, behind: 0 });
			} else if (ref.type === RefType.RemoteHead && ref.remote) {
				const list = remotes.get(ref.remote) ?? [];
				const shortName = ref.name.startsWith(`${ref.remote}/`) ? ref.name.slice(ref.remote.length + 1) : ref.name;
				list.push({ name: shortName, fullName: ref.name, commit: ref.commit });
				remotes.set(ref.remote, list);
			} else if (ref.type === RefType.Tag) {
				tags.push({ name: ref.name, commit: ref.commit });
			}
		}

		const head = repo.state.HEAD;
		if (head?.name) {
			const local = locals.find(l => l.name === head.name);
			if (local) { local.ahead = head.ahead ?? 0; local.behind = head.behind ?? 0; }
		}

		locals.sort((a, b) => a.name.localeCompare(b.name));
		tags.sort((a, b) => b.name.localeCompare(a.name));

		return {
			localBranches: locals,
			remotes: [...remotes.entries()].map(([name, branches]) => ({
				name,
				branches: branches.sort((a, b) => a.name.localeCompare(b.name)),
			})).sort((a, b) => a.name.localeCompare(b.name)),
			tags,
			stashes,
		};
	}

	private buildWorkingTree(repo: Repository): { staged: FileEntry[]; unstaged: FileEntry[]; merge: FileEntry[] } {
		const toEntry = (c: Change, section: FileEntry['section']): FileEntry => ({
			path: vscode.workspace.asRelativePath(c.uri, false),
			uri: c.uri.toString(),
			originalUri: (c.originalUri ?? c.uri).toString(),
			status: statusLetter(c.status),
			code: c.status,
			statusText: statusText(c.status),
			section,
		});
		const staged = repo.state.indexChanges.map(c => toEntry(c, 'staged'));
		const unstaged = [
			...repo.state.workingTreeChanges,
			...repo.state.untrackedChanges,
		].map(c => toEntry(c, 'unstaged'));
		const merge = repo.state.mergeChanges.map(c => toEntry(c, 'merge'));
		return { staged, unstaged, merge };
	}

	private async getStashes(repo: Repository): Promise<Array<{ index: number; description: string; branch?: string }>> {
		try {
			const out = await runGit(this.api.git.path, repo.rootUri.fsPath, ['stash', 'list', '--format=%gd%x00%gs']);
			return out.split('\n').filter(Boolean).map((line, i) => {
				const [ref, subject] = line.split('\0');
				const match = /stash@\{(\d+)\}/.exec(ref);
				const index = match ? Number(match[1]) : i;
				return { index, description: (subject ?? ref).trim() };
			});
		} catch {
			return [];
		}
	}

	// -- html ---------------------------------------------------------------

	private getHtml(webview: vscode.Webview): string {
		const nonce = getNonce();
		const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'main.js'));
		const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'main.css'));
		const csp = [
			`default-src 'none'`,
			`img-src ${webview.cspSource} https: data:`,
			`style-src ${webview.cspSource} 'unsafe-inline'`,
			`script-src 'nonce-${nonce}'`,
			`font-src ${webview.cspSource}`,
		].join('; ');

		return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="UTF-8">
	<meta http-equiv="Content-Security-Policy" content="${csp}">
	<meta name="viewport" content="width=device-width, initial-scale=1.0">
	<link href="${styleUri}" rel="stylesheet">
	<title>Source Tree</title>
</head>
<body>
	<div id="app">
		<div id="toolbar">
			<select id="repo-select" title="Repository"></select>
			<span id="head-info"></span>
			<span class="spacer"></span>
			<button class="tool" data-action="fetch" title="Fetch">Fetch</button>
			<button class="tool" data-action="pull" title="Pull"><span id="behind-badge" class="badge"></span>Pull</button>
			<button class="tool" data-action="push" title="Push"><span id="ahead-badge" class="badge"></span>Push</button>
			<button class="tool" data-action="branch" title="New branch">Branch</button>
			<button class="tool" data-action="stash" title="Stash changes">Stash</button>
			<button class="tool" data-action="refresh" title="Refresh">⟳</button>
		</div>
		<div id="body">
			<aside id="sidebar"></aside>
			<div id="resizer-left" class="resizer"></div>
			<main id="center">
				<div id="graph-wrap"><div id="graph"></div></div>
				<div id="resizer-bottom" class="resizer horizontal"></div>
				<section id="detail"></section>
			</main>
		</div>
	</div>
	<script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
	}

	dispose(): void {
		this.disposables.forEach(d => d.dispose());
		this.repoListeners.forEach(d => d.dispose());
		if (this.refreshTimer) { clearTimeout(this.refreshTimer); }
	}
}

// -- helpers ----------------------------------------------------------------

function runGit(gitPath: string, cwd: string, args: string[]): Promise<string> {
	return new Promise((resolve, reject) => {
		cp.execFile(gitPath, args, { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
			if (err) { reject(err); } else { resolve(stdout); }
		});
	});
}

function short(hash?: string): string {
	return hash ? hash.slice(0, 8) : '';
}

function basename(p: string): string {
	const parts = p.replace(/[\\/]+$/, '').split(/[\\/]/);
	return parts[parts.length - 1] || p;
}

function statusLetter(status: Status): string {
	switch (status) {
		case Status.INDEX_MODIFIED:
		case Status.MODIFIED:
		case Status.BOTH_MODIFIED: return 'M';
		case Status.INDEX_ADDED:
		case Status.INTENT_TO_ADD:
		case Status.BOTH_ADDED:
		case Status.ADDED_BY_US:
		case Status.ADDED_BY_THEM: return 'A';
		case Status.INDEX_DELETED:
		case Status.DELETED:
		case Status.BOTH_DELETED:
		case Status.DELETED_BY_US:
		case Status.DELETED_BY_THEM: return 'D';
		case Status.INDEX_RENAMED:
		case Status.INTENT_TO_RENAME: return 'R';
		case Status.INDEX_COPIED: return 'C';
		case Status.UNTRACKED: return 'U';
		case Status.IGNORED: return 'I';
		case Status.TYPE_CHANGED: return 'T';
		default: return '?';
	}
}

function statusText(status: Status): string {
	switch (statusLetter(status)) {
		case 'M': return 'Modified';
		case 'A': return 'Added';
		case 'D': return 'Deleted';
		case 'R': return 'Renamed';
		case 'C': return 'Copied';
		case 'U': return 'Untracked';
		case 'I': return 'Ignored';
		case 'T': return 'Type changed';
		default: return 'Changed';
	}
}

function relativeDate(date?: Date): string {
	if (!date) { return ''; }
	const seconds = Math.round((Date.now() - date.getTime()) / 1000);
	if (seconds < 60) { return 'just now'; }
	const minutes = Math.round(seconds / 60);
	if (minutes < 60) { return `${minutes}m ago`; }
	const hours = Math.round(minutes / 60);
	if (hours < 24) { return `${hours}h ago`; }
	const days = Math.round(hours / 24);
	if (days < 30) { return `${days}d ago`; }
	const months = Math.round(days / 30);
	if (months < 12) { return `${months}mo ago`; }
	return `${Math.round(months / 12)}y ago`;
}

function getNonce(): string {
	let text = '';
	const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
	for (let i = 0; i < 32; i++) {
		text += chars.charAt(Math.floor(Math.random() * chars.length));
	}
	return text;
}
