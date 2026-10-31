# pi-config

My [pi](https://pi.dev) coding-agent configuration (`~/.pi/agent`).

- `settings.json` — packages, default model, subagent model overrides
- `themes/mossgrave.json` — dark-fantasy / dungeon-synth theme (dull moss, lime runes, parchment)

## Restore on a new machine

```bash
cd ~/.pi/agent
git init && git remote add origin https://github.com/Pseudohedron/pi-config.git
git fetch && git checkout -f -t origin/main
```

Then restart pi; packages listed in `settings.json` install on startup. Log in again (`/login`) — credentials are intentionally not tracked.
