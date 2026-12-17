# Compiler Access Design Brief

**Status** Open question, no decision yet  
**Reviewed revision** `graffiticode` at `6f323605`  
**Tracking** [#637](https://github.com/graffiticode/graffiticode/issues/637)

## Question

Who may call a language server's `/compile` and `/interpret`, and on whose behalf? Today the answer is "anyone, anonymously", by design. Before choosing a mechanism, settle what is being protected and whether public compilation is a product feature.

## Findings

- **Language servers are public by design.** "Everything is public. `/compile` verifies a token when one is sent, to learn who is compiling, but does not require one." Only `/preflight` authenticates its caller, with a Google ID token from a configured gateway service account and the language's own audience. [Server routes](../languages/l0000/crates/server/src/lib.rs#L16) · [Gateway check](../languages/l0000/crates/server/src/gateway.rs#L3)
- **The api applies controls the direct route lacks.** Authentication, free-plan admission, metering, rate limits, scope routing and usage logging all live in the api and app tier. A direct compile gets none of them and is invisible to usage reporting.
- **Network-making languages carry the most risk.** A language that makes outbound requests at compile time turns an anonymous compile into an outbound request from our infrastructure. Their egress is already constrained by the compiler egress proxy (ISOLATE-01); the remaining question is who may ask. [Egress proxy](../deploy/egress-proxy/README.md)
- **Internal tooling calls compilers directly.** Release, conformance and harness runs reach the language servers without going through the api. Any change must give this tooling a supported path.

## Separate the threats

Each option answers a different threat:

| Threat | What actually controls it |
| --- | --- |
| Network exposure of compilers that make outbound requests | What a compiler can reach, and with what identity: the fetch guards, the egress proxy, the VPC. Caller gating alone does not settle it, because the api also serves anonymous free-plan users. |
| Outbound abuse: our infrastructure fetching for anonymous callers | Rate limits and accountability per caller and per user |
| Compute cost | Rate limits. Compilers make no LLM calls, so this is CPU only. |
| Accountability and measurement | Routing compiles through a surface that logs and meters them |
| Integrity of cached results and connection writes | The api owns caching and the command bridge. To be verified. |

Two axes are also merged today. **Caller identity** asks which service may reach a compiler. **User identity** asks whose work a compile is. "Only the api" answers the first. The server's optional token check addresses the second, without requiring an answer.

## Options

1. **Keep compilers public; harden the network layer.** Tighten egress for network-making languages, and rate-limit `/compile` at the edge. Cheapest, and it keeps the public model. It does not restore accountability.
2. **Gate network-making languages only.** Require the gateway token, as `/preflight` already does, on `/compile` and `/interpret` for languages that make outbound requests. Pure languages stay public.
3. **Gate all compilers to known callers.** Extend the gateway check to `/compile` and `/interpret` everywhere. Keep `GET /form`, `/lexicon.json` and static files public, so per-route checks in the server are needed rather than Cloud Run IAM or internal ingress. One change in the shared Rust server covers the Rust languages. The legacy Node compilers need their own change.
4. **Make compilers pure; move fetching to a platform service.** Take outbound access away from compilers. A dedicated fetch service would check identity, enforce per-user quotas and own the egress rules, possibly alongside Broker and Policy. Public compilation then becomes low-risk again.

The options combine. Network-layer hardening is worth doing under any choice.

## Questions to settle first

1. Is direct public compilation a product feature, now or planned, or historical? For example: an open platform, third-party embedding or a public language API.
2. Which threat ranks first: network exposure, outbound abuse, or accountability?
3. Should any compiler keep outbound network access, or should fetching become a platform service?
4. How much change to the legacy Node compilers is acceptable?
5. Which callers besides the api and internal tooling depend on direct compilation today? Log-only enforcement would answer this.

## Staging, whatever the decision

1. **Measure before enforcing.** Log the identity of each `/compile` and `/interpret` caller (gateway, signed-in user, anonymous) for at least a week.
2. **Move internal tooling** to the api, or to identity tokens from allowed accounts. No bypass flags.
3. **Enforce in risk order:** network-making languages first, then the rest, if option 3 is chosen.
4. **Review how credentials pass between the console and language servers,** preferring headers to query strings.

## Acceptance checks

- Whatever access rule is chosen, an anonymous direct POST to a gated language's `/compile` gets a refusal with a stable reason. The api's path and `GET /form` are unaffected.
- Compiles from internal tooling succeed through the supported path with no bypass.
- Request logs contain no bearer tokens.
- Every compile of a gated language can be attributed to a caller.
