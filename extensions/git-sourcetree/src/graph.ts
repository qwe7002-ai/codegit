/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * A minimal commit shape used by the graph layout. Only the hash and the list
 * of parent hashes are required to place a commit in the lane grid.
 */
export interface GraphInputCommit {
	readonly hash: string;
	readonly parents: readonly string[];
}

/**
 * The layout for a single row of the history graph.
 */
export interface GraphRow {
	/** Column (lane) index in which the commit's node is drawn. */
	readonly column: number;
	/** Column index of each parent, in the same order as the commit's parents. */
	readonly parentColumns: number[];
	/**
	 * Columns occupied by an active lane *after* this commit has been processed.
	 * These are the vertical lines that continue down into the next row. The
	 * webview uses the previous row's `outgoing` as the current row's incoming
	 * lines, which keeps the rendering purely local to two adjacent rows.
	 */
	readonly outgoing: number[];
}

/**
 * Computes a stable-column lane layout for an ordered list of commits (newest
 * first, as returned by `git log`). Lanes keep their column for their whole
 * lifetime — a lane only frees its column when its commit is reached — so the
 * only diagonal segments are the short connectors between a node and its
 * parents. This mirrors the compact, readable style used by SourceTree.
 */
export function computeGraph(commits: readonly GraphInputCommit[]): GraphRow[] {
	const rows: GraphRow[] = [];

	// `lanes[i]` holds the hash of the commit expected to appear next in column
	// `i`, or `null` when the column is currently free and can be reused.
	const lanes: (string | null)[] = [];

	const firstFreeLane = (): number => {
		const free = lanes.indexOf(null);
		return free === -1 ? lanes.length : free;
	};

	for (const commit of commits) {
		// Find the column this commit belongs to. If no lane is expecting it, it
		// is a branch tip / detached root and gets a fresh column.
		let column = lanes.indexOf(commit.hash);
		if (column === -1) {
			column = firstFreeLane();
		}

		// The commit leaves its lane; its parents will take over lanes below.
		lanes[column] = null;

		const parentColumns: number[] = [];
		for (let i = 0; i < commit.parents.length; i++) {
			const parent = commit.parents[i];

			// A parent already expected in some lane means this commit merges into
			// (or continues) that existing line — reuse it.
			let pcol = lanes.indexOf(parent);
			if (pcol === -1) {
				// The first parent prefers to inherit this commit's own column so
				// that straight-line history stays in a single lane.
				if (i === 0 && lanes[column] === null) {
					pcol = column;
				} else {
					pcol = firstFreeLane();
				}
				lanes[pcol] = parent;
			}
			parentColumns.push(pcol);
		}

		// Trim trailing free lanes so the graph does not grow unbounded after a
		// burst of parallel branches collapses back together.
		while (lanes.length > 0 && lanes[lanes.length - 1] === null) {
			lanes.pop();
		}

		const outgoing: number[] = [];
		for (let i = 0; i < lanes.length; i++) {
			if (lanes[i] !== null) {
				outgoing.push(i);
			}
		}

		rows.push({ column, parentColumns, outgoing });
	}

	return rows;
}
