# GitHub → Plane sync for MiPi

Copies two files into `pilppilo/MiPi`:

- `.github/workflows/plane-sync.yml`
- `.github/scripts/plane-sync.sh`

The workflow creates or updates work items in your self-hosted Plane at `https://plane.nuttydev.space` when GitHub issues change, and moves `MIPI-<n>` items mentioned in a pull request when it opens or merges.

It does not push itself. After you add the secrets and variables below, copy those two files into the repo and commit them.

## 1. Cloudflare Access service token

Create a token just for this workflow, so you can revoke it without breaking anything else.

1. In [Zero Trust](https://one.dash.cloudflare.com), go to **Access**, then **Service credentials** (sometimes labeled **Service Auth**), and create a token named `github-actions`.
2. Copy the **Client ID** and **Client Secret**. You will only see the secret once.
3. Open the Access application that gates `plane.nuttydev.space`.
4. Add a policy named `GitHub Actions`, with action **Service Auth**, include **Service Token**, and pick `github-actions`.
5. Save. Keep your existing email-login policy as well.

Every API call from GitHub must send `CF-Access-Client-Id` and `CF-Access-Client-Secret`. Without them, Access returns a login redirect and the workflow fails.

## 2. Plane API key

In Plane, go to **Profile settings**, then **Personal Access Tokens**, and create a token. You also need:

- **Workspace slug** — the path segment in your Plane URL, for example `https://plane.nuttydev.space/your-slug/...`.
- **Project ID** — the MIPI project's UUID. The easiest way to get it is:

```bash
curl -sS --fail-with-body \
  -H "X-API-Key: $PLANE_API_KEY" \
  -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" \
  -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" \
  "https://plane.nuttydev.space/api/v1/workspaces/YOUR_SLUG/projects/" \
  | jq '.results[]? // .[] | {name, identifier, id}'
```

Look for `"identifier": "MIPI"` and copy `id`.

## 3. GitHub secrets and variables

In the MiPi repo, go to **Settings**, then **Secrets and variables**, then **Actions**.

Secrets:

- `PLANE_API_KEY`
- `CF_ACCESS_CLIENT_ID`
- `CF_ACCESS_CLIENT_SECRET`

Repository variables:

- `PLANE_WORKSPACE_SLUG`
- `PLANE_PROJECT_ID`
- `PLANE_BASE_URL` — optional, defaults to `https://plane.nuttydev.space`

## 4. Copy the files and test

Commit the two files above onto the default branch, then open a test issue.

You should see a new work item in the MIPI project, with the issue title, the issue body, and a link back to GitHub. The workflow comments `Tracked in Plane as MIPI-N` on the issue.

Closing the issue moves that item to Done. Reopening it moves it back to Todo (or Backlog if there is no Todo). Editing the issue updates the Plane title.

On a pull request, the workflow looks for `MIPI-<n>` in the PR title, body, and branch name. Opening the PR moves those items to a state named **In Review** if one exists (group `started`); otherwise it leaves them. Merging the PR moves them to Done and comments a link to the PR on each Plane item.

## Notes

- The workflow checks out the default branch before running the script, so a pull request cannot swap in a different script and read your secrets.
- Plane Community Edition 1.5.x accepts both `/api/v1/.../work-items/` and the older `/issues/` paths. This script uses `/work-items/`, as in the current v1 docs.
