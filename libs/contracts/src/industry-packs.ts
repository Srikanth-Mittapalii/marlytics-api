/**
 * Industry packs (PRD 7.10.7). Services never branch on industry names: they read these definitions.
 * Categories follow PRD FR-5.1 (Regular / Promotional defaults, adjusted per pack).
 * Intent keyword lists drive the rule-based comment classifier and are configuration, not code.
 */
export type CategoryGroup = 'Regular' | 'Promotional';

export interface IntentDef {
  key: string;
  label: string;
  lead?: boolean;
  /** Always needs a human; agents never draft or auto-approve (e.g. medical, financial, legal). */
  sensitive?: boolean;
  /** Needs human approval even when auto-approval is enabled. */
  humanRequired?: boolean;
  urgent?: boolean;
  keywords: string[];
}

export interface IndustryPack {
  key: string;
  name: string;
  leadLabel: string;
  kpis: string[];
  categories: { name: string; group: CategoryGroup }[];
  intents: IntentDef[];
  seasonal: string[];
}

const common: IntentDef[] = [
  { key: 'complaint', label: 'Complaint', humanRequired: true, urgent: true, keywords: ['not acceptable', 'disappointed', 'worst', 'terrible', 'waited', 'never again', 'broke', 'torn', 'late', 'refund', 'angry'] },
  { key: 'praise', label: 'Praise', keywords: ['love', 'amazing', 'great', 'thank you', 'thanks', 'awesome', 'best', 'incredible', 'kind'] },
  { key: 'spam', label: 'Spam', keywords: ['free followers', 'dm us', 'click the link in bio', 'crypto', 'follow back', '10x'] }
];

