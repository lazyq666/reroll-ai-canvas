# Agent instructions

- Work in the current local worktree and branch unless the user explicitly asks for a new worktree/branch.
- Track bugs, requirements, and tasks in Linear (search before creating; do not require GitHub Issues).
- Write English UI copy in concise native sentence case, preserve product names, and verify layout fit.
- Run checks before finishing: `node static/js/i18n/validate-i18n.js`, `python3 scripts/sync_frontend_assets.py --check`, `python3 scripts/lint_repo_contracts.py`.
