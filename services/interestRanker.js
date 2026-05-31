export class InterestRanker {
  async rank(papers, settings) {
    return papers
      .map((paper) => ({
        ...paper,
        relevanceScore: scorePaper(paper, settings),
        relevant: scorePaper(paper, settings) >= 0.35
      }))
      .sort((a, b) => b.relevanceScore - a.relevanceScore);
  }
}

export function scorePaper(paper, settings) {
  const haystack = [
    paper.title,
    paper.abstract,
    paper.summary,
    paper.journal,
    paper.authors
  ].join(" ").toLowerCase();
  let score = 0;

  for (const keyword of settings.positiveKeywords || []) {
    if (haystack.includes(String(keyword).toLowerCase())) {
      score += 0.22;
    }
  }

  for (const keyword of settings.negativeKeywords || []) {
    if (haystack.includes(String(keyword).toLowerCase())) {
      score -= 0.25;
    }
  }

  for (const type of settings.preferredPaperTypes || []) {
    if (haystack.includes(String(type).toLowerCase())) {
      score += 0.12;
    }
  }

  if (paper.doi) {
    score += 0.06;
  }
  if (/review|survey|benchmark|dataset|method|framework/i.test(haystack)) {
    score += 0.08;
  }

  return Math.max(0, Math.min(1, Number(score.toFixed(2))));
}
