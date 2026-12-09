---
"mipi": patch
---

### Changed

- Every Available models row can be ticked to add it. Models use catalog facts when available and fall back to 128,000 context tokens and up to 16,000 output tokens. The separate Fine-tune page lets you change those defaults.
- A model matched through another provider's catalog keeps the chosen provider's API and starts with blank pricing.

### Fixed

- Typing a model ID from the provider's own catalog selects it without creating a duplicate custom model.

### Pi Durable

- Ledger L20 records the use of cross-provider catalog facts.
