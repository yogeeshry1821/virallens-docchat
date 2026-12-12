export type SearchChunk = { id: string; version_id: string; page: number; text: string; name: string;
  document_id?: string; supplement_to_id?: string | null; created_at?: string };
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

// Rank active chunks in the chat, then reserve a place for each matching document.
export function retrieve(question: string, chunks: SearchChunk[], limit = 8, applySupplementPrecedence = true): SearchChunk[] {
  if (isSummaryQuestion(question) || isExperienceQuestion(question))
    return representativeChunks(chunks, Math.max(limit, new Set(chunks.map(chunk => chunk.version_id)).size));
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
  const groups = new Map<string, typeof ranked>();
  const coverage = new Map(ranked.map(item => [item.chunk.id, item.matches]));
  const matchingTerms = new Map(ranked.map(item => [item.chunk.id, new Set(query.filter(term => terms(item.chunk.text).includes(term)))]));
  for (const item of ranked.filter(item => item.matches >= Math.min(bestCoverage, 2)).sort((a, b) => b.score - a.score)) {
    const key = item.chunk.document_id || item.chunk.version_id;
    groups.set(key, [...(groups.get(key) || []), item]);
  }
  const ordered = [...groups.values()].sort((a, b) => b[0].score - a[0].score);
  const result: SearchChunk[] = [];
  for (let index = 0; index < 3 && result.length < limit && ordered.some(group => index < group.length); index++)
    for (const group of ordered) if (group[index] && result.length < limit) result.push(group[index].chunk);
  if (!applySupplementPrecedence || /\b(?:compare|difference|changed|previous|old|before|both)\b/i.test(question) || bestCoverage < 2) return result;
  return result.filter(base => !result.some(update => update.supplement_to_id === base.document_id &&
    update.document_id !== base.document_id &&
    (coverage.get(update.id) || 0) >= (coverage.get(base.id) || 0) &&
    [...(matchingTerms.get(base.id) || [])].every(term => matchingTerms.get(update.id)?.has(term))));
}
