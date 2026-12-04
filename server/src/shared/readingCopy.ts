// This module is also bundled by the browser. Keep it free of server dependencies.
const summaryLabels = {
  available: '暂无摘要，请查看原文。',
  insufficient: '来源材料不足，请查看原文。',
  failed: '分析未能完成，请查看原文。',
  pending: '分析处理中，请查看原文。',
  unavailable: '未启用模型分析，请查看原文。'
};

interface ReadingEntry {
  canonicalTitle: string;
  summary: string | null;
  editorial: { summaryStatus: keyof typeof summaryLabels; impact: string | null };
}

export function readingCopy({ canonicalTitle, summary, editorial }: ReadingEntry) {
  const available = editorial.summaryStatus === 'available' ? summary?.trim() : null;
  return {
    hasSummary: Boolean(available),
    text: available || summaryLabels[editorial.summaryStatus],
    impact: available ? distinctImpact(editorial.impact, available, canonicalTitle) : null
  };
}

function condensed(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

function pairs(text: string): Set<string> {
  const chars = [...text];
  return new Set(chars.slice(1).map((char, index) => chars[index] + char));
}

/** A short repeated headline/summary or a bare recommendation adds no reading value. */
function distinctImpact(impact: string | null, summary: string, title: string): string | null {
  const value = impact?.trim();
  if (!value) return null;
  const candidate = condensed(value);
  if (!candidate || /^(?:重要消息|重要性较高|重要性高|值得关注|建议关注|玩家值得关注|值得一看|请关注|建议查看原文)$/.test(candidate)) return null;
  const original = condensed([title, summary].join(' '));
  if (original.includes(candidate)) return null;
  const impactPairs = pairs(candidate);
  const originalPairs = pairs(original);
  const repeated = [...impactPairs].filter(pair => originalPairs.has(pair)).length;
  if (impactPairs.size >= 6 && repeated / impactPairs.size >= .86) return null;
  return value;
}
