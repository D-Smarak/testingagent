#!/usr/bin/env bash
# Port the owner-approved correlation commit between local checkouts without a remote push.
set -euo pipefail
umask 077
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
branch=testingagent/phase-a-correlation-logging
approved_patch=9105f92658e583198b28d35881d47b09da849ed4

approved_paths() {
  local count=0
  while IFS= read -r file; do
    case "$file" in
      Nepolive/middleware/testingagent_run.py|Nepolive/middleware/test_testingagent_run.py|Nepolive/settings/__init__.py|Nepolive/settings/logging.py) ;;
      *) echo 'Patch includes a path outside the approved correlation change.' >&2; return 1 ;;
    esac
    count=$((count + 1))
  done
  [[ "$count" == 4 ]]
}

case "${1:-}" in
  export)
    [[ $# == 3 ]] || { echo 'Usage: export <server-repo> <patch-file>' >&2; exit 2; }
    commit="$(git -C "$2" rev-parse --verify "refs/heads/$branch^{commit}")"
    git -C "$2" diff-tree --no-commit-id --name-only -r "$commit" | approved_paths
    digest="$(git -C "$2" show --format= --no-ext-diff --no-renames "$commit" | git patch-id --stable | cut -d' ' -f1)"
    [[ "$digest" == "$approved_patch" ]] || { echo 'Branch tip differs from the owner-approved correlation patch.' >&2; exit 2; }
    base="$(git -C "$2" rev-parse "$commit^")"
    (set -o noclobber; git -C "$2" format-patch -1 --base="$base" --stdout "$commit" > "$3")
    ;;
  apply)
    [[ $# == 3 ]] || { echo 'Usage: apply <server-repo> <patch-file>' >&2; exit 2; }
    repo="$(cd "$2" && pwd -P)"
    patch="$(cd "$(dirname "$3")" && pwd -P)/$(basename "$3")"
    git -C "$repo" apply --numstat -- "$patch" | cut -f3 | approved_paths
    digest="$(git patch-id --stable < "$patch" | cut -d' ' -f1)"
    [[ "$digest" == "$approved_patch" ]] || { echo 'Patch differs from the owner-approved correlation change.' >&2; exit 2; }
    base="$(sed -nE 's/^base-commit: ([a-f0-9]{40})$/\1/p' "$patch")"
    [[ -n "$base" ]] && git -C "$repo" cat-file -e "$base^{commit}" || {
      echo 'The recorded base commit must be available in the destination repository.' >&2
      exit 2
    }
    worktree="$root/.state/worktrees/nepolive-server-correlation"
    if git -C "$repo" show-ref --verify --quiet "refs/heads/$branch"; then
      echo 'The approved branch already exists. Inspect it and reuse its worktree.' >&2
      exit 2
    fi
    mkdir -p "$(dirname "$worktree")"
    git -C "$repo" worktree add -b "$branch" "$worktree" "$base"
    if ! git -C "$worktree" am --3way -- "$patch"; then
      git -C "$worktree" am --abort
      echo 'Patch application failed. The dedicated worktree is available for inspection.' >&2
      exit 1
    fi
    printf 'Correlation patch applied in %s\n' "$worktree"
    ;;
  *)
    echo 'Usage: export-nepolive-worktree-patch.sh export|apply <server-repo> <patch-file>' >&2
    exit 2
    ;;
esac
