# Optional MiPi previews

After the usual root `pnpm install`, run these commands from the repository root only if you want Storybook.

```sh
npm --prefix design ci --ignore-scripts
npm --prefix design run storybook
```

Open the [welcome preview](http://127.0.0.1:6006/iframe.html?id=mipi--welcome-and-sign-in-concept&viewMode=story). Stop with Ctrl+C. Use only synthetic data. The welcome flow simulates sign-in. Toggle sender stamps to compare owner and bot inputs, try both approval decisions, or turn on preview notifications. Reload to reset.

After changing previews or syncing client changes, run `npm --prefix design run typecheck` to check stories and Storybook configuration against the client. The root checks do not type-check these files.

Run `npm --prefix design run build` for a disposable static preview in `design/dist`. Keep it local. No live agent, account or environment file is needed.

The independent package keeps Storybook out of normal pnpm installs. Keep React and React DOM aligned with the client when refreshing it. Removing this directory removes the trial.