export const INDUSTRY_PACKS: Record<string, IndustryPack> = {
  general: {
    key: 'general', name: 'General', leadLabel: 'Enquiries',
    kpis: ['reach', 'engagement', 'engagementRate', 'linkClicks', 'leads', 'views'],
    categories: [
      { name: 'Educational', group: 'Regular' }, { name: 'Brand story', group: 'Regular' }, { name: 'Product showcase', group: 'Regular' },
      { name: 'Behind the scenes', group: 'Regular' }, { name: 'User-generated', group: 'Regular' }, { name: 'Limited-time offer', group: 'Promotional' }, { name: 'Seasonal', group: 'Promotional' }
    ],
    intents: [
      { key: 'collaboration', label: 'Collaboration', lead: true, keywords: ['collab', 'collaboration', 'partner with', 'work together'] },
      { key: 'sponsorship', label: 'Sponsorship', lead: true, keywords: ['sponsor', 'sponsorship', 'brand deal'] },
      { key: 'purchase', label: 'Purchase intent', lead: true, keywords: ['buy', 'order', 'purchase', 'how much', 'price'] },
      { key: 'enquiry', label: 'General enquiry', lead: true, keywords: ['deliver', 'available', 'visit', 'book', 'appointment'] },
      { key: 'support', label: 'Support request', humanRequired: true, keywords: ["hasn't arrived", 'not arrived', 'help', 'issue', 'problem'] },
      ...common
    ],
    seasonal: ['Year-end holidays', 'New Year', 'Mid-year sale']
  },
  retail: {
    key: 'retail', name: 'Retail & E-commerce', leadLabel: 'Purchase-intent comments',
    kpis: ['reach', 'engagementRate', 'linkClicks', 'leads', 'saves', 'views'],
    categories: [
      { name: 'Product showcase', group: 'Regular' }, { name: 'Educational', group: 'Regular' }, { name: 'User-generated', group: 'Regular' }, { name: 'Behind the scenes', group: 'Regular' },
      { name: 'Discount', group: 'Promotional' }, { name: 'Limited-time offer', group: 'Promotional' }, { name: 'Product launch', group: 'Promotional' }, { name: 'Festival', group: 'Promotional' }
    ],
    intents: [
      { key: 'purchase', label: 'Purchase intent', lead: true, keywords: ['buy', 'order', 'add to cart', 'want this', 'want two', 'purchase'] },
      { key: 'price', label: 'Pricing question', lead: true, keywords: ['how much', 'price', 'cost', 'precio', 'cuánto'] },
      { key: 'product', label: 'Product interest', lead: true, keywords: ['size', 'colour', 'color', 'in stock', 'available', 'genuine'] },
      { key: 'delivery', label: 'Delivery question', keywords: ['ship', 'deliver', 'delivery', 'restock', 'arrive'] },
      { key: 'discount', label: 'Discount question', keywords: ['code', 'discount', 'coupon', 'sale'] },
      { key: 'returns', label: 'Return or refund', humanRequired: true, keywords: ['return', 'refund', 'exchange', 'broke', 'torn', 'damaged'] },
      ...common
    ],
    seasonal: ['Black Friday / Cyber Monday', 'Year-end holiday gifting', 'New Year sale']
  },
  b2b: {
    key: 'b2b', name: 'B2B Services & SaaS', leadLabel: 'Demo & enterprise enquiries',
    kpis: ['views', 'engagementRate', 'linkClicks', 'ctr', 'leads', 'reach'],
    categories: [
      { name: 'Thought leadership', group: 'Regular' }, { name: 'Case study', group: 'Regular' }, { name: 'Educational', group: 'Regular' }, { name: 'Product update', group: 'Regular' },
      { name: 'Webinar', group: 'Promotional' }, { name: 'Hiring', group: 'Regular' }, { name: 'Product launch', group: 'Promotional' }
    ],
    intents: [
      { key: 'demo', label: 'Demo request', lead: true, keywords: ['demo', 'see this live', 'trial', 'walkthrough'] },
      { key: 'enterprise', label: 'Enterprise enquiry', lead: true, keywords: ['sso', 'dpa', 'enterprise', 'security review'] },
      { key: 'pricing', label: 'Pricing question', lead: true, keywords: ['pricing', 'per seat', 'cost', 'price'] },
      { key: 'integration', label: 'Integration question', keywords: ['connector', 'integrate', 'integration', 'api', 'work with'] },
      { key: 'webinar', label: 'Webinar interest', keywords: ['webinar', 'recording', 'register'] },
      { key: 'support', label: 'Support request', humanRequired: true, keywords: ['failing', 'error', 'broken', 'not working'] },
      ...common
    ],
    seasonal: ['Q1 budget planning', 'Annual user conference', 'Year-end reviews']
  },
  healthcare: {
    key: 'healthcare', name: 'Healthcare & Wellness', leadLabel: 'Appointment enquiries',
    kpis: ['reach', 'engagementRate', 'leads', 'views', 'linkClicks', 'engagement'],
    categories: [
      { name: 'Awareness', group: 'Regular' }, { name: 'Service information', group: 'Regular' }, { name: 'Doctor spotlight', group: 'Regular' },
      { name: 'Patient education', group: 'Regular' }, { name: 'Health camp', group: 'Promotional' }, { name: 'Seasonal', group: 'Promotional' }
    ],
    intents: [
      // Sensitive first: a medication question must never be classified as a plain enquiry.
      { key: 'medical', label: 'Sensitive medical question', sensitive: true, humanRequired: true, urgent: true, keywords: ['medication', 'medicine', 'tablet', 'dose', 'chest pain', 'should i stop', 'should i take', 'symptom', 'pregnant'] },
      { key: 'appointment', label: 'Appointment interest', lead: true, keywords: ['appointment', 'book a slot', 'book', 'available on', 'doctor available', 'cardiologist', 'consultation'] },
      { key: 'service', label: 'Service enquiry', lead: true, keywords: ['home sample', 'physiotherapy', 'package', 'do you do', 'service'] },
      { key: 'insurance', label: 'Insurance question', keywords: ['insurance', 'covered', 'claim', 'cashless'] },
      { key: 'info', label: 'General information', keywords: ['timings', 'hours', 'open', 'address', 'branch'] },
      ...common
    ],
    seasonal: ['World Diabetes Day (14 Nov)', 'World Heart Day (29 Sep)', 'Flu season']
  },
  education: {
    key: 'education', name: 'Education', leadLabel: 'Admission enquiries',
    kpis: ['reach', 'engagementRate', 'leads', 'views', 'linkClicks', 'engagement'],
    categories: [
      { name: 'Student success story', group: 'Regular' }, { name: 'Campus life', group: 'Regular' }, { name: 'Educational', group: 'Regular' },
      { name: 'Faculty spotlight', group: 'Regular' }, { name: 'Admissions open', group: 'Promotional' }, { name: 'Event', group: 'Promotional' }
    ],
    intents: [
      { key: 'admission', label: 'Admission enquiry', lead: true, keywords: ['admission', 'apply', 'hostel', 'intake', 'eligibility'] },
      { key: 'fees', label: 'Fee question', lead: true, keywords: ['fee', 'fees', 'scholarship', 'cost'] },
      { key: 'course', label: 'Course question', keywords: ['course', 'batch', 'syllabus', 'online or in person'] },
      { key: 'event', label: 'Event interest', keywords: ['open day', 'event', 'attend'] },
      { key: 'support', label: 'Student support', humanRequired: true, keywords: ['hall ticket', 'portal', 'not received'] },
      ...common
    ],
    seasonal: ['Admissions season', 'Exam results week', 'Convocation']
  },
  hospitality: {
    key: 'hospitality', name: 'Hospitality & Food', leadLabel: 'Reservation enquiries',
    kpis: ['reach', 'engagementRate', 'leads', 'saves', 'views', 'linkClicks'],
    categories: [
      { name: 'Menu showcase', group: 'Regular' }, { name: 'Behind the scenes', group: 'Regular' }, { name: 'Guest stories', group: 'Regular' }, { name: 'Chef spotlight', group: 'Regular' },
      { name: 'Festival', group: 'Promotional' }, { name: 'Limited-time offer', group: 'Promotional' }
    ],
    intents: [
      { key: 'allergy', label: 'Allergy question', sensitive: true, humanRequired: true, keywords: ['allergic', 'allergy', 'nuts', 'gluten', 'contain'] },
      { key: 'reservation', label: 'Reservation enquiry', lead: true, keywords: ['table for', 'book', 'reservation', 'reserve'] },
      { key: 'event', label: 'Private event enquiry', lead: true, keywords: ['private', 'party', 'birthday', 'terrace'] },
      { key: 'menu', label: 'Menu question', keywords: ['vegan', 'menu', 'vegetarian'] },
      { key: 'hours', label: 'Hours & location', keywords: ['open on', 'hours', 'location', 'closed'] },
      ...common
    ],
    seasonal: ['Christmas & New Year’s Eve', 'Valentine’s Day', 'Summer menu launch']
  },
  realestate: {
    key: 'realestate', name: 'Real Estate', leadLabel: 'Site-visit enquiries',
    kpis: ['reach', 'views', 'leads', 'linkClicks', 'engagementRate', 'saves'],
    categories: [
      { name: 'Property tour', group: 'Regular' }, { name: 'Neighbourhood guide', group: 'Regular' }, { name: 'Market update', group: 'Regular' },
      { name: 'Client story', group: 'Regular' }, { name: 'Open house', group: 'Promotional' }, { name: 'New listing', group: 'Promotional' }
    ],
    intents: [
      { key: 'loan', label: 'Financing question', sensitive: true, humanRequired: true, keywords: ['loan', 'emi', 'mortgage', 'which bank'] },
      { key: 'visit', label: 'Site-visit request', lead: true, keywords: ['visit', 'site visit', 'see the', 'agendar'] },
      { key: 'price', label: 'Price enquiry', lead: true, keywords: ['price', 'per sq ft', 'cost', 'how much'] },
      { key: 'availability', label: 'Availability question', keywords: ['available', 'still available', 'ready to move'] },
      ...common
    ],
    seasonal: ['Spring listing season', 'Year-end rate updates', 'Festive offers']
  }
};

export const CUSTOMER_TYPES = ['Creator', 'Business', 'Marketing team', 'Personal brand', 'Agency'] as const;
export type CustomerType = (typeof CUSTOMER_TYPES)[number];

export function getPack(key: string, extraIntents: IntentDef[] = [], extraCategories: { name: string; group: CategoryGroup }[] = []): IndustryPack {
  const base = INDUSTRY_PACKS[key];
  if (!base) throw new Error(`Unknown industry pack: ${key}`);
  if (!extraIntents.length && !extraCategories.length) return base;
  // Custom intents go first so a workspace-specific label wins over a generic keyword match.
  return { ...base, intents: [...extraIntents, ...base.intents], categories: [...base.categories, ...extraCategories] };
}
