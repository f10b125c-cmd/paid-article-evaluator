# Cloudflare配信と同期

最終更新：2026-10-11。ローカルのCodex評価と公開一覧で見つけた新着候補をスマホでも読めるようにする構成。Cloudflare Workerが画面とAPIを配信し、D1が評価JSON・評価 `.md`・執筆ノート `.md` を保存する。記事本文やHTML、APIキーは同期しない。

## 保護のしかた

第一候補はCloudflare AccessでWorker全体を保護し、許可する本人のメールアドレスだけにログインを認める構成。WorkerはCloudflareが認証した場合だけ渡す `ctx.access` から本人のメールアドレスを確認する。Zero Trustの無料プラン初期登録で請求情報が必要な環境では、Worker内のアプリログインへ切り替えられる。`ALLOWED_EMAIL` と `APP_ACCESS_CODE` を照合し、成功時だけ署名付きHttpOnlyセッションCookieを発行する。`SESSION_SECRET` が外部へ出ない限り、単に認証ヘッダーがあるだけでは通さない。

静的ファイルは `cloudflare/dist` に作り、評価データを置かない。`run_worker_first: true` により、静的ファイルにもWorkerの認証が先にかかる。Cloudflare Accessを使わない場合も、Worker側のメール＋コード照合と署名付きセッションが残る。D1の読み取りAPIはGETだけで、ブラウザから評価を書き換えられない。

## 初回配備

1. このPCで `npm install` を実行する。Node 24を使う。
2. `npx wrangler login` でCloudflareに接続する。認証情報をソース管理へ入れない。
3. `npx wrangler d1 create article-evaluator-db --binding DB --update-config --location apac` でデータベースを作り、`wrangler.jsonc` に発行されたIDを反映する。既に同名DBがあれば新規作成せずIDを確認して設定する。
4. `npx wrangler d1 migrations apply article-evaluator-db --remote` で `cloudflare/migrations/0001_reports.sql` を適用する。
5. `npm run cloudflare:deploy` を実行する。認証設定がまだないWorkerは503を返す。
6. 可能ならCloudflareダッシュボードの Workers & Pages → `article-evaluator-private` → Access からWorker全体を保護し、本人だけのAllowポリシーを作る。Zero Trustを初めて使う場合は無料プランの初期設定を完了する。現在の公開環境は、請求情報を入力しないためWorker内ログインを使っている。
7. `npx wrangler secret put ALLOWED_EMAIL` で許可する本人のメールアドレスを設定する。Worker内ログインを使う場合は `APP_ACCESS_CODE`（初回ログインコード）とランダムな `SESSION_SECRET` もSecretへ設定する。値はプロジェクトのファイルへ書かない。
8. `npm run cloudflare:sync` でローカルの評価をD1へ同期する。`npm run cloudflare:sync -- --dry-run` は件数だけ確認、`-- --local` はローカルD1の試験、`-- --full` は全件の再同期に使う。
9. 未ログインのブラウザでログイン画面/APIが閉じること、本人のログイン後に評価一覧、16軸、元記事URL、2種類の `.md` が読めることを確認する。

本番のURLはCloudflareが配備後に返す `workers.dev` ドメインを使う。独自ドメインは初期版では不要。

現在の公開URL：<https://article-evaluator-private.f10b125c.workers.dev/>

2026-10-01に公開新着一覧の表示を追加した（Worker版 `b4127760-b29d-4f1c-881b-fc56af6f9211`）。公開一覧から取得した記事のタイトル・URL・ジャンル・初回発見時刻と、収集元の成否だけをD1の `app_meta.latest_discovery` に同期する。購入済み一覧、画像、記事本文、評価前の推測点数は送らない。Brain・note・Tipsの新着を各20件保存し、本番D1のJSON配列でも各20件を確認した。未ログインの `/api/discovery` は403で閉じる。評価済み12件は維持した。

同日、評価済み一覧を先に表示し、新着60件を折りたたみへ移した（Worker版 `c5aecc95-ff9f-4b72-88ba-7a5a7c99fe29`）。新着の評価待ちキューはローカルで持ち越し、D1には公開候補一覧と待ち件数のみ同期する。本番D1で新着各20件・評価待ち60件・評価済みレポート12件を確認し、未ログインの `/api/discovery` は403だった。待ち60件は評価済みを意味しない。

2026-09-30確認：ローカルとD1はともに評価11件で、同期待ちは0件。WranglerのOAuth認証でD1への読み取りに成功した。`.env` に `CLOUDFLARE_API_TOKEN` がないことだけを同期障害と判断しない。定期実行後に公開アプリが増えない原因は、直近の23時タスクが新しい記事を評価・保存していなかったこと。同期障害と評価未実施を分けて調べる。

