# AI setup and review trail

I used Codex for implementation and code review. The working input was the take-home brief, followed by these constraints: TypeScript in Next.js/Tailwind and Express; build from scratch; user-scoped document access; grounded answers with page citations; atomic replacement; deletion of source and stale chat; a runnable local workflow. I directed the implementation toward a small, maintainable single-host version that can be tested with unfamiliar PDFs.

The main implementation prompts/requests in this session were:

> Read the attached ViralLens take-home, identify deliverables and time constraints, and build a runnable submission.

> Use a Groq API key for generation. Keep it in an environment variable rather than in the repository.

> Test the application with two users, a PDF table, a cited answer, replacement, and deletion; explain product risks and trade-offs.

**Where AI was wrong:** I initially planned an OpenAI-compatible embeddings call against Groq. I checked Groq's [API reference](https://console.groq.com/docs/api-reference) and [OpenAI compatibility notes](https://console.groq.com/docs/openai) and did not find a documented embeddings endpoint. I removed that dependency and implemented local BM25 retrieval, keeping Groq for chat generation only. I added a retrieval test for an irrelevant question and an integration test that verifies old content is absent after replacement. BM25 is weaker for paraphrases; this is called out in the README.

**Human review priorities:** Run with your own key; inspect citations against original PDFs; test a malformed/scan-only PDF; review deployment privacy before using real confidential documents. The model's output is never treated as evidence of its own correctness.
