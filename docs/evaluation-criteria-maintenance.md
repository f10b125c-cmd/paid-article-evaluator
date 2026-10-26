# 採点基準の正本と要約プロンプトの保守

2026-10-18。P3のモデルに渡す`config/evaluation-prompt.md`は、正本から作った実行用の要約である。要約だけを独立した採点基準として改訂しない。

## 正本

| 内容 | 参照元 |
| --- | --- |
| 20軸の意味、0〜4/null、根拠・反論・留保、Q/F/M/Tの区別と補足警告 | [評価方針](02-evaluation-policy.md) |
| 公開範囲、画像の未確認、観測と主張の区別、レポートの品質要件 | [評価手順](17-evaluation-procedure.md)の採点・公開範囲に関する原則 |
| 利用者の申告・目的 | [プロジェクト設定票](06-project-profile.md) |
| 現在の設定値、機械的な重み・集計・購入判定 | `config/project-evaluation.json`、`src/evaluation/policy.mjs`、`src/reports/codex-report.mjs` |
| スクリプト版の起動・取得・処理・保存・同期・通知 | [運用手順](pipeline-operations.md) |

docs/15の旧チャット再開、docs/17の毎回の全文再読・手動実行は参照用。評価モデルに正本全文を毎回読み込ませる運用は行わない。要約プロンプト・Schema・実装の組合せを変更時に検証する。

## 改訂時の同期手順

1. 上の正本を変更するときは、要約プロンプト・Schema・実装のどれに影響するかを差分で確認する。運用だけの記述変更なら、その判断を記録する。
2. 採点・根拠・null・画像未確認・章構成等を変えた場合は、`config/evaluation-prompt.md`と`config/evaluation-output.schema.json`へ反映する。設定値や購入判定を変える場合は対応する実装・設定JSONも更新する。文章だけでアプリの重みを変えたと扱わない。
3. 根拠と留保を残した20軸、補足警告、詳細評価10章・執筆ノート4章、観測値の保持をテストする。採点要約は8,000字以下。元のテストを変更・削除・スキップして通さない。
4. 本番データから切り離したコピーで全テストを実行する。採点変更なら、代表記事の評価差を並べて確認する。
5. ソース・設定・テスト結果のレビュー後、`config/evaluation-criteria-baseline.json`のSHAを実際のファイルで更新し、関連差分を同じコミットに保存する。本文・PNG・資格情報はレビュー資料やGitへ複製しない。
6. 次の検査でSHA不一致があれば、同期手順を完了するまで開始・更新の準備条件を満たしたと扱わない。

```bash
node --input-type=module - <<'JS'
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
const baseline=JSON.parse(await readFile('config/evaluation-criteria-baseline.json'));
const mismatches=[];
for(const entry of baseline.files){
 const sha=createHash('sha256').update(await readFile(entry.path)).digest('hex');
 if(sha!==entry.sha256)mismatches.push(entry.path);
}
console.log(JSON.stringify({status:mismatches.length?'out_of_sync':'verified',mismatches}));
if(mismatches.length)process.exitCode=1;
JS
```

このSHA検査は保守・開始前の確認用。パイプラインが毎記事に正本を読み直して自動的に要約を更新する仕組みではない。
