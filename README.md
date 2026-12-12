# Clarity — chat with optional document sources

A small, runnable chat app built for the ViralLens take-home. Users create an account, keep separate chats, ask general questions, and optionally upload PDFs for sourced answers. Replacements become active atomically; deletion removes indexed content and stale answers.

## Run locally

Requires **Node.js 24+** and a [Groq API key](https://console.groq.com/keys). No Docker or external database required.

```bash
cp .env.example .env
# Edit .env: set GROQ_API_KEY and a random SESSION_SECRET of at least 32 characters.
npm ci
npm run dev
```

Open **http://localhost:3000**. `npm run dev` starts the Next.js frontend and Express API together. The SQLite database is created in `data/` (or set `DATA_DIR` / `DATABASE_PATH`). Run `npm test` for the isolated integration and extraction checks; `npm run build` verifies production builds. The key is used server-side and never committed. The checked-in `.env.example` is safe to copy.

For a local production run, run `npm run build`, then `npm run start` (both processes start through the root script). Set `PUBLIC_ORIGIN` to the exact public web origin when deploying behind a reverse proxy; the default is `http://localhost:3000`. The frontend proxy targets the Express server on localhost port 4000. This is a single-host deployment; persistent SQLite storage is required. Use HTTPS for production sessions.

## How it works

```mermaid
flowchart LR
  A[Next.js client] --> B[Express API]
  B --> C[(SQLite)]
  B --> D[PDF extraction]
  D --> C
  B --> E[Groq chat]
```

1. Express authenticates using bcrypt password hashes and a signed, HttpOnly, SameSite session cookie. Document, chat and message queries always include the authenticated user's ID. Users can start, switch and delete separate chats; existing messages are migrated into a previous conversation on upgrade.
<<<<<<< Updated upstream
2. A PDF upload is capped at 500 MB and uses resumable 1 MB chunks; processing reads PDF.js text items page by page, groups approximate rows, and creates overlapping chunks (up to 1,000 pages / 10,000 chunks). The original PDF is kept in a queued database row only until processing completes, then removed. An unreadable or scanned PDF fails explicitly.
=======
2. A PDF is staged in the composer and uploaded only when Send is pressed. Uploads use resumable 1 MiB chunks and support files up to 500 MiB. Processing reads PDF.js text items page by page, groups approximate rows, and creates overlapping chunks (up to 1,000 pages / 10,000 chunks). The original PDF is kept in a queued database row only until processing completes, then removed. An unreadable or scanned PDF fails explicitly.
>>>>>>> Stashed changes
3. Selecting a PDF stages it in the composer. Send uploads and processes it, then links it to the current chat. General questions work without a PDF. For document questions, retrieval scores **only active chunks linked to that chat** with local BM25; summary requests use representative chunks even without matching keywords. Recent messages provide follow-up context. The model returns cited chunk IDs, which the API checks against retrieved excerpts.
4. A replacement stages a new version while the old one remains active. One SQLite transaction inserts its chunks, switches the active pointer, removes the previous version, and redacts answers that cited the old source. If processing fails, the old version stays active and the error appears in the document list. The queue is persisted in SQLite and resumed on API startup.
5. Deleting a document cascades through versions, queued upload bytes and chunks, while keeping chats and redacting answers that cited it. `secure_delete` is enabled for removed SQLite rows. No original PDF is retained after successful indexing.

## Decisions and trade-offs

| Decision | Why | Limit |
| --- | --- | --- |
| SQLite in one process | One command, durable queue and transactional replacement without extra services | Single host and one writer; use Postgres plus a proper worker queue for multi-instance scale |
| Local BM25 + Groq generation | Only one API key; deterministic retrieval and small provider payload | Keyword mismatch and paraphrases can miss relevant text; evaluate semantic retrieval next |
| Page-aware text extraction | Citations remain inspectable; table rows usually survive | Reading order can break on multi-column, merged-cell or image-based PDFs; no OCR |
| Fail closed on missing citations | Unsupported answers are worse than no answer | A model can still attach a valid ID to an unsupported claim; citations are evidence pointers, not proof |
| Redact cited answers on source change | Preserve conversations while removing stale answer text and excerpts | Answers without citations remain unchanged, so a future version should track source dependencies for every answer |

## Threats and product risks

- **Private data:** User ownership checks are server-side for uploads, replacement, deletion and chat. Secrets are in `.env`, ignored by Git. The Groq provider receives the question and retrieved excerpts. Inform users of this before uploading sensitive material; real deployment needs a provider agreement, encryption at rest, retention policy, backup deletion policy and audits. Deleted rows are removed from the local database, but copies in OS snapshots or provider logs are outside this app's control.
- **Prompt injection:** PDF text is wrapped as untrusted excerpts and the model has no tools or network actions. It cannot execute document instructions through this app, but it can still be manipulated into an incorrect answer. Citation IDs are validated server-side.
- **Accuracy:** PDF extraction can scramble tables, retrieval can miss a paraphrase, and a valid citation does not verify entailment. The UI warns users to check the excerpt; high-stakes decisions require stronger evaluation, direct PDF viewing and human review.
- **Availability and abuse:** File size, page count, document count, chat rate and auth rate are bounded. The processing loop is one worker, with no per-user compute quota, OCR, malware scanner, email verification or password reset. A public deployment needs these safeguards and monitoring.

## API and verification

`POST /api/auth/signup`, `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me`; `GET /api/documents`, `POST /api/documents` and `PUT /api/documents/:id` (legacy small multipart uploads), `DELETE /api/documents/:id`; `POST /api/uploads`, `GET /api/uploads/:id/status`, `PUT /api/uploads/:id/chunks/:index`, `POST /api/uploads/:id/complete`, `DELETE /api/uploads/:id`; `GET /api/chats`, `POST /api/chats`, `DELETE /api/chats/:id`, `GET /api/chats/:id/messages`, `GET /api/chats/:id/documents`; `POST /api/chat` (`{"chatId":"...","question":"...","documentId":"..."}` for an attachment). The frontend calls them through the same-origin Next.js proxy. Cookie mutations reject a mismatched Origin.

`npm test` uses a local mock of the Groq chat response and a generated two-page PDF. The integration test verifies two-user isolation, citations, replacement hiding old content, chat invalidation and deletion. It does **not** prove Groq behavior or citation truth on arbitrary PDFs. With a real key, manually check a long PDF with tables, an unknown-answer question, a hostile instruction embedded in a PDF, and a scanned PDF failure.

See [AI_SETUP.md](AI_SETUP.md) for the AI workflow and a corrected model/API assumption, and [DEMO.md](DEMO.md) for a 90-second recording outline.

## Render deployment

The root `Dockerfile` builds both workspaces and starts Next.js on Render's `PORT` while the API listens internally on port 4000. Create a Render Web Service using **Docker**, select the repository root as the Docker context, and set:

- `GROQ_API_KEY` to the server-side Groq key
- `SESSION_SECRET` to a random value of at least 32 characters
- `PUBLIC_ORIGIN` to the service's HTTPS URL (for example, `https://clarity-example.onrender.com`)

For durable SQLite data, attach a paid Persistent Disk mounted at `/data`. The image already sets `DATA_DIR=/data`; queued upload bytes are stored in the same SQLite database. Without a disk, the service still runs, but its database resets when Render replaces or restarts the container.