同日、修正した手順で評価専用タスクを手動実行し、Brainの新規評価1件を保存した。同期後のローカルと本番D1はともに12件、同期待ちは0件。これで保存から本番同期までの経路は再確認できたが、次回23時の自動実行と各サイト20件の完走は別途確認が必要。

2026-09-20に購入済み表示の画面とWorkerコードを配備した（Worker版 `9a9ce709-7769-4f52-bb52-a1a60e63f5a0`）。評価6件のJSON・評価 `.md`・執筆ノート `.md` と一致した1件の購入状態をD1へ送る操作は、自動承認レビューが私的データ送信の明示承認不足として一度止めた。ユーザーが送信内容を明示承認した後に同期し、D1の読み取りで評価6件・購入済み表示1件を確認した。購入済み一覧22件と元画像は同期していない。

2026-09-21に点数表示を更新した（Worker版 `29468d1e-1f7d-4094-845e-ba3c532ab4c4`）。ローカルの未同期評価2件をD1へ追加し、公開APIで合計8件を確認した。カードはQ/F平均の100点満点で色分けし、画面とダウンロード時の評価 `.md` は項目点数を5点満点に換算表示する。D1の保存済みJSON・`.md` 原本は変更しない。

2026-09-21に記事品質・あなたへの適合・販売設計のミニ棒グラフを一覧と詳細へ追加した（Worker版 `c0c1f740-423a-4209-a658-ab9ef86c51ff`）。スマホ幅のローカル画面で表示を確認し、Cloudflareへ静的アセット2件を配備した。古い `CLOUDFLARE_API_TOKEN` はこのアカウントへアクセスできなくなっていたため、`.env` から `.codex-runtime/cloudflare/api-token-disabled.env` へ退避した。現在のWranglerはWorkersとD1に限定したOAuth認証を使用する。D1への読み取りクエリは成功し、8件を確認した。

2026-10-07に、日付ごとの折りたたみ見出しへ80点以上・51〜79点の件数を表示する変更を配備した。評価済み記事の日別集計に加え、新着の日別一覧も評価済み分の点数帯を表示する。Worker版 `aedd00dc-99d0-41b5-80b2-e334d15e53d5`。同日、日付と件数がスマホ幅でも1行に収まるよう見出し・件数の文字サイズと間隔を調整し、Worker版 `90534293-3db7-4b43-9b7f-6591e23cfef7` を再配備した。

2026-10-11に新着記事の表示説明を各サイト最大50件へ更新し、Cloudflareへ配備した。Worker Version ID: `dbc0933f-aa98-4c32-a352-47d7ccf195af`。公開一覧の新着配列はD1同期クライアントでも50件まで受け入れるよう変更したが、今回は候補データ自体は更新していない。次回収集後にBrain・note・Tips各最大50件が実際にD1と画面へ反映されるか確認する。

## 毎日の同期

Codexの23時の処理では、`npm run collect:candidates` で新着候補を更新した後、評価保存が0件でも `npm run cloudflare:sync` を実行する。同期スクリプトは評価JSONと2種類の `.md` および新着候補のハッシュをローカルに記録し、変わった内容だけD1へ送る。同期が失敗した場合はローカルの結果を残し、次回再実行する。D1から記事を自動削除しない。

利用者は2026-09-20、23時の定期実行で新しく保存した評価JSON・詳細評価.md・執筆ノート.mdの毎回のD1同期を明示承認した。購入済み一覧、元画像、有料本文は自動同期しない。

購入済みBrain記事の一覧とスクリーンショットは `.app-data` に置き、全22件の一覧や画像はD1へ送らない。同期時は保存済み評価と一致した記事の「購入済み」または「同一商品か確認」の状態だけを追加する。過去に保存した評価時点の点数・判定は書き換えず、画面で現在の購入状態を別表示する。題名・作者だけで一致した候補はURL未確認のため、買い直しの前に確認する。

`.codex-runtime/cloudflare/sync-manifest.json` はこのPCにのみ保存する。PCを移した場合やD1を作り直した場合は `npm run cloudflare:sync -- --full` で再同期する。Cloudflare認証、D1の作成、Accessの設定が終わるまでは、この同期を定期実行へ追加しない。

## 確認済みと未確認

Workerのdry-runビルド、未認証時の閉鎖、アプリログイン後の認証済みAPI、SQLの引用符処理をテストした。D1本番へ評価8件と設定v6を同期し、公開APIの件数・購入済み状態1件を読み取り確認した。点数表示はデスクトップ・スマホ幅のブラウザで確認したが、スマホ実機表示は未確認。

参考：[Workers静的アセット](https://developers.cloudflare.com/workers/static-assets/binding/)、[Cloudflare Access for Workers](https://developers.cloudflare.com/workers/configuration/cloudflare-access/)、[D1インポート](https://developers.cloudflare.com/d1/best-practices/import-export-data/)。
