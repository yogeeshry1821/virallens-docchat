function versionFamily(name: string): string | null {
  const stem = name.replace(/\.pdf$/i, '').replace(/^\d+[-_\s]+/, '');
  const match = stem.match(/^(.*?)[-_\s]+(?:version|ver|v)[-_\s]*\d+$/i);
  if (!match) return null;
  const family = match[1].toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  return family.length >= 6 ? family : null;
}

function contentIdentity(text: string): string | null {
  const match = text.slice(0, 2500).match(/\b(?:contract|agreement|policy)\s*(?:id|number|no\.?|#)\s*[:#-]?\s*([a-z0-9][a-z0-9-]{3,})\b/i);
  return match ? match[1].toLowerCase() : null;
}

function words(text: string): Set<string> {
  return new Set((text.toLowerCase().match(/[\p{L}]{3,}/gu) || [])
    .filter(word => !['the', 'and', 'for', 'this', 'that', 'with', 'from', 'document', 'version'].includes(word)));
}

// Match document identity conservatively; upload time determines precedence.
export function relatedDocuments(aName: string, aText: string, bName: string, bText: string): boolean {
  const aId = contentIdentity(aText), bId = contentIdentity(bText);
  if (aId && bId && aId !== bId) return false;
  const aFamily = versionFamily(aName), bFamily = versionFamily(bName);
  if (!(aId && aId === bId) && !(aFamily && aFamily === bFamily)) return false;
  const aWords = words(aText), bWords = words(bText);
  return [...aWords].filter(word => bWords.has(word)).length >= 3;
}
