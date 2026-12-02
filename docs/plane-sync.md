# GitHub and Plane sync

The Plane sync workflow runs scripts/plane-sync.ts from the default branch. Configure PLANE_PROJECT_ID as a bare UUID and PLANE_WORKSPACE_SLUG as the workspace slug. Set PLANE_API_KEY, CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET as repository secrets. The optional PLANE_BASE_URL defaults to https://plane.nuttydev.space.

GitHub issues are linked by external ID. Every run creates the Plane item when it is missing and applies the issue's current open or closed state, so a replaced workflow run still catches up. When an issue reopens, its Plane item returns to Todo if it was in a completed or cancelled state. An item already in progress stays there.

Same-repository pull requests identify tickets in their title or branch, or with an explicit closing keyword such as Fixes MIPI-94 in the body. Ready pull requests move those tickets to In Review, leaving items in completed states or already in In Review as they are. Merging moves them to Done, including when a later edit replaces the close.
