# Contributing

Clarity is a small monorepo with a Next.js frontend and an Express API. Keep changes narrow and preserve the chat/document ownership model.

## Before opening a change

- Copy `.env.example` to `.env` and provide a development `SESSION_SECRET` and Groq key when testing AI calls.
- Run `npm test` for API and PDF behavior.
- Run `npm run typecheck` after TypeScript changes.
- Do not commit `.env`, database files, uploaded PDFs, or generated build output.

## Pull request checklist

- [ ] The change preserves per-user and per-chat document isolation.
- [ ] Upload, replacement, deletion, and retry failure paths are considered.
- [ ] Database changes include a backward-compatible migration.
- [ ] User-visible errors explain what can be retried.
- [ ] Tests cover the behavior that changed.
- [ ] No secrets or private document contents are included.
