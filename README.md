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
2. A PDF is staged in the composer and uploaded only when Send is pressed. Uploads use resumable 1 MiB chunks and support files up to 25 MiB. Processing reads PDF.js text items page by page, groups approximate rows, and creates overlapping chunks (up to 1,000 pages / 10,000 chunks). These processing limits are independent of upload size. The original PDF is kept in a queued database row only until processing completes, then removed. An unreadable or scanned PDF fails explicitly.
3. Selecting a PDF stages it in the composer. Send uploads and processes it, then links it to the current chat. PDFs are related automatically when their extracted text overlaps and they share either a versioned filename family or a contract, agreement, or policy ID in the text. Among related PDFs, the most recently uploaded one that answers a particular fact wins, even if its filename has a lower version number; older unrelated facts remain available. Reuploading an identical PDF is still a new update event. Other PDFs remain independent. The relationship can be corrected from the chat's document list. The separate Replace action still replaces an entire PDF. Document questions search active PDFs linked to the chat by default. Use in chat narrows a question to one PDF. For a single-fact question, the API asks each relevant PDF separately for an exact quote, validates every quote, and applies the relationship; independent differing answers are shown together with citations and no claimed current value. Broader questions use a combined evidence request. If retrieval or quote validation fails, the answer fails closed.
4. A replacement stages a new version while the old one remains active. One SQLite transaction inserts its chunks, switches the active pointer, removes the previous version, and redacts answers that cited the old source. If processing fails, the old version stays active and the error appears in the document list. The queue is persisted in SQLite and resumed on API startup.
5. Deleting a document cascades through versions, queued upload bytes and chunks, while keeping chats and redacting answers that cited it. `secure_delete` is enabled for removed SQLite rows. No original PDF is retained after successful indexing.

## Decisions and trade-offs

This first version ships account-based chat, chat-scoped PDF sources, page citations, explicit abstention, resumable uploads, and safe replacement and deletion. I chose these because an unfamiliar document must remain isolated, its answer must be inspectable, and a failed update must not silently remove the previous source.

| Decision | Why | Limit |
| --- | --- | --- |
| SQLite in one process | One command, durable queue and transactional replacement without extra services | Single host and one writer; use Postgres plus a proper worker queue for multi-instance scale |
| Local BM25 + Groq generation | Only one API key; deterministic retrieval and small provider payload | Keyword mismatch and paraphrases can miss relevant text; evaluate semantic retrieval next |
| Chat-scoped supplement links | A later related upload can update one field without hiding unrelated older facts | Automatic linking requires a matching filename family or PDF identifier and overlapping PDF text; ambiguous relationships stay independent |
| Per-document fact answers | Exposes competing values before choosing precedence | Each relevant PDF uses a model call and up to three ranked chunks; retrieval or extraction can still miss a competing value |
| Page-aware text extraction | Citations remain inspectable; table rows usually survive | Reading order can break on multi-column, merged-cell or image-based PDFs; no OCR |
| Exact excerpt answers | Avoid unsupported paraphrases and calculations | Extracted text may still misrepresent a table, and a matching quote may be irrelevant to the question |
| Track answer source versions | Remove dependent answers when a source changes | Ambiguous older uncited answers in linked chats are conservatively redacted |

### Deliberately left out

- **OCR for scanned PDFs:** It needs another processing dependency and a way to inspect recognition quality. This version fails clearly when no selectable text is found.
- **Semantic search:** Local BM25 keeps the system runnable with one provider key, but can miss paraphrases. I would add it after measuring misses on varied documents.
- **Multi-host deployment:** SQLite and the in-process queue make local review simple. More instances require a shared database, durable worker coordination, and operational monitoring.
- **Public account recovery and abuse controls:** Email verification, password reset, per-user storage quotas, and malware scanning need a delivery and operations setup. This version is suitable for controlled evaluation, not an open public launch.

## Threats and product risks

- **Private data:** User ownership checks are server-side for uploads, replacement, deletion and chat. Secrets are in `.env`, ignored by Git. The Groq provider receives the question and retrieved excerpts. Inform users of this before uploading sensitive material; real deployment needs a provider agreement, encryption at rest, retention policy, backup deletion policy and audits. Deleted rows are removed from the local database, but copies in OS snapshots or provider logs are outside this app's control.
- **Prompt injection:** PDF text is wrapped as untrusted excerpts and the model has no tools or network actions. It cannot execute document instructions through this app, but it can still be manipulated into an incorrect answer. Citation IDs are validated server-side.
- **Accuracy:** PDF extraction can scramble tables, retrieval can miss a paraphrase, and an exact quote can still be irrelevant. Supplement precedence is conservative but cannot prove that two passages refer to the same legal or business field. The original PDF is discarded after indexing, so the app cannot show its source page. High-stakes decisions require stronger evaluation and human review against the original file.
- **Availability and abuse:** File size, page count, documents per chat (20), chat rate and auth rate are bounded. The account-wide library has no document count quota, and the processing loop is one worker, with no per-user storage or compute quota, OCR, malware scanner, email verification or password reset. A public deployment needs these safeguards and monitoring.

## API and verification

`POST /api/auth/signup`, `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me`; `GET /api/documents`, `POST /api/documents` and `PUT /api/documents/:id` (legacy small multipart uploads), `DELETE /api/documents/:id`; `POST /api/uploads`, `GET /api/uploads/:id/status`, `PUT /api/uploads/:id/chunks/:index`, `POST /api/uploads/:id/complete`, `DELETE /api/uploads/:id`; `GET /api/chats`, `POST /api/chats`, `DELETE /api/chats/:id`, `GET /api/chats/:id/messages`, `GET /api/chats/:id/documents`, `PATCH /api/chats/:id/documents/:documentId` to change a supplement relationship; `POST /api/chat` (`chatId`, `question`, optional `documentId` to attach, optional `supplementToDocumentId` to relate the attachment, and optional `scopeDocumentId` to search only one attached PDF). The frontend calls them through the same-origin Next.js proxy. Cookie mutations reject a mismatched Origin.

`npm test` uses a local mock of the Groq chat response and a generated two-page PDF. The integration test verifies two-user isolation, citations, replacement hiding old content, chat invalidation and deletion. It does **not** prove Groq behavior or citation truth on arbitrary PDFs. With a real key, manually check a long PDF with tables, an unknown-answer question, a hostile instruction embedded in a PDF, and a scanned PDF failure.

See [AI_SETUP.md](AI_SETUP.md) for the AI workflow and a corrected model/API assumption, and [DEMO.md](DEMO.md) for a 90-second recording outline.

## Render deployment

The root `Dockerfile` builds both workspaces and starts Next.js on Render's `PORT` while the API listens internally on port 4000. Create a Render Web Service using **Docker**, select the repository root as the Docker context, and set:

- `GROQ_API_KEY` to the server-side Groq key
- `SESSION_SECRET` to a random value of at least 32 characters
- `PUBLIC_ORIGIN` to the service's HTTPS URL (for example, `https://clarity-example.onrender.com`)

For durable SQLite data, attach a paid Persistent Disk mounted at `/data`. The image already sets `DATA_DIR=/data`; queued upload bytes are stored in the same SQLite database. Without a disk, the service still runs, but its database resets when Render replaces or restarts the container.
