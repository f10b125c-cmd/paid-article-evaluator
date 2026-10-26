import { axisWeights, projectFieldNames } from '../../src/evaluation/policy.mjs';
import { analysisFormatVersion } from '../../src/evaluation/analysis-contract.mjs';

// 実記事・モデル出力ではない。検証のため人手で作った架空データ。
export function makeContext() {
  const fields = Object.fromEntries(projectFieldNames.map(field => [field, '架空の登録情報']));
  Object.assign(fields, { goal: 'Xからアフィリエイト商品へ集客する', currentProblem: 'プロフィール設計が分からない',
    desiredKnowledge: '対象読者とプロフィールの設計', deliverables: 'プロフィール案1枚',
    primaryChannels: 'X・Threads', secondaryChannels: '余力があればInstagram',
    monetizationGoals: 'アフィリエイト、将来は自作コンテンツ販売', targetTheme: '共通SNS運用',
    stage: '投稿開始前', experience: 'SNS集客の初心者', tools: '文章を作成できる環境はあると申告',
    knownKnowledge: '投稿の基本を知っている。プロフィール設計は未習得', learningGaps: 'プロフィール設計',
    useBy: '直近で試す', availableTime: '平日30分' });
  return {
    targetThemeId: 'common',
    paragraphs: [
      { id: 'p1', text: 'この架空教材は投稿を始める前の初心者向けです。読者の悩み、渡す価値、次の行動を一つずつ整理してプロフィール案を作ります。' },
      { id: 'p2', text: '平日30分の枠で、対象読者を決める作業と文章を書く作業に分割できます。有料部分はチェック表とプロフィール例文を提供予定です。成果や売上は保証しません。' },
    ],
    project: { id: 'project-fiction', version: 1, fields,
      preferredArticlePriceJPY: 2000, maxArticlePriceJPY: 3000,
      cannotConditions: [], conditionsDeclared: true, comparisonSettingsComplete: true },
    source: { inputMethod: 'url', scopeStatus: 'verified_public', offerType: 'single_article',
      currentPrice: 1980, currency: 'JPY', priceSource: 'site', priceObservedAt: '2026-09-19T00:00:00Z',
      saleEndsAt: null, unreadMedia: false, mediaImpactStatus: 'none' },
  };
}
const section = items => ({ items, emptyReason: items.length ? null : 'この架空例では追加の材料がない。' });
const statement = text => ({ text, evidenceIds: ['e1'] });
const finding = (id, observation, projectRefs = []) => ({ id, kind: 'observation', observation,
  reason: '対象読者と最初に作るものを具体的に確認できる。', impact: '投稿前に着手する範囲を判断しやすい。',
  evidenceIds: ['e1'], projectRefs, relatedAxes: ['Q1', 'F1'], exampleId: null,
  conditions: ['この架空教材の実際の効果は未検証。'] });

