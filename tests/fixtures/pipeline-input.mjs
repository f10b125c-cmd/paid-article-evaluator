export function pipelineInput(identity) {
  const axis = () => ({ score: 2, reason: '根拠：架空の公開説明には読者の課題と最初に行う手順が具体的に記載されている。\n採点理由：一部の手順と例はあるが適用条件と例外が不足するため二点として扱う。\n不足・留保：有料本文の実際の品質と実践後の効果は無料範囲だけでは確認できない。' });
  const report = ['良かった点','悪かった点・不足','公平な反論','あなたに使える理由','今は使いにくい理由','改善するなら','マーケティング目線で不足するもの','筆者の思惑の仮説','補足診断','有料部分の未確認事項'];
  const notes = ['参考になる構成','そのまま真似しない点','自分の記事への応用例','公開前チェック'];
  return { ...identity, axes: Object.fromEntries([['Q',5],['F',5],['M',6],['T',4]].map(([g,n])=>[g,Object.fromEntries(Array.from({length:n},(_,i)=>[g+(i+1),axis()]))])), warnings: [],
    paidOfferChecks:{PO1:true,PO2:null},summary:'架空の公開資料による評価処理のテスト。',
    reportMarkdown:'評価手順版：v1.28\n\n'+report.map(name=>`## ${name}\n\n${'この架空資料の無料部分では手順を一部確認できるが、条件と結果の確認は実際の利用後に必要となる。'.repeat(2)}`).join('\n\n'),
    writingReferenceMarkdown:notes.map(name=>`## ${name}\n\n${'読者と目的を限定し、自分の経験に基づいた例を作る。元記事の実績は転用せず公開前に内容を確認する。'.repeat(3)}`).join('\n\n') };
}
