// Web search through DuckDuckGo's official Instant Answer API (docs/PLAN-desktop.md §5): short
// answers, summaries and related links, free and without a key; DuckDuckGo sees only the query.
// It is not a full results list (DuckDuckGo offers no public API for that), so for the rest Lain
// uses Wikipedia, and a full-results provider can be added later as a plugin.
// Run here rather than in the app because the webview's cross-origin rules block the API.
export type SearchResult = { title: string; url: string; snippet: string };
export type Search = { query: string; answer?: string; source?: string; results: SearchResult[] };

type Topic = { Text?: string; FirstURL?: string; Topics?: Topic[] };

export async function search(query: string, max = 5): Promise<Search> {
  const q = query.trim().slice(0, 300);
  if (!q) throw new Error('Search for what?');
  const res = await fetch(`https://api.duckduckgo.com/?q=${encodeURIComponent(q)}&format=json&no_html=1&skip_disambig=1&t=lainio`, {
    headers: { 'user-agent': 'LainIO-Desktop/1.0' },
  });
  if (!res.ok) throw new Error(`DuckDuckGo answered ${res.status}`);
  const d = await res.json() as Record<string, unknown>;
  const answer = [d.Answer, d.AbstractText, d.Definition].map((v) => String(v ?? '').trim()).find(Boolean);
  const source = String(d.AbstractURL || d.DefinitionURL || '') || undefined;
  const flat = (topics: Topic[] = []): Topic[] => topics.flatMap((t) => (t.Topics ? flat(t.Topics) : [t]));
  const results = [...flat(d.Results as Topic[]), ...flat(d.RelatedTopics as Topic[])]
    .filter((t) => t.Text && t.FirstURL)
    .slice(0, max)
    .map((t) => ({ title: t.Text!.split(' - ')[0].slice(0, 120), url: t.FirstURL!, snippet: t.Text!.slice(0, 300) }));
  return { query: q, ...(answer ? { answer } : {}), ...(source ? { source } : {}), results };
}
