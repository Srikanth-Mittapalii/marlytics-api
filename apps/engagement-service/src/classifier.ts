import { IndustryPack } from '../../../libs/contracts/src';

export interface Classification {
  intent: string; intentLabel: string; lead: boolean; sensitive: boolean; humanRequired: boolean; urgent: boolean;
  sentiment: 'positive' | 'neutral' | 'negative'; confidence: number; matched: string[];
}

const POS = ['love', 'great', 'amazing', 'thank', 'thanks', 'awesome', 'best', 'kind', 'proud', 'lovely', 'incredible'];
const NEG = ['not acceptable', 'worst', 'terrible', 'waited', 'torn', 'broke', 'failing', 'disappointed', 'refund', 'angry', 'not received', 'not arrived', "hasn't arrived"];

/**
 * Rule-based, explainable classifier driven entirely by the industry pack's keyword lists.
 * Intents are checked in pack order, and packs list sensitive intents first, so a medication question is never treated as a plain enquiry.
 * `matched` records which keywords fired, so a person can see why a label was chosen and correct it.
 */
export function classify(text: string, pack: IndustryPack): Classification {
  const t = ` ${text.toLowerCase().replace(/\s+/g, ' ')} `;
  const has = (k: string) => t.includes(k.toLowerCase());
  const sentiment = NEG.some(has) ? 'negative' : POS.some(has) ? 'positive' : 'neutral';
  for (const intent of pack.intents) {
    const matched = intent.keywords.filter(has);
    if (matched.length) {
      return {
        intent: intent.key, intentLabel: intent.label, lead: !!intent.lead, sensitive: !!intent.sensitive, humanRequired: !!(intent.humanRequired || intent.sensitive),
        urgent: !!intent.urgent || (sentiment === 'negative' && !!intent.lead), sentiment, confidence: Math.min(0.95, 0.6 + 0.15 * matched.length), matched
      };
    }
  }
  return { intent: 'other', intentLabel: 'Other', lead: false, sensitive: false, humanRequired: false, urgent: false, sentiment, confidence: 0.3, matched: [] };
}

/** Template drafts grounded only in confirmed business-profile facts. Nothing is invented: missing facts become a prompt to the human. */
export function draftReply(c: Classification, profile: Record<string, string>, confirmed: Record<string, boolean>, workspaceName: string): { text: string; usedFacts: string[]; missingFacts: string[] } {
  const fact = (k: string) => (confirmed[k] && profile[k]?.trim() ? profile[k].trim() : undefined);
  const used: string[] = [];
  const missing: string[] = [];
  const use = (k: string, fallback: string) => { const v = fact(k); if (v) { used.push(k); return v; } missing.push(k); return fallback; };
  const contact = () => use('contact', '[add contact details]');
  switch (true) {
    case c.lead && /appointment|visit|reservation|demo|admission/.test(c.intent):
      return { text: `Thanks for reaching out! We'd be happy to help. You can book here: ${use('bookingLink', '[add booking link]')} or reach us at ${contact()}.`, usedFacts: used, missingFacts: missing };
    case c.lead:
      return { text: `Thanks for your interest! ${use('offer', '')} Please message us or contact ${contact()} and the ${workspaceName} team will help you right away.`.replace(/\s+/g, ' '), usedFacts: used, missingFacts: missing };
    case c.intent === 'complaint' || c.sentiment === 'negative':
      return { text: `We're sorry to hear this. Please send us a direct message with your details so the ${workspaceName} team can look into it today.`, usedFacts: used, missingFacts: missing };
    case c.intent === 'praise':
      return { text: `Thank you so much for the kind words! 💙 — Team ${workspaceName}`, usedFacts: used, missingFacts: missing };
    default:
      return { text: `Thanks for your message! ${use('hours', '')} For details, contact ${contact()}.`.replace(/\s+/g, ' '), usedFacts: used, missingFacts: missing };
  }
}
