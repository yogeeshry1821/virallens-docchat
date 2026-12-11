# Short demo recording outline (about 90 seconds)

Record the running app at `http://localhost:3000` with a real Groq key. Use a non-sensitive PDF you are allowed to show. Keep the recording honest: wait for processing to finish and show the actual cited response.

1. **0:00–0:15:** Sign up; upload a PDF with a clear fact on a known page. Show its ready state and page count.
2. **0:15–0:35:** Ask for that fact. Expand the source card to show the document name, page and excerpt. Ask an unrelated question and show the abstention.
3. **0:35–0:55:** Replace the document with a newer version that changes the fact. Show the old chat clearing and ask again. Delete the document; show an empty workspace.
4. **0:55–1:30:** Explain the decision to **stage the replacement and switch the active version in one transaction**. A failed new upload leaves the old version available; once the replacement succeeds, the old chunks and previous answers are removed. This protects users from quietly using obsolete material.

For the privacy demonstration, optionally sign in as a second user and show an empty document list. Avoid including `.env`, API keys or private source documents in the video.
