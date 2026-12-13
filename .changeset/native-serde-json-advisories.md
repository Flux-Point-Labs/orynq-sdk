---
"@fluxpointstudios/orynq-sdk-midnight-prover": patch
---

The native verifier requires and pins `serde_json` 1.0.157 (RUSTSEC-2026-0649, RUSTSEC-2026-0650, RUSTSEC-2026-0659), so an unlocked build cannot resolve an affected release, and pins `serde`, `serde_core` and `serde_derive` 1.0.230 (1.0.229 is yanked).
