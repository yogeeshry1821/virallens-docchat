export type SearchChunk = { id: string; version_id: string; page: number; text: string; name: string };
const stop = new Set('the and for with from that this what where when who how does have has are was were can you your into about show tell please document documents page any all is in on at of to a an it by or as be do i my'.split(' '));
function terms(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) || []).filter(token => !stop.has(token));
}

export function isSummaryQuestion(question: string): boolean {
  const text = question.trim();
  return /^(?:please\s+)?(?:summari[sz]e|summary|give me (?:a )?(?:summary|overview)|what are (?:the )?(?:main points|key takeaways))(?:\s+(?:(?:this|the|my|all|uploaded)\s+)?(?:pdf|document|documents|file|files|resume))?[?.!\s]*$/i.test(text)
    || /^what is (?:this|the|my) (?:pdf|document|file|resume) about[?.!\s]*$/i.test(text)
    || /^(?:please\s+)?(?:explain|describe)(?:\s+(?:the|its|this))?\s+(?:contents|content)(?:\s+of\s+(?:this|the|my)\s+(?:pdf|document|file|resume))?[?.!\s]*$/i.test(text);
}

export function isExperienceQuestion(question: string): boolean {
  return /(?:how (?:many|much|long).*experience|years? of experience|experience of \d|\d+(?:\.\d+)? years?)/i.test(question);
}

export function isDocumentQuestion(question: string): boolean {
  return /\b(?:pdfs?|documents?|files?|attachments?|uploaded|sources?|citations?|contracts?|agreements?|polic(?:y|ies)|manuals?|reports?|invoices?|resumes?)\b/i.test(question)
    || /\b(?:according to|in the|from the)\s+.{0,60}\b(?:plan|schedule|terms)\b/i.test(question);
}

export function documentQueryTerms(question: string): string[] {
  return [...new Set(terms(question).filter(term => term.length >= 4))]
    .sort((a, b) => b.length - a.length).slice(0, 6);
}

function representativeChunks(chunks: SearchChunk[], limit: number): SearchChunk[] {
  const groups = new Map<string, SearchChunk[]>();
  for (const chunk of chunks) groups.set(chunk.version_id, [...(groups.get(chunk.version_id) || []), chunk]);
  const positions = [0, 0.5, 1, 0.25, 0.75, 0.125, 0.875];
  const ordered = [...groups.values()].map(group => {
    const selected = positions.map(position => group[Math.round((group.length - 1) * position)]);
    return [...new Map([...selected, ...group].map(chunk => [chunk.id, chunk])).values()];
  });
  const result: SearchChunk[] = [];
  for (let index = 0; result.length < limit && ordered.some(group => index < group.length); index++) {
    for (const group of ordered) if (group[index] && result.length < limit) result.push(group[index]);
  }
  return result;
}

// BM25 over active chunks linked to the chat (at most 20 PDFs * 10,000 chunks).
export function retrieve(question: string, chunks: SearchChunk[], limit = 6): SearchChunk[] {
  if (isSummaryQuestion(question) || isExperienceQuestion(question)) return representativeChunks(chunks, limit);
  const query = [...new Set(terms(question))];
  if (!query.length || !chunks.length) return [];
  const tokenized = chunks.map(chunk => terms(chunk.text));
  const avgLength = tokenized.reduce((sum, doc) => sum + doc.length, 0) / chunks.length || 1;
  const df = new Map(query.map(term => [term, tokenized.filter(doc => doc.includes(term)).length]));
  const ranked = chunks.map((chunk, index) => {
    const tokens = tokenized[index];
    let score = 0;
    let matches = 0;
    for (const term of query) {
      const tf = tokens.filter(token => token === term).length;
      if (!tf) continue;
      matches++;
      const idf = Math.log(1 + (chunks.length - (df.get(term) || 0) + 0.5) / ((df.get(term) || 0) + 0.5));
      score += idf * tf * 2.2 / (tf + 1.2 * (0.25 + 0.75 * tokens.length / avgLength));
    }
    return { chunk, score, matches };
  }).filter(item => item.score > 0);
  const bestCoverage = ranked.reduce((best, item) => Math.max(best, item.matches), 0);
  return ranked.filter(item => item.matches === bestCoverage)
    .sort((a, b) => b.score - a.score).slice(0, limit).map(item => item.chunk);
}
