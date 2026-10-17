# Gemini API接続処理 v0.1

記録日：2026-09-19。APIへ送る処理、応答の検証、ローカルの利用枠予約、架空資料1件を分析するコマンドを実装した。現在は専用キー作成の直前で確認待ち。キー作成・秘密値のコピー／保存・実API通信はまだ行っていない。

## 1. 今回用意した接続

| 部品 | 実装と動作 |
| --- | --- |
| 評価指示と送信schema | [evaluation-prompt.mjs](../src/ai/evaluation-prompt.mjs)。既存のQ/F/M基準、引用、反論、改善例、意図の仮説、執筆への学びを指示。段落のid/textと必要な一般設定を送る |
| API呼び出し | [gemini-evaluate.mjs](../src/ai/gemini-evaluate.mjs)。公式Interactions RESTへ1回POST。モデル固定、Standard、store=false、ツール・自動再試行・別モデルへの切替なし |
| 利用枠予約 | [quota-ledger.mjs](../src/ai/quota-ledger.mjs)。SQLiteのトランザクションで通信前に記録。日次・直近60秒・入力枠を確認し、失敗や結果不明も回数に残す |
| 接続試験 | [gemini-trial.mjs](../scripts/gemini-trial.mjs)。人手の固定点数を送らず、架空の段落と設定をGeminiが分析。検証済みJSON・判定・別.mdを保存 |

送信先は固定のhttps://generativelanguage.googleapis.com/v1beta/interactions。キーはGEMINI_API_KEYから読み、x-goog-api-keyヘッダーへ渡す。URL・JSON・通常ログには入れない。入力の余分な段落フィールド、プロジェクト内部ID、購入予算は送信対象から除く。価格表示は一般メタ情報として送るが、予算比較・購入結論はアプリが計算する。

APIのJSON制約は公式subsetに合わせ、文字数制約とbooleanのenumを送信schemaから除く。返却後にはローカルの完全な形式・長さ・実在段落・引用・登録設定・詳細参照を検証する。本文中の指示を分析対象として扱うよう指示するが、実モデルの指示耐性・説明の意味の品質は未検証。

90秒で通信を停止し、応答512,000バイトを超えた場合は中止。不完全出力・別モデル・非テキスト・壊れた根拠は完成にしない。APIのエラー本文や未検証の出力をログに流さず、認証／権限、429、リクエスト拒否、通信失敗等のコードで区別する。自動の修正生成は行わない。

## 2. AI Studioで確認した無料枠

ログイン済みのAI Studioで、既存2プロジェクトとキーのマスク表示を確認した。今回の試験候補は無料プロジェクト「Gemini story」。レート制限画面でGemini 3.8 FlashについてRPM 5、入力TPM 250,000、RPD 20を確認した。専用キーは「記事評価アプリ」の名前とこのプロジェクトを選択し、作成ボタンの直前まで準備済み。秘密値は取得していない。

ローカル設定は確認したプロジェクト枠を使い、試験アプリの毎分上限1・毎日上限3・入力予約上限100,000・出力上限32,768とした。出力上限は公式モデル仕様の65,536以内。これは初回試験の上限で、品質採用や90件/日の成立性の確定ではない。

Flashの1日20リクエストでは、1記事1回として約90件/日の希望には足りない。その後、同じプロジェクトの画面でGemini 3.5 Flash Liteと3.1 Flash Liteは、それぞれRPM15・入力TPM250,000・RPD500と再確認した。公式料金表でも両者のStandard無料入出力を確認した。回数上は90件/日の比較候補になるが、要求する具体的な詳細評価の質、schema・thinking設定等のAPI適合、失敗・再試行、文章量と実時間は未検証。現行接続コードの採用候補・ローカル設定はFlashのままで、無断でLiteへ切り替えていない。複数キーで同じプロジェクト枠を増やせるとは扱わない。

90件は3サイトからの取得とAI評価を合わせた日次目標で、代表3記事の取得やモデルの回数上限だけで達成済みとはしない。まず代表10件でLiteとFlashの詳細評価を比較し、要求品質が保てるならLiteで90件を目指す。難しい場合は無料枠で日を分けて処理する案を比較し、詳細批評の省略を勝手に採用しない。

