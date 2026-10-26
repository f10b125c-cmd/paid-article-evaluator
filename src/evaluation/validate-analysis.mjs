import { analysisSchema, projectSchema, sourceSchema, reportLimits, validateShape } from './analysis-contract.mjs';
import { projectFieldNames } from './policy.mjs';
import { createHash } from 'node:crypto';

const validated = new WeakMap();
const canonical = value => Array.isArray(value) ? value.map(canonical)
  : value && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const contextHash = ({ paragraphs, project, source, targetThemeId }) => createHash('sha256')
  .update(JSON.stringify(canonical({ paragraphs, project, source, targetThemeId }))).digest('hex');
const freeze = value => {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
};
export const isValidatedAnalysis = value => validated.has(value);
export function analysisMatchesContext(analysis, context) {
  try { return validated.get(analysis) === contextHash(context); } catch { return false; }
}
const fail = (code, errors = []) => ({ status: 'failed', code, errors });

export function validateContext(context) {
  if (!context || typeof context !== 'object') return ['INVALID_CONTEXT'];
  const { paragraphs, project, source, targetThemeId } = context;
  const errors = [];
  if (!['common', 'TH-001', 'TH-002', 'TH-003', 'TH-004', 'TH-005', 'TH-006', 'TH-007'].includes(targetThemeId)) errors.push('INVALID_TARGET_THEME');
  if (!Array.isArray(paragraphs) || !paragraphs.length || paragraphs.length > 1000) return ['INVALID_PARAGRAPHS'];
  const ids = new Set();
  let characters = 0;
  for (const paragraph of paragraphs) {
    if (!paragraph || !/^p[1-9]\d{0,3}$/.test(paragraph.id ?? '') || ids.has(paragraph.id)
      || typeof paragraph.text !== 'string' || !paragraph.text.trim()) return ['INVALID_PARAGRAPHS'];
    ids.add(paragraph.id); characters += paragraph.text.length;
  }
  if (characters > 30_000) errors.push('SOURCE_TEXT_LIMIT');
  if (project !== null) {
    if (validateShape(project, projectSchema).length) errors.push('INVALID_PROJECT');
    else {
      if (project.preferredArticlePriceJPY !== null && project.maxArticlePriceJPY !== null
        && project.preferredArticlePriceJPY > project.maxArticlePriceJPY) errors.push('INVALID_BUDGET_ORDER');
      if (new Set(project.cannotConditions.map(condition => condition.id)).size !== project.cannotConditions.length) errors.push('DUPLICATE_CONDITION_ID');
      if (!project.conditionsDeclared && project.cannotConditions.length) errors.push('CONDITIONS_NOT_DECLARED');
      if (project.comparisonSettingsComplete && ['goal', 'currentProblem', 'experience', 'tools',
        'knownKnowledge', 'availableTime'].some(field => project.fields[field] === null)) errors.push('INCOMPLETE_COMPARISON_SETTINGS');
      if (project.comparisonSettingsComplete && !project.conditionsDeclared) errors.push('CONDITIONS_NOT_DECLARED');
    }
  }
  if (validateShape(source, sourceSchema).length) errors.push('INVALID_SOURCE');
  else {
    const timestamp = value => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value ?? '')
      && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 19) === value.slice(0, 19);
    if (source.priceObservedAt !== null && !timestamp(source.priceObservedAt)) errors.push('INVALID_PRICE_TIME');
    if (source.saleEndsAt !== null && !timestamp(source.saleEndsAt)) errors.push('INVALID_SALE_TIME');
    if (source.inputMethod === 'pasted' && source.scopeStatus === 'verified_public') errors.push('INVALID_SCOPE_DECLARATION');
    if (source.inputMethod === 'url' && source.scopeStatus === 'user_declared_full') errors.push('INVALID_SCOPE_DECLARATION');
    if (source.inputMethod === 'url' && source.scopeStatus === 'unknown') errors.push('UNSAFE_SOURCE_BOUNDARY');
    if (!source.unreadMedia && source.mediaImpactStatus !== 'none') errors.push('INVALID_MEDIA_DECLARATION');
    if (source.unreadMedia && source.mediaImpactStatus === 'none') errors.push('INVALID_MEDIA_DECLARATION');
    if (source.offerType === 'free_article' && source.currentPrice !== null && source.currentPrice !== 0) errors.push('FREE_PRICE_CONTRADICTION');
  }
  return errors;
}

