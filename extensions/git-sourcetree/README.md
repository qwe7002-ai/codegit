# Git Source Tree

A SourceTree-style graphical Git client built into the editor. It turns the
editor into a full-featured Git desktop client with a single webview panel that
combines the pieces you usually reach for in [SourceTree](https://www.sourcetreeapp.com/):

- **Commit graph** — an interactive, colour-laned history graph with branch, tag
  and HEAD decorations, author and relative date columns.
- **Reference sidebar** — local branches, remote branches, tags and stashes in a
  collapsible tree. Double-click a branch to check it out; right-click for more
  actions.
- **Working copy** — staged and unstaged changes with per-file stage / unstage /
  discard, plus a commit message box and *Commit* / *Commit & Push* buttons.
- **Commit details** — select any commit to see its metadata and the list of
  changed files; click a file to open the diff.
- **Toolbar** — Fetch, Pull, Push, Branch, Stash and Refresh.

The panel lives in its own **Source Tree** activity-bar container. It is powered
by the built-in `vscode.git` extension API, so it works with every repository the
editor already knows about, and supports multiple repositories through the
repository selector at the top of the panel.

## Commands

| Command | Description |
| --- | --- |
| `Source Tree: Open Source Tree` | Reveal the Source Tree panel |
| `Source Tree: Fetch` | Fetch from all remotes |
| `Source Tree: Pull` | Pull the current branch |
| `Source Tree: Push` | Push the current branch |
| `Source Tree: Refresh` | Reload the graph and working copy |

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `gitSourceTree.commitLimit` | `300` | Maximum number of commits loaded into the graph |
| `gitSourceTree.showRemoteBranches` | `true` | Include remote-tracking branches in the graph |
