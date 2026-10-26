import { axisWeights, projectFieldNames } from './policy.mjs';

export const analysisFormatVersion = '1.1-draft';
export const reportLimits = Object.freeze({ maxJsonCharacters: 100_000, maxQuotedCharacters: 300 });
const text = (maxLength = 1600) => ({ type: 'string', minLength: 1, maxLength });
const nullableText = (maxLength = 1600) => ({ type: ['string', 'null'], minLength: 1, maxLength });
const enumeration = values => ({ type: 'string', enum: values });
const object = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const array = (items, maxItems = 12) => ({ type: 'array', items, maxItems });
const refs = () => array(text(80), 30);
const axisIds = Object.values(axisWeights).flatMap(group => Object.keys(group));
const section = items => object({ items: array(items), emptyReason: nullableText() });
const example = object({ id: text(80), label: enumeration(['rewrite', 'application']),
  text: text(3000), assumptions: { ...array(text()), minItems: 1 }, effectVerified: { type: 'boolean', enum: [false] } });
const finding = object({ id: text(80), kind: enumeration(['observation', 'interpretation']),
  observation: text(), reason: text(), impact: text(), evidenceIds: refs(), projectRefs: refs(),
  relatedAxes: array(enumeration(axisIds), 20), exampleId: nullableText(80), conditions: array(text()) });
const improvement = object({ findingId: text(80), priority: enumeration(['high', 'medium', 'low']),
  reason: text(), target: text(), revision: text(), exampleId: text(80), expectedChange: text(), verificationNeeds: array(text()) });
const counterargument = object({ id: text(80), claim: text(), evidenceIds: refs(), fairInterpretation: text(),
  validConditions: array(text()), alternativeHypothesis: text(), anticipatedResponse: nullableText(), verificationNeeds: array(text()) });
const intention = object({ perspective: enumeration(['target', 'emotion', 'belief', 'action', 'revenue', 'free_paid_role', 'learning']),
  observation: text(), evidenceIds: refs(), explicitPurpose: nullableText(), hypothesis: nullableText(),
  support: enumeration(['explicit', 'consistent_signals', 'limited_signals', 'insufficient']),
  alternativeInterpretation: nullableText(), falsificationCondition: nullableText(), lesson: text(), conditions: array(text()) });
const axis = object({ score: { type: ['integer', 'null'], minimum: 0, maximum: 4 }, reason: text(),
  evidenceIds: refs(), projectRefs: refs(), unknowns: array(text()), needsForHigherScore: text() });
const check = object({ value: { type: ['boolean', 'null'] }, reason: text(), evidenceIds: refs(), projectRefs: refs() });
const statement = object({ text: text(), evidenceIds: refs() });

// 供給元に依存しない形式案。Geminiへのschema適用・生成品質は実通信で別途確認する。
export const analysisSchema = object({
  formatVersion: { type: 'string', enum: [analysisFormatVersion] },
  summary: statement,
  explainedKnowledge: section(statement), sellerClaims: section(statement), paidOfferPromises: section(statement),
  paidUnknowns: array(text()),
  evidence: array(object({ id: text(80), paragraphId: text(80), quote: nullableText(80) }), 120),
  qualityAxes: object(Object.fromEntries(Object.keys(axisWeights.Q).map(id => [id, axis]))),
  fitAxes: object(Object.fromEntries(Object.keys(axisWeights.F).map(id => [id, axis]))),
  marketingAxes: object(Object.fromEntries(Object.keys(axisWeights.M).map(id => [id, axis]))),
  trustAxes: object(Object.fromEntries(Object.keys(axisWeights.T).map(id => [id, axis]))),
  supplementalWarnings: array(object({ code: enumeration(['UNQUALIFIED_DIVINATION_OR_TREATMENT', 'FAKE_FOLLOWER_OR_SOCKPUPPET',
    'FABRICATED_LIVED_EXPERIENCE', 'COPYRIGHT_INFRINGEMENT_GUIDANCE']), observation: text(), evidenceIds: refs() }), 4),
  paidOfferChecks: object({ PO1: check, PO2: check }),
  prerequisites: array(object({ text: text(), basis: enumeration(['explicit', 'inferred']), required: { type: 'boolean' },
    evidenceIds: refs(), conflictConstraintId: nullableText(80) })),
  strengths: section(finding), weaknesses: section(finding),
  applicationReasons: section(finding), nonApplicationReasons: section(finding),
  counterarguments: section(counterargument), improvements: section(improvement), marketingGaps: section(improvement),
  authorIntentions: section(intention),
  supplementalChecks: array(object({ key: enumeration(['logic', 'reproducibility', 'practice', 'cost', 'freshness', 'alternatives', 'expectations']),
    status: enumeration(['observed', 'unknown', 'not_applicable']), observation: text(), evidenceIds: refs(),
    relatedAxes: array(enumeration(axisIds), 20), unknowns: array(text()) }), 7),
  authoredExamples: array(example, 30),
  writingLearnings: object({
    takeaways: section(object({ text: text(), origin: enumeration(['source', 'interpretation', 'supplement']), evidenceIds: refs() })),
    structure: section(object({ step: text(100), role: text(), evidenceIds: refs(), adaptation: text(), conditions: array(text()) })),
    draft: object({ audienceHypothesis: text(), expectedOutcome: text(), headings: { ...array(text(200)), minItems: 1 },
      introExampleId: nullableText(80), freeValue: text(), paidRole: text(), callToAction: text(), workPlan: text(),
      verificationNeeds: array(text()) }),
    checklist: { ...array(text(), 20), minItems: 1 }, tags: array(text(100), 20),
  }),
});

