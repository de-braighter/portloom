---
title: Resource profile implementation review
status: reviewed
date: '2026-12-20'
---

The independent Claude review of `c159ec8` found no critical issue and identified concrete boundary, portability and verification gaps. The following changes resolve the findings.

| Finding | Resolution and evidence |
|---|---|
| Implicit public API exposure | The profile requires `access: public` per resource. Generated operations declare anonymous access. The compiler rejects a missing declaration. |
| Unsupported scalar validation semantics | Authoring rejects format and pattern. The compiler checks scalar shape, bounds, enums, derived SQL identifiers and route collisions. Canonical contracts remain the escape hatch. |
| Local host origin and URL boundaries | A foreign Origin previously created a record with HTTP 201. Host integration rejects foreign Host and Origin. Malformed encoded Node paths return 400. Python rejects noncanonical UUID input. |
| Host lifecycle and evidence | Bounded child output and shutdown handling; independent equipment inspection fixture runs actual Node and Python hosts with timer advancement. Another integration test launches the React HTTP host. |
| Runtime-specific boundary and workspace interpretation | Added regression checks for malformed If-Match and query boundaries in the five backends. MCP consumes new workspace options. Native clients reject unsupported inline actions at load time. |
| CI coverage | Dedicated resource-profile job builds Node, Python and React dependencies and runs compiler, both backend hosts and actual local HTTP host checks. |

The first product CI run at `c159ec8` passed all nine jobs, including the 35-combination cross-matrix and 105-probe API matrix. The revised code passed compiler tests (5), Node tests (11), Python tests (12), host integration tests (3), UI tests (63), MCP tests (5), Go tests, native Go package tests, Rust tests (7), and the targeted Java end-to-end test. Schema mirror SHA-256 matches the source.

The new resource profile includes public relational scalar resources with UUID identities, optional state machines, timers and a generic React workspace. The reference host supports Node and Python. Native inline workspace actions remain unsupported. More specialised requirements use canonical contracts.

The library reservation replication keeps the original independent API and browser criteria and conventional control. Its final measurements and evidence reside in the Bazaar's resource-profile spike. Product implementation and review effort are counted separately from maintained application source.

## Second independent review

Claude confirmed no blocking defect in the compiler or web host, subject to checking two additional sources. `test/serve.integration.mjs` launches the actual HTTP host and verifies foreign Host and Origin rejection. The CI job sets `PORTLOOM_TEST_PYTHON=1`, so the Python host test runs. The resource-profile schema requires `access` and restricts its value to `public`.

The reviewer also found malformed percent encoding in static asset paths returned 500. A failing test reproduced that response, then passed with HTTP 400 after correction. The host remains local-only and has no request body limit. Deployment hardening lies outside the reference-host scope.
