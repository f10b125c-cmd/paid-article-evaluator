import { isValidatedAnalysis, analysisMatchesContext } from '../evaluation/validate-analysis.mjs';
import { scoreAxes } from '../evaluation/policy.mjs';
import { decisionMatchesAnalysis } from '../evaluation/decide-purchase.mjs';
import { reasonLabel } from '../evaluation/reason-labels.mjs';

export const writingFormatVersion = '1';
const escape = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/[\\`*_[\]{}()#+!|]/g, '\\$&');
const bullet = values => values.length ? values.map(value => `- ${escape(value)}`).join('\n') : '追加の材料なし。';
const scoreText = group => `${group.score === null ? '未評価' : group.score.toFixed(1)}点・評価可能割合${Math.round(group.coverage * 100)}%`;

export function renderWritingNote({ analysis, context, decision, metadata }) {
  if (!isValidatedAnalysis(analysis) || !analysisMatchesContext(analysis, context)
    || !decisionMatchesAnalysis(decision, analysis)
    || !['decided', 'unsupported'].includes(decision?.decisionStatus)) throw new Error('NOTE_REQUIRES_COMPLETED_ANALYSIS');
  if (!metadata || typeof metadata.title !== 'string' || metadata.title.length > 300
    || !['brain', 'note', 'tips', 'fiction'].includes(metadata.site)
    || metadata.author !== null && (typeof metadata.author !== 'string' || metadata.author.length > 200)
    || typeof metadata.analysisId !== 'string' || typeof metadata.evaluatedAt !== 'string'
    || typeof metadata.fictional !== 'boolean'
    || metadata.evaluationOrigin !== undefined && !['human_fixed', 'gemini'].includes(metadata.evaluationOrigin)) throw new Error('INVALID_NOTE_METADATA');
  let origin = '元記事URLなし。';
  if (metadata.url !== null) {
    let url;
    try { url = new URL(metadata.url); } catch { throw new Error('INVALID_NOTE_URL'); }
    if (url.protocol !== 'https:' || url.username || url.password || url.port
      || !['brain-market.com', 'note.com', 'tips.jp'].includes(url.hostname)) throw new Error('INVALID_NOTE_URL');
    origin = `[元記事を開く](${url.href.replace(/\(/g, '%28').replace(/\)/g, '%29')})`;
  }
  const examples = new Map(analysis.authoredExamples.map(example => [example.id, example]));
  const quoteRefs = ids => ids.map(id => escape(id)).join('・');
  const exampleText = id => {
    const example = examples.get(id);
    return example ? `評価者による補足例（効果は未検証）：${escape(example.text)}\n\n前提：${example.assumptions.map(escape).join('／')}` : '補足例なし。';
  };
  const sectionRows = (section, render) => section.items.length ? section.items.map(render).join('\n\n') : escape(section.emptyReason);
  const labels = { buy: '購入推奨', hold: '保留', skip: '見送り' };
  const scopeLabels = { verified_public: '公開無料部分の確認済み範囲', user_declared_full: '無料部分全部と本人が申告', partial: '無料部分の一部', unknown: '範囲不明' };
  const supportLabels = { explicit: '目的を明言', consistent_signals: '複数の表現・構成が整合', limited_signals: '限定的な手掛かり', insufficient: '推測困難' };
  const originLabels = { source: '原文で確認', interpretation: '評価者の解釈', supplement: '評価者の補足案' };
  const scores = decision.scores ?? { Q: scoreAxes('Q', analysis.qualityAxes), F: scoreAxes('F', analysis.fitAxes),
    M: scoreAxes('M', analysis.marketingAxes), T: scoreAxes('T', analysis.trustAxes) };
  const header = `# 執筆参考ノート：${escape(metadata.title)}

${metadata.fictional ? metadata.evaluationOrigin === 'gemini' ? '**架空のテスト資料をGemini APIで分析した接続試験。実記事の評価ではありません。**' : '**架空のテスト資料を人手で採点した出力例。実記事の評価・Geminiの出力ではありません。**' : '公開無料部分に基づく執筆参考ノート。有料部分は未読です。'}

## 元記事と評価の記録

- 元記事：${origin}
- サイト・作者表示：${metadata.site === 'fiction' ? '架空資料' : escape(metadata.site)}／${metadata.author === null ? '未確認' : escape(metadata.author)}（本人確認ではありません）
- 評価日時：${escape(metadata.evaluatedAt)}
- 評価ID・分析形式・ノート形式：${escape(metadata.analysisId)}／${analysis.formatVersion}／${writingFormatVersion}
- 設定版・対象：${context.project ? `${escape(context.project.id)} v${context.project.version}` : 'プロジェクト未登録'}／${context.targetThemeId === 'common' ? '共通SNS運用' : escape(context.targetThemeId)}
- 読取範囲：${scopeLabels[context.source.scopeStatus]}${context.source.unreadMedia ? '・未解析の媒体あり' : ''}
- Q：${scoreText(scores.Q)}
- F：${scoreText(scores.F)}
- M：${scoreText(scores.M)}
- T：${scoreText(scores.T)}（Q・F・Mと独立。ホーム総合点には含めません）
- 補足警告：${analysis.supplementalWarnings.length ? analysis.supplementalWarnings.map(item => escape(item.code)).join('／') : '該当なし'}
- 購入判断：${labels[decision.recommendation] ?? '購入判断の対象外'}
- 判定の確かさ：${{ high: '高', medium: '中', low: '低' }[decision.certainty]}
- 判断理由：${decision.reasonCodes.map(code => escape(reasonLabel(code))).join('／')}
- 理由コード・判定ルール：${decision.reasonCodes.map(escape).join('／')}／${escape(decision.policyVersion)}
- 学びのタグ：${analysis.writingLearnings.tags.map(escape).join('／')}

点数は無料部分の評価であり、Mは売上・成約率ではありません。Tは独立した信頼性診断です。例文・企画・応用は評価者の作成案で、原文や実績と区別します。`;
  const learnings = analysis.writingLearnings;
  const sections = [header,
    '## 1. この記事から持ち帰ること\n\n' + sectionRows(learnings.takeaways,
      item => `- ${escape(item.text)}（区分：${originLabels[item.origin]}／根拠：${quoteRefs(item.evidenceIds)}）`),
    '## 2. 参考になる記事構成\n\n' + sectionRows(learnings.structure,
      item => `**${escape(item.step)}**\n\n確認した役割：${escape(item.role)}（根拠：${quoteRefs(item.evidenceIds)}）\n\n自分への補足案：${escape(item.adaptation)}\n\n条件：${item.conditions.map(escape).join('／')}`),
    '## 3. 良かった点と、改善から学ぶこと\n\n' + [...analysis.strengths.items, ...analysis.weaknesses.items]
      .map(item => `- ${escape(item.observation)}\n  理由・影響：${escape(item.reason)} ${escape(item.impact)}（根拠：${quoteRefs(item.evidenceIds)}）`).join('\n')
      + '\n\n' + sectionRows(analysis.improvements,
        item => `優先度：${{high:'高',medium:'中',low:'低'}[item.priority]}・${escape(item.reason)}\n\n修正案：${escape(item.target)}→${escape(item.revision)}\n\n${exampleText(item.exampleId)}\n\n採用前の確認：${item.verificationNeeds.map(escape).join('／')}`)
      + '\n\nマーケティングの改善から：\n\n' + sectionRows(analysis.marketingGaps,
        item => `${escape(item.target)}：${escape(item.revision)}\n\n${exampleText(item.exampleId)}\n\n確認：${item.verificationNeeds.map(escape).join('／')}`),
    '## 4. 筆者の狙い・販売設計（意図の仮説）\n\n' + sectionRows(analysis.authorIntentions,
      item => `観察：${escape(item.observation)}（根拠：${quoteRefs(item.evidenceIds)}）\n\n明示目的：${item.explicitPurpose === null ? '不明' : escape(item.explicitPurpose)}\n\n意図の仮説：${item.hypothesis === null ? '推測困難または明示目的のみ' : escape(item.hypothesis)}\n\n根拠の強さ：${supportLabels[item.support]}\n\n別解釈：${item.alternativeInterpretation === null ? '追加の材料なし' : escape(item.alternativeInterpretation)}\n\n反証条件：${item.falsificationCondition === null ? '追加の材料なし' : escape(item.falsificationCondition)}\n\n自分への学び：${escape(item.lesson)}\n\n条件：${item.conditions.map(escape).join('／')}`),
    '## 5. 反論を先回りした説明\n\n' + sectionRows(analysis.counterarguments,
      item => `対象の主張：${escape(item.claim)}（根拠：${quoteRefs(item.evidenceIds)}）\n\n公平な解釈：${escape(item.fairInterpretation)}\n\n成立条件：${item.validConditions.map(escape).join('／')}\n\n別の仮説：${escape(item.alternativeHypothesis)}\n\n必要な確認：${item.verificationNeeds.map(escape).join('／')}`),
    `## 6. 自分のテーマで書くなら（評価者の企画案・効果未検証）

- 読者と悩みの仮説：${escape(learnings.draft.audienceHypothesis)}
- 到達点の案：${escape(learnings.draft.expectedOutcome)}
- 無料側で渡す価値の案：${escape(learnings.draft.freeValue)}
- 有料側の企画案：${escape(learnings.draft.paidRole)}
- 次の行動の案：${escape(learnings.draft.callToAction)}
- 作業分割の案：${escape(learnings.draft.workPlan)}

見出し案：

${bullet(learnings.draft.headings)}

${exampleText(learnings.draft.introExampleId)}`,
    '## 7. 採用前に確認すること\n\n' + bullet([...analysis.paidUnknowns, ...learnings.draft.verificationNeeds]),
    '## 8. 執筆前のチェック\n\n' + bullet(learnings.checklist),
    '## 9. 自分の追記・実践メモ\n\nここから本人の追記。保存済みファイルを自動で上書きしません。',
    '## 短い根拠\n\n' + analysis.evidence.map(evidence => `- ${escape(evidence.id)}／${escape(evidence.paragraphId)}：${evidence.quote === null ? '段落参照のみ' : `原文抜粋「${escape(evidence.quote)}」`}`).join('\n'),
  ];
  return sections.join('\n\n') + '\n';
}
