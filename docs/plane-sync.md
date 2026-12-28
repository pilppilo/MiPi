# GitHub and Plane sync

The Plane sync workflow runs scripts/plane-sync.ts from the default branch. Configure PLANE_PROJECT_ID as a bare UUID and PLANE_WORKSPACE_SLUG as the workspace slug. Set PLANE_API_KEY, CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET as repository secrets: a pull request's run can't use the `staging` or `production` Environment, which accept only `main`. Any branch's workflow can read them, so the Access service token here must be one of its own, allowed only on Plane and never a lane's: a lane takes its own token as admin. The optional PLANE_BASE_URL defaults to https://plane.nuttydev.space.

GitHub issues are linked by external ID. Every run creates the Plane item when it is missing and applies the issue's current open or closed state, so a replaced workflow run still catches up. When an issue reopens, its Plane item returns to Todo if it was in a completed or cancelled state. An item already in progress stays there.

Only same-repository pull requests into the default branch (`main`) count. One into `mdist` or another feature branch changes nothing in Plane, whatever it names; when it is retargeted to `main`, it counts from then on. The script checks this itself, because the workflow file of a pull request comes from its target branch while the script always comes from `main`.

A pull request identifies tickets in its title or branch, or with an explicit closing keyword such as Fixes MIPI-94 in the body:

- **Ready for review:** those tickets move to In Review. A ticket in a completed or cancelled state stays as it is. Drafts, and pull requests closed without merging, change nothing.
- **Merged:** each ticket gets one "Merged in" comment and keeps its state. Merging never sets Done, since a staging check or further parts may be left. Who sets it, and when, is in `AGENTS.md`.