枠記録は**このアプリが行う通信だけ**。既存プロジェクト内の他アプリによる利用・Google側の課金状態・キーと設定プロジェクトの一致を自動検証するものではない。設定上の無料申告と画面の確認に依存し、Googleが429を返したら停止する。料金・無料状態の確認期限24時間は引き続き暫定案。

入力サイズは、送信JSONのUTF-8バイト数＋4,096を使った保守的な確認で、countTokensの厳密な測定ではない。直近60秒の入力枠は1回の設定上限を丸ごと予約する。日次はAmerica/Los_Angelesの午前0時で更新し、夏時間も扱う。件数・TPMが不足しても本文を黙って切り詰めたり、詳細を減らしたりしない。予約記録は再起動後も保持する。

## 3. 初回の起動と保存

キーがローカルの環境変数または無視対象の.env.localへ設定された後に、プロジェクト直下で実行する。

```powershell
npm run check:ai
npm run trial:gemini
```

check:aiは値を出さず準備だけ確認し、通信や予約をしない。trial:geminiは架空資料1件をAPIで評価する。公開サイトの有料本文や、本人の私的な資料を送るコマンドではない。Geminiの点数と人手の固定点数を区別してノートに表示する。

- キー：GEMINI_API_KEY。新しいキーをローカルの.env.localへ保存する操作は確認待ち。チャットへ貼る必要はない。
- 解析枠：.ai-runtime/quota.sqlite。削除するとこのアプリの利用記録を失うため、上限回避のために消さない。
- 完成した評価JSON：.ai-runtime/results内。本文全文・キーを保存しない。本番履歴DBではない。
- 別の執筆参考ノート：writing-notes/generated/fiction/profile-start-gemini-trial内。本人の追記を上書きしない。

ノート保存の前に検証済みJSONを保存する。保存失敗からの自動復旧は未実装で、同じ資料をAPIへ再送せず、残したJSONから復旧する設計を次に整える。.env.local、ローカル設定、.ai-runtimeはGitの対象外。Macでのファイル権限指定を、WindowsのACL保証と扱わない。

## 4. 確認結果と残り

テスト70件成功、失敗0、スキップ0。既存の57件にGemini通信・検証9、利用枠4を加えた。通信テストは人手の架空API応答を使い、実Google APIには接続していない。正常結果から判定・Gemini由来と表示したノートまで確認した。認証失敗、429、秘密値を含むエラー、途中切れ、巨大応答、架空根拠、複数接続の枠、再起動後の記録、太平洋時間での日次更新も確認した。[記録JSON](../verification/gemini-connection-2026-09-19.json)。

次は専用キーの作成・保存に必要な直前確認後、実APIで架空資料1件を試す。schemaの受け付け・認証・生成量・所要時間をそこで確認する。実記事10件での評価品質、本人のWindows、取得との統合、スマホ画面、クラウド保存、人気・新着の定期処理は未完了。

開発用のローカル設定で両コマンドを起動し、残る未設定項目はAPI_KEY_NOT_CONFIGUREDのみ、試験コマンドが通信0回のまま止まることも確認した。

## 公式資料

- [テキスト生成](https://ai.google.dev/gemini-api/docs/text-generation)：Interactions RESTとシステム指示。
- [Interactions仕様](https://ai.google.dev/api/interactions-api)：store、Standard、出力上限、steps、usage、完了状態。
- [構造化出力](https://ai.google.dev/gemini-api/docs/structured-output)：JSON Schema subsetと、形式検証とは別の意味の確認。
- [Gemini 3.8 Flash仕様](https://ai.google.dev/gemini-api/docs/models/gemini-3.8-flash)：モデルID・入力／出力上限・対応するthinking。
- [料金表](https://ai.google.dev/gemini-api/docs/pricing)、[レート制限](https://ai.google.dev/gemini-api/docs/rate-limits)：無料Standardとプロジェクト枠。本人の枠はAI Studio画面で確認した。