// このschemaで使用する構文のみを検証する。汎用JSON Schema実装ではない。
export function validateShape(value, schema = analysisSchema, path = '$', errors = []) {
  if (errors.length >= 30) return errors;
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  const matches = type => type === 'null' ? value === null : type === 'array' ? Array.isArray(value)
    : type === 'object' ? value !== null && typeof value === 'object' && !Array.isArray(value)
    : type === 'integer' ? Number.isInteger(value)
    : type === 'number' ? Number.isFinite(value) : typeof value === type;
  if (!types.some(matches)) { errors.push({ path, code: 'TYPE' }); return errors; }
  if (schema.enum && !schema.enum.includes(value)) errors.push({ path, code: 'ENUM' });
  if (value === null) return errors;
  if (typeof value === 'string' && (!value.trim() || value.length < (schema.minLength ?? 0)
    || value.length > (schema.maxLength ?? Infinity))) errors.push({ path, code: 'STRING_LENGTH' });
  if (typeof value === 'number' && (value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity))) {
    errors.push({ path, code: 'NUMBER_RANGE' });
  }
  if (Array.isArray(value)) {
    if (value.length < (schema.minItems ?? 0) || value.length > (schema.maxItems ?? Infinity)) errors.push({ path, code: 'ARRAY_LENGTH' });
    value.slice(0, schema.maxItems ?? value.length).forEach((item, i) => validateShape(item, schema.items, `${path}[${i}]`, errors));
  } else if (typeof value === 'object') {
    for (const key of schema.required ?? []) if (!Object.hasOwn(value, key)) errors.push({ path: `${path}.${key}`, code: 'MISSING' });
    for (const key of Object.keys(value)) {
      if (schema.properties && Object.hasOwn(schema.properties, key)) validateShape(value[key], schema.properties[key], `${path}.${key}`, errors);
      else if (schema.additionalProperties === false) errors.push({ path, code: 'EXTRA_FIELD' });
    }
  }
  return errors.slice(0, 30);
}

export const projectSchema = object({ id: text(80), version: { type: 'integer', minimum: 1 },
  fields: object(Object.fromEntries(projectFieldNames.map(field => [field, nullableText(2000)]))),
  preferredArticlePriceJPY: { type: ['integer', 'null'], minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
  maxArticlePriceJPY: { type: ['integer', 'null'], minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
  cannotConditions: array(object({ id: text(80), description: text(1000) }), 30),
  conditionsDeclared: { type: 'boolean' },
  comparisonSettingsComplete: { type: 'boolean' },
});
export const sourceSchema = object({ inputMethod: enumeration(['url', 'pasted']),
  scopeStatus: enumeration(['verified_public', 'user_declared_full', 'partial', 'unknown']),
  offerType: enumeration(['single_article', 'free_article', 'subscription', 'bundle', 'unknown']),
  currentPrice: { type: ['integer', 'null'], minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
  currency: nullableText(10), priceSource: { type: ['string', 'null'], enum: ['site', 'user', null] },
  priceObservedAt: nullableText(50), saleEndsAt: nullableText(50),
  unreadMedia: { type: 'boolean' },
  mediaImpactStatus: enumeration(['none', 'unknown', 'non_material_confirmed', 'material']),
});
