# /command: the contract version

`POST /command`, `GET /command/:id`, `POST /command/:id/repair` and `POST /command/:id/materialize` share one HTTP contract. The routes themselves are described at the top of `src/routes/command.js`. This page covers how a caller chooses a version of that contract (execution observation plan W1; interpreter design §9, "Versions").

## The header

```
X-Graffiticode-Command-Version: 1
```

- **Supported versions:** `1`, today's contract.
- **No header:** the request gets the default, version `1`. Callers that send no header today don't change.
- **A supported version:** the request is served under it. Every answer from a supported version, refusals included, names that version in the same response header.
- **Anything else is refused** with `command-version-unsupported`:
  - an unsupported number such as `2`;
  - a value that isn't a plain decimal, such as `01`, `1.0`, ` 1`, an empty value or a repeated header.

  The refusal is a `400`, category `malformed`, with recovery `none`. It is decided before the request is read any further:
  - no key is looked up;
  - no command is allocated;
  - nothing runs.

  The request is never served as another version. When the value is a plain number, the refusal's `details.version` names it.

## Not Policy's contract version

Policy versions its own tokens and admissions (`cv`, `POLICY_CONTRACT_VERSIONS`), and refuses an unsupported one with `contract-version-unsupported`, classified `conflict`. Callers never send those versions. This header is a separate sequence, for callers of `/command`, with its own reason.

## Adding a version

A new version is added to `COMMAND_VERSIONS` in `src/routes/command.js`, together with what it changes. The default stays `1` until a decision says otherwise. Removing a version is a breaking change for anyone who sends it.
