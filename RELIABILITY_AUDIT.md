# Hector Reliability Pilot Audit

Audit snapshot: 2026-12-20. This is the evidence and scope for the first reliability pilot, not approval for a broad memory or autonomous-action rollout.

## Deployed system

- Stewie source: GitHub `DavidNkana/stewie`, commit `3248e23`.
- Evolution API: `2.3.7`, loopback-only on `127.0.0.1:8080`.
- Stewie: loopback-only on `127.0.0.1:8099`.
- Model: `gpt-5.6-luna`, OpenAI Chat Completions. A live non-client smoke completion succeeded.
- WhatsApp state: Evolution reports `open`; the webhook is registered.
- Current account/identity mapping provided by the operator: Hector's linked account `+27727778886`; Naazeem `+27747778886`; David `+260768479144` (direct address, no royal title).
- Conversation policy: direct messages `always`; other groups `mention`; the exact `SafAi` internal group is `always` and TEAM-routed. Unknown groups remain CLIENT-routed.

## Observed baseline

These are operational counts, not a direct-reply success rate. The logs do not yet label whether a skipped message was actually addressed to Hector.

- Last 24 hours: 68 `messages.upsert` events, 8 replies accepted by Evolution, 51 policy skips, and 1 model failure.
- Of the policy skips: 48 were `not_mentioned`, 2 `mode_never`, and 1 `cooldown`.
- The eight logged replies had p50 latency 2.63 seconds and p95 5.21 seconds. This excludes time waiting in the per-chat queue, which is not currently measured.
- Stewie JSON state contains 50 recent messages across 5 chats, 60 processed-message keys, and a 7-day retention setting. `data/leads.json` and `data/reminders.json` were absent at audit time.
- Evolution PostgreSQL contains 1,037 message rows. New messages, history, contacts and chats are enabled, and no database retention policy is configured. Do not delete or purge these records as part of the pilot.

## Confirmed root causes

1. Group policy `mention` checks only message text. The parser drops Evolution's native `mentionedJid`, quote author, quoted message ID and quoted content; it has no continuation state. Thus a reply to Hector or a follow-up without the literal name is classified as `not_mentioned`.
2. The triggering message is recorded before history is assembled, then the same message is appended again by `brain.buildMessages`; the model can see it twice.
3. Webhook handling acknowledges HTTP 200 before durable acceptance, marks a message processed before queued work completes, and uses an in-memory per-chat queue. A restart can therefore lose accepted work.
4. Cooldowns and per-chat/global hourly limits are applied to explicit replies. The model can also suppress an addressed group message with `[SILENT]`.
5. The live path passes a custom `systemPrompt` to `brain.buildMessages`, which bypasses the default persona resolution. Per-chat persona settings and `STEWIE_PERSONA_ID` therefore do not reliably reach the model request.
6. History has no stable speaker label beyond a display name. `fetchHistory` multiplies timestamps by 1,000 without normalizing seconds versus milliseconds.
7. Evolution 2.3.7 preserves native quote/mention metadata in webhook `contextInfo`, but Stewie drops it. Evolution also logs raw messages, contacts, status updates, voice-call results, QR/pairing codes, and webhook payloads/API-key fields.
8. `fetch_url` follows redirects after a one-time DNS check; `read_pdf` accepts arbitrary local filesystem paths. `search_history` can target another chat, and the model-facing `send_message` tool can send cross-chat messages without a backend confirmation/authorization gate.
9. There is no calendar, CRM or meeting-booking integration. Existing prompts correctly avoid claiming those actions succeeded.

## Business gate and first pilot

**Customer:** SAFAI staff using the internal group; prospects and clients using enabled client chats. The assistant's value is indirect—staff time saved and more reliable follow-up. No direct product monetization is established.

**Hypothesis:** fixing message receipt, attribution and continuity will reduce missed direct engagements and manual rework without increasing client complaints or unsafe cross-chat actions.

**Pilot measures (targets are hypotheses, not observed results):**

- At least 95% of DIRECT/CONTINUATION messages end in a sent reply or an explicit, logged failure/availability outcome.
- At least 99% correct speaker attribution on redacted fixtures.
- p95 no-tool end-to-end latency below 10 seconds, including queue wait.
- Zero duplicate sends or unauthorized cross-chat reads/writes in the test suite.
- Record model input/output token counts and model/tool/delivery latency; actual cost per useful outcome remains unknown until usage is measured.

Meridian approved this bounded reliability/security pilot and blocked the full persistent-memory/autonomous-action overhaul until the usage baseline, cross-context data boundaries, retention/deletion rules and action permissions are verified. No calendar integration, broad cross-chat memory, or new autonomous external writes are included in this first pilot.

## Working-tree implementation status

- The reliability pilot is deployed on `main`; the current follow-up fixes guarantee direct Hector mentions bypass hourly caps and ensure transient model failures retry instead of stranding inbox entries. `npm test` passes all 168 tests, including group mentions, retry recovery, speaker-scoped continuity, tool authorization, identity checks, and URL/PDF protections.
- The Evolution logging fix is replayable using `patches/evolution-2.3.7-privacy.patch` followed by `patches/evolution-2.3.7-privacy-followup.patch`. Both apply cleanly to the audited 2.3.7 base, and `npm run build` succeeds.
- The working tree now routes every group to SOCIAL by default, including the former internal group; direct client messages remain CLIENT and verified admin DMs remain ADMIN. The reply cooldown is set to zero. These changes remain uncommitted and undeployed.
- No live WhatsApp send test was performed. Live verification should use a controlled internal chat after the config is set and changes are explicitly shipped.
