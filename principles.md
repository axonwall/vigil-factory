# Axonwall Factory Principles

These principles govern grooming, implementation, and review for [`axonwall/axonwall`](https://github.com/axonwall/axonwall).

## What Axonwall Is

Axonwall is a lean, security-first Linux NGFW and Unified Kernel Image (UKI) edge appliance with a pure-Go dataplane (`nftables` and Netlink plumbing), immutable specification enforcement (`repospec`), and reproducible image packaging.

## What Is Worth Building

- **Correctness, determinism, and self-healing on the edge.** Changes affecting routing, WAN/LAN bridging, firewall compilation, UKI boot, or upgrades must fail safe and never strand a remote host.
- **Security-first defaults.** Least privilege, strict input validation, zero hardcoded credentials, and clean supply-chain hygiene.
- **Pure-Go simplicity.** Prefer minimal, maintainable pure-Go implementations over brittle shell pipelines or unnecessary external dependencies.
- **Spec compliance.** Behavioral changes must stay aligned with immutable specifications in `axonwall/spec` (`repospec verify`). Issues that belong solely to specification text should be refiled to `axonwall/spec`; disk-partitioning or lifecycle engine issues belong in `axonwall/myelin`.
- **Keep and strengthen tests.** Existing unit and integration tests are part of what Axonwall ships. Never weaken or delete a test to make a change pass.

## What to Reject or Refile

- Changes that belong in `Eluvixos/eluvixos` (full ecosystem OS/Studio) or `Eluvixos/router` (AI tokenomics router).
- Spec-only edits → refile to `axonwall/spec`.
- Provisioner/partitioner/Day-2 lifecycle engine changes → refile to `axonwall/myelin`.
- Unbounded refactors unrelated to the issue, or changes that bypass security checks or `repospec verify`.

## Sizing

Size each implementable issue so a single agent run can build, test, and verify it cleanly inside the configured run budget (`maxRunMinutes`). Split larger efforts into focused, independently verifiable PRs.
