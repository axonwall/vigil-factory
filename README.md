# Axonwall Factory (vigil-factory fork)

The software factory configured to build [Axonwall](https://github.com/axonwall/axonwall).

An open-source project gets more feedback than its maintainers can act on, and the
gap widens as the project grows. This factory is how we keep up with it: agents
groom every issue, build what is worth building, and review every pull request the
community opens. It is opinionated about how they do that. The main opinion is that a
change is proven by running it, so an agent verifies its change through the repo's
real checks before calling the work done, and does not lean on review alone.

The engine works with any GitHub repository. What makes this copy Axonwall's is three
files: `factory.config.json`, which points it at `axonwall/axonwall`,
`principles.md`, which says what Axonwall is and what is worth building for it, and
`verify.md`, which defines how changes are verified.

<p align="center"><img src="docs/flow.svg" alt="Issues are groomed, implemented, and looped through CI until green, then merged by a person; environment, review, deps, security and simplify run alongside every tick." width="100%"></p>

## What it does

- **Grooms the backlog.** Each issue is judged against `principles.md` before
  anything is built. The verdict is a label plus a signed comment on the issue. Edit
  the issue or reply to it and it is judged again.
- **Builds groomed issues.** A fresh coding agent (a Cursor cloud agent or a local
  Claude Code session) takes the issue, builds it without unit or integration tests,
  tests the change live, and opens a PR that lists what it verified and what it did not. When CI
  fails, the failing checks go back to the same agent to fix.
- **Works toward a goal.** Optionally, an issue labelled `factory:goal` is a direction in
  one line, with no breakdown. Each tick one agent reads what earlier passes landed and
  opens one PR carrying as much of what is still missing as one run can build and verify.
  The review phase judges it like any PR, and the next pass starts from what merged.
- **Finishes outside PRs.** A contributor's PR is reviewed against the same
  principles, verified the same way, fixed on its own branch (any unit or integration
  tests it carries are deleted there), and then merged or closed with a reason.
- **Keeps the repo healthy.** Further agents batch Dependabot updates, fix security
  alerts, and repair the sandbox when an agent could not run a check it needed. An
  optional agent opens PRs that only remove code.
- **Leaves the throttle with people.** A person merges what the factory builds, and
  one number (`maxConcurrentJobs`) sets how much work can be in flight at once.

State lives on GitHub in labels and comments. The factory keeps no database.

## Running it

```bash
npm install
cp .env.example .env    # CURSOR_API_KEY, or nothing for the claude-code worker
gh auth status          # needs repo scope on the target repo
npm run factory -- run --dry-run   # show what a tick would do, launch nothing
npm run factory -- run             # one tick
```

## Running it on your own project

Do not copy this repo. Make a small one that holds your policy and installs the engine:

```bash
npm init -y
npm install github:Vigil-SOC/vigil-factory#release
cp node_modules/vigil-factory/factory.config.example.json factory.config.json
cp node_modules/vigil-factory/principles.example.md principles.md
npx factory check           # the policy loads
npx factory run --dry-run   # what a tick would do
```

`factory.config.json` names your repo and `principles.md` says what is worth building
in it. If the built-in live test does not fit how your repo is proved, say how in a
file of your own and name it in `verify.file`. Every factory then runs the same engine,
and yours picks up each release.
[A deployment for another repo](docs/how-it-works.md#a-deployment-for-another-repo)
has the rest.

## Learn more

[docs/how-it-works.md](docs/how-it-works.md) covers every phase, label, and setting,
along with the reasons behind each one.

Before you run it on a repository that takes contributions from people you do not
know, read the [threat model](docs/threat-model.md): the agents run with write access
and skip their permission prompts. To report a vulnerability, see
[SECURITY.md](SECURITY.md).

## License

[Apache 2.0](LICENSE)
