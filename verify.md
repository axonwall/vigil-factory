# Axonwall Verification

Before opening or approving a PR in `axonwall/axonwall`, run and pass:

```bash
go test ./...
```

When specification files, symlinks, or lockfiles are present and `repospec` is installed in the environment, also run:

```bash
repospec verify
```

Do not weaken or delete existing tests to make a change pass. Summarize exactly which commands ran and their outcomes in the PR description.
