# Agent instructions

## Project map

- `apps/web/app/page.tsx` is the client chat UI and upload state machine.
- `apps/api/src/server.ts` owns authentication, chat/document APIs, upload sessions, and validation.
- `apps/api/src/db.ts` owns SQLite schema, migrations, transactions, and source cleanup.
- `apps/api/src/pdf.ts` extracts PDF text into page-aware chunks.
- `apps/api/src/jobs.ts` runs the durable in-process processing queue.
- `apps/api/src/retrieval.ts` selects evidence; `apps/api/src/ai.ts` calls Groq and validates citations.
- `apps/api/test/` contains API and extraction tests.

## Local workflow

1. Read `README.md`, `AI_SETUP.md`, and the relevant source files before changing behavior.
2. Preserve user changes already present in the worktree.
3. Use `apply_patch` for edits.
4. Run focused tests or `npm run typecheck` when requested or when a change needs verification. Do not run a production build unless the user asks.
5. Report what was changed, what was verified, and any unverified risk.

Useful commands:

```powershell
npm ci
npm run dev
npm test
npm run typecheck
```

## Product invariants

- Every document, chat, message, upload session, and chunk query is scoped to the authenticated user.
- A PDF is staged in the composer and is not uploaded until Send is pressed.
- Document links are per chat. A document in one chat must not appear as an attached source in another chat unless explicitly added.
- Uploads use 1 MiB chunks, support retries, and allow files up to 500 MiB. A completed upload must be validated as a PDF before indexing.
- PDF processing allows up to 1,000 pages and 10,000 chunks. These are processing limits, independent of upload size.
- Replacing a document must keep the old active version until the new version is ready.
- Deleting a document must preserve chats and messages while removing stale source-dependent answers.
- Unsupported document claims must fail closed and return no citations.
- Never log PDF contents, passwords, session tokens, or API keys.

## Change guidance

- Keep upload-session state separate from document-processing state.
- Keep database mutations transactional and add migrations that work with existing local databases.
- Do not add a Python service or a new provider without documenting the operational reason and configuration.
- For retrieval or prompt changes, add a focused test using synthetic document text; do not include private user documents.
- For UI changes, preserve keyboard access, disabled states while requests are active, and recoverable error messages.