export function validateAnalysis(input, context) {
  const contextErrors = validateContext(context);
  if (contextErrors.length) return fail('INVALID_CONTEXT', contextErrors.map(code => ({ code })));
  let analysis;
  try {
    const json = typeof input === 'string' ? input : JSON.stringify(input);
    if (typeof json !== 'string' || json.length > reportLimits.maxJsonCharacters) return fail('REPORT_LIMIT');
    analysis = JSON.parse(json);
  } catch { return fail('INVALID_JSON'); }
  const shapeErrors = validateShape(analysis, analysisSchema);
  if (shapeErrors.length) return fail('INVALID_REPORT_SHAPE', shapeErrors);
  const { project, paragraphs } = context;
  const paragraphMap = new Map(paragraphs.map(paragraph => [paragraph.id, paragraph.text]));
  const projectRefExists = ref => project && (projectFieldNames.includes(ref)
    ? project.fields[ref] !== null : ref.startsWith('cannotConditions.')
      && project.cannotConditions.some(condition => ref === `cannotConditions.${condition.id}`));
  const evidenceMap = new Map(), warnings = [];
  let quotedCharacters = 0;
  for (const evidence of analysis.evidence) {
    if (evidenceMap.has(evidence.id)) return fail('DUPLICATE_EVIDENCE_ID');
    const paragraph = paragraphMap.get(evidence.paragraphId);
    const valid = paragraph !== undefined && (evidence.quote === null || paragraph.includes(evidence.quote));
    evidenceMap.set(evidence.id, valid);
    if (!valid) warnings.push({ code: 'INVALID_EVIDENCE', path: `evidence[${evidenceMap.size - 1}]` });
    else quotedCharacters += evidence.quote?.length ?? 0;
  }
  if (quotedCharacters > reportLimits.maxQuotedCharacters) return fail('QUOTE_LIMIT');
  const validEvidence = (refs, required = true) => (!required || refs.length > 0)
    && refs.every(ref => evidenceMap.get(ref) === true);
  const validProjectRefs = refs => refs.every(projectRefExists);

  for (const [group, name] of [['Q', 'qualityAxes'], ['F', 'fitAxes'], ['M', 'marketingAxes'], ['T', 'trustAxes']]) {
    for (const [id, axis] of Object.entries(analysis[name])) {
      const valid = validEvidence(axis.evidenceIds, axis.score !== null)
        && validProjectRefs(axis.projectRefs)
        && (group !== 'F' ? axis.projectRefs.length === 0
          : axis.score === null || axis.projectRefs.length > 0)
        && (id !== 'F4' || axis.score === null
          || axis.projectRefs.some(ref => ['knownKnowledge', 'learningGaps'].includes(ref)));
      if (!valid) {
        axis.score = null; axis.evidenceIds = []; axis.projectRefs = [];
        axis.reason = '根拠または比較設定を検証できないため未評価。';
        axis.unknowns.push('根拠・比較設定の確認が必要。');
        warnings.push({ code: 'AXIS_INVALIDATED', path: `${name}.${id}` });
      }
    }
  }
  for (const [id, check] of Object.entries(analysis.paidOfferChecks)) {
    if (!validEvidence(check.evidenceIds, check.value === true) || !validProjectRefs(check.projectRefs)
      || (id === 'PO2' && check.value === true
        && !check.projectRefs.some(ref => ['knownKnowledge', 'learningGaps'].includes(ref)))) {
      check.value = null; check.evidenceIds = []; check.projectRefs = [];
      check.reason = '提供予定または既知知識との差分の根拠を検証できない。';
      warnings.push({ code: 'OFFER_CHECK_INVALIDATED', path: `paidOfferChecks.${id}` });
    }
  }

  const errors = [];
  for (const [index, warning] of analysis.supplementalWarnings.entries()) {
    if (!validEvidence(warning.evidenceIds)) errors.push({ path: `supplementalWarnings[${index}]`, code: 'WARNING_EVIDENCE_INVALID' });
  }
  const sectionValid = (section, path) => {
    if (!section.items.length && section.emptyReason === null) errors.push({ path, code: 'EMPTY_REASON_REQUIRED' });
    if (section.items.length && section.emptyReason !== null) errors.push({ path, code: 'CONTRADICTORY_EMPTY_REASON' });
  };
  const referencesValid = (item, path, required = true) => {
    if (item.evidenceIds && !validEvidence(item.evidenceIds, required)) errors.push({ path, code: 'DETAIL_EVIDENCE_INVALID' });
    if (item.projectRefs && !validProjectRefs(item.projectRefs)) errors.push({ path, code: 'DETAIL_PROJECT_REF_INVALID' });
  };
  referencesValid(analysis.summary, 'summary');
  for (const name of ['explainedKnowledge', 'sellerClaims', 'paidOfferPromises', 'strengths', 'weaknesses',
    'applicationReasons', 'nonApplicationReasons', 'counterarguments', 'authorIntentions']) {
    sectionValid(analysis[name], name);
    analysis[name].items.forEach((item, index) => referencesValid(item, `${name}[${index}]`));
  }
  const findings = [...analysis.strengths.items, ...analysis.weaknesses.items,
    ...analysis.applicationReasons.items, ...analysis.nonApplicationReasons.items];
  const findingIds = new Set(findings.map(item => item.id));
  if (findingIds.size !== findings.length) errors.push({ code: 'DUPLICATE_FINDING_ID' });
  const examples = new Set(analysis.authoredExamples.map(example => example.id));
  if (examples.size !== analysis.authoredExamples.length) errors.push({ code: 'DUPLICATE_EXAMPLE_ID' });
  for (const item of findings) if (item.exampleId !== null && !examples.has(item.exampleId)) errors.push({ code: 'EXAMPLE_REF_INVALID' });
  for (const name of ['applicationReasons', 'nonApplicationReasons']) {
    analysis[name].items.forEach((item, index) => {
      if (!item.projectRefs.length) errors.push({ path: `${name}[${index}]`, code: 'PROJECT_REF_REQUIRED' });
    });
  }
  for (const name of ['improvements', 'marketingGaps']) {
    sectionValid(analysis[name], name);
    analysis[name].items.forEach((item, index) => {
      if (!findingIds.has(item.findingId)) errors.push({ path: `${name}[${index}]`, code: 'FINDING_REF_INVALID' });
      if (!examples.has(item.exampleId)) errors.push({ path: `${name}[${index}]`, code: 'EXAMPLE_REF_INVALID' });
    });
  }
  for (const [index, intention] of analysis.authorIntentions.items.entries()) {
    if (intention.support === 'explicit' && (intention.explicitPurpose === null || intention.hypothesis !== null)
      || intention.support === 'insufficient' && intention.hypothesis !== null
      || ['consistent_signals', 'limited_signals'].includes(intention.support)
        && (intention.hypothesis === null || intention.alternativeInterpretation === null || intention.falsificationCondition === null)) {
      errors.push({ path: `authorIntentions[${index}]`, code: 'INTENTION_NOT_SEPARATED' });
    }
  }
  for (const [index, prerequisite] of analysis.prerequisites.entries()) {
    if (!validEvidence(prerequisite.evidenceIds)) errors.push({ path: `prerequisites[${index}]`, code: 'PREREQUISITE_EVIDENCE_INVALID' });
    if (prerequisite.conflictConstraintId !== null
      && !project?.cannotConditions.some(condition => condition.id === prerequisite.conflictConstraintId)) {
      prerequisite.conflictConstraintId = null;
      warnings.push({ path: `prerequisites[${index}]`, code: 'CONFLICT_NOT_REGISTERED' });
    }
  }
  if (analysis.supplementalChecks.length !== 7 || new Set(analysis.supplementalChecks.map(item => item.key)).size !== 7) errors.push({ code: 'DIAGNOSTICS_INCOMPLETE' });
  analysis.supplementalChecks.forEach((item, index) => referencesValid(item, `supplementalChecks[${index}]`, item.status === 'observed'));
  const learnings = analysis.writingLearnings;
  sectionValid(learnings.takeaways, 'writingLearnings.takeaways');
  sectionValid(learnings.structure, 'writingLearnings.structure');
  learnings.takeaways.items.forEach((item, index) => referencesValid(item, `writingLearnings.takeaways[${index}]`, item.origin !== 'supplement'));
  learnings.structure.items.forEach((item, index) => referencesValid(item, `writingLearnings.structure[${index}]`));
  if (learnings.draft.introExampleId !== null && !examples.has(learnings.draft.introExampleId)) errors.push({ code: 'INTRO_EXAMPLE_REF_INVALID' });
  if (errors.length) return fail('INVALID_REPORT_REFERENCES', errors.slice(0, 30));
  const usedEvidence = new Set();
  const collectReferences = value => {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value.evidenceIds)) value.evidenceIds.forEach(id => usedEvidence.add(id));
    Object.values(value).forEach(collectReferences);
  };
  collectReferences(analysis);
  analysis.evidence = analysis.evidence.filter(evidence => evidenceMap.get(evidence.id) && usedEvidence.has(evidence.id));
  freeze(analysis); validated.set(analysis, contextHash(context));
  return { status: 'valid', analysis, warnings };
}