export function makeAnalysis() {
  const axes = group => Object.fromEntries(Object.keys(axisWeights[group]).map(id => [id, {
    score: 3, reason: '架空の基準点。実際の説明を確認するためのテスト値。',
    evidenceIds: ['e1'], projectRefs: group === 'F' ? [id === 'F4' ? 'learningGaps' : 'currentProblem'] : [],
    unknowns: [], needsForHigherScore: '例外と実践後の確認方法を追加する。',
  }]));
  return {
    formatVersion: analysisFormatVersion,
    summary: statement('架空資料は、投稿前の初心者が対象読者・価値・行動を整理してプロフィール案を作る方法を説明している。'),
    explainedKnowledge: section([statement('対象読者・価値・行動を順番に整理する。')]),
    sellerClaims: section([]), paidOfferPromises: section([{ text: 'チェック表と例文を提供予定と説明。実物は未確認。', evidenceIds: ['e2'] }]),
    paidUnknowns: ['有料部分の実際の内容・品質・成果は未確認。'],
    evidence: [
      { id: 'e1', paragraphId: 'p1', quote: '読者の悩み、渡す価値、次の行動' },
      { id: 'e2', paragraphId: 'p2', quote: 'チェック表とプロフィール例文' },
    ],
    qualityAxes: axes('Q'), fitAxes: axes('F'), marketingAxes: axes('M'),
    trustAxes: axes('T'), supplementalWarnings: [],
    paidOfferChecks: {
      PO1: { value: true, reason: 'プロフィール案に使う表と例文の提供予定を特定できる。', evidenceIds: ['e2'], projectRefs: [] },
      PO2: { value: true, reason: '登録された未習得領域に対応する提供予定がある。', evidenceIds: ['e2'], projectRefs: ['learningGaps'] },
    },
    prerequisites: [],
    strengths: section([finding('s1', '読者と最初の成果物を明示している。')]),
    weaknesses: section([{ ...finding('w1', '例外・向かない読者の判断方法はこの説明では確認できない。'),
      reason: '初心者という対象は分かるが、題材を決める前に使えるか等の境界は説明されていない。',
      impact: '先に読者理解が必要な人も、すぐ文章が完成すると思う可能性がある。', relatedAxes: ['Q4', 'M1'] }]),
    applicationReasons: section([finding('a1', 'プロフィール案の作成に利用する候補。', ['currentProblem', 'stage'])]),
    nonApplicationReasons: section([]),
    counterarguments: section([{ id: 'c1', claim: '作業を分割できるという説明。', evidenceIds: ['e2'],
      fairInterpretation: '一度に完成させず対象読者と文章を分ける提案と読める。',
      validConditions: ['題材と読者の悩みを具体化できる場合。'],
      alternativeHypothesis: '題材が未確定なら、先に読者理解が必要かもしれない。',
      anticipatedResponse: null, verificationNeeds: ['実作業で分割しやすいかは未検証。'] }]),
    improvements: section([{ findingId: 'w1', priority: 'high', reason: '向かない読者の誤期待を減らす。',
      target: '対象読者の説明', revision: '対象外と先に確認する条件を加える。', exampleId: 'ex1',
      expectedChange: '購入前に対象を判断しやすくなる可能性。効果は未検証。',
      verificationNeeds: ['実際に対象外と言える読者を作者が確認する。'] }]),
    marketingGaps: section([]),
    authorIntentions: section([{ perspective: 'free_paid_role', observation: '無料で整理方法を示し、有料側の提供予定を案内している。',
      evidenceIds: ['e1', 'e2'], explicitPurpose: null, hypothesis: '理解から具体的な作業へ進む読者に教材の価値を伝える可能性がある。',
      support: 'consistent_signals', alternativeInterpretation: '単に提供範囲を説明している可能性もある。',
      falsificationCondition: '作者が別の目的・位置付けを明示した場合。',
      lesson: '自作記事でも無料で理解できることと提供予定を分ける。', conditions: ['実際に提供できる範囲だけを書く。'] }]),
    supplementalChecks: ['logic', 'reproducibility', 'practice', 'cost', 'freshness', 'alternatives', 'expectations']
      .map(key => ({ key, status: 'unknown', observation: 'この架空例では追加の裏付けは確認していない。', evidenceIds: [],
        relatedAxes: [], unknowns: ['外部情報・有料内容は未調査。'] })),
    authoredExamples: [{ id: 'ex1', label: 'rewrite', text: '投稿前の方が対象です。最初に作るものはプロフィール案です。',
      assumptions: ['作者が実際の対象と成果物を確認して採用する案。'], effectVerified: false }],
    writingLearnings: {
      takeaways: section([{ text: '読者・価値・次の行動を分けて説明する。', origin: 'interpretation', evidenceIds: ['e1'] }]),
      structure: section([{ step: '導入', role: '対象と成果物を示す。', evidenceIds: ['e1'],
        adaptation: '自分の読者が取り組む一つの作業を示す案。', conditions: ['需要と提供内容を確認する。'] }]),
      draft: { audienceHypothesis: 'プロフィール作成に迷う投稿前の読者。需要は未検証。',
        expectedOutcome: '読者の悩みと渡す価値を整理できる構成案。', headings: ['誰の悩みに答えるか', '渡す価値を一つ決める', '次の行動を明示する'],
        introExampleId: 'ex1', freeValue: '読者と価値を整理する手順を説明する案。',
        paidRole: '独自の確認表を作る場合の企画案。未制作。', callToAction: 'まず自分のプロフィール案を見直す案。',
        workPlan: '対象読者を整理する作業と文章を作る作業に分ける案。所要時間は未実測。',
        verificationNeeds: ['自分の経験・読者の需要・実際の提供内容を確認する。'] },
      checklist: ['対象読者と成果物を具体的に書けたか。', '実績を未確認のまま書いていないか。'], tags: ['プロフィール', '共通SNS運用'],
    },
  };
}

export function addAdsRequirement(raw, context) {
  context.paragraphs.push({ id: 'p3', text: '架空の条件確認用の段落です。有料広告を使うことが必須です。' });
  raw.evidence.push({ id: 'e3', paragraphId: 'p3', quote: '有料広告を使うことが必須' });
}
