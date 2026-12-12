# Submission handoff

## Run and review

- Repository: https://github.com/yogeeshry1821/virallens-docchat (commit history is in Git).
- Local run: use Node.js 24+, copy `.env.example` to `.env`, set `GROQ_API_KEY` and a random `SESSION_SECRET` of at least 32 characters, run `npm ci`, then `npm run dev`. Open http://localhost:3000. The last command starts both services.
- Tests: `npm test` and `npm run typecheck`.
- Product scope, omissions, and largest risks: [README.md](README.md#decisions-and-trade-offs) and [README.md](README.md#threats-and-product-risks).
- AI prompts and a corrected AI mistake: [AI_SETUP.md](AI_SETUP.md).
- Demo recording script: [DEMO.md](DEMO.md). Record the actual app with a real key and a document you can share; attach the resulting video to the submission.

## The decision I would defend hardest

Replacing a document keeps the old version active until the new PDF has been extracted and indexed. The final switch, source cleanup, and dependent answer redaction happen in one database transaction. A failed replacement therefore leaves the working source available, while a successful replacement prevents old answers from masquerading as current ones.

## Largest remaining risk

PDF extraction order in complex tables and keyword retrieval can lead to a missed or misleading answer, so citations should be checked against the original PDF for important decisions. Upload size is capped at 25 MiB in this version.
