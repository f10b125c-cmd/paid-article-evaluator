# スクリプト版パイプラインの運用

P3の新方式。評価には `gpt-6-luna` を使い、報告専用チャットもLunaで動かす。

## 起動

- launchdラベル：`jp.article-evaluator.pipeline`。
- 毎時0分に管理スクリプトを起動する。初回の開始日時は `.codex-runtime/pipeline/schedule.json` の `enabledFrom` に保存する。
- 23時〜翌6時（6時を含む）は件数に関係なく通常処理する。7時〜22時は評価キューの `pending` / `needs_review`、未同期 `pendingSync`、または保存再開データがある場合だけ通常処理し、すべて空ならモデル・収集・同期を起動せず `DAYTIME_IDLE` で終了する。
- 23時分の取得バッチが未取得なら取得する。取得漏れは次の起動で回復し、不完全な取得バッチは `--repair` する。
- 取得量は媒体ごと新着50件・人気8件。既存の持ち越しもキューに残す。
- 新着→持ち越し新着→来歴不明→人気。同枠ではBrain・note・Tipsを交互に処理する。
- 1回最大41候補・50分。32候補を約35分で処理した実測から、45分の新規処理枠に合わせて `floor(32 × 45 / 35) = 41` 件とする。最後の5分を一括同期用に確保し、45分に達したら新しい記事処理を区切る。上限到達はcheckpoint。次の起動で続ける。
- 朝の報告には直近24時間のUSAGE_LIMIT発生時刻と、その東京日付の評価トークン累計を含める。累計はrunログに記録された評価試行の `input_tokens` と `output_tokens` を合算し、usageが返らなかった試行がある場合はその件数を示す。
- 有効なワーカーリースがある起動は処理を行わない。自分と同じ所有者名でも二重起動を認めない。
- Nodeは24系を `.codex-runtime/pipeline/bin/node` に配置し、キャッシュ更新で失われない絶対パスを使う。PATHの古いCodex CLIではLunaを使えないため、`config/pipeline.json` のアプリ同梱CLIを使う。

## 処理と失敗

1. 通常のページ描画と公開範囲のスクロールによる遅延読込を待ち、無料範囲の本文と公開画像を一時保存。撮影後も同じ本文・購入境界・画像一覧であることを照合する。画像だけの記事は、実際に撮影したPNGがある場合だけ評価へ進める。
   Brainの購入境界直前のフェードに重なる段落は、DOMの隠れた文字を取得せず、通常表示の公開ピクセルを撮影して本文の補完に使う。フェード・クリップ・固定UIは変更しない。境界までの可視部分を撮影できた場合だけ`scoped_visible_text_and_pixels`とし、欠落理由・補完単位数を保存する。他の欠落は未確認を維持する。
2. 1記事1回の新しい評価セッションを `codex exec --ephemeral` で起動。本文・添付画像・要約した採点基準を渡す。ツールとWeb検索は無効。
3. 評価JSONから既存の保存処理で三ファイルを生成。購入判定・集計点の計算は既存コードが担当する。
4. 起動の最後に、候補一覧を同期し、保存済み記事があればまとめてD1へ同期して要約JSON・評価JSON・詳細評価・執筆ノートの4要素を内容指紋で照合する。記事を処理できず中断した起動でも、現在の候補一覧を最後に同期する。同期失敗時は全対象を未同期のまま保持し、次の起動で再採点せず全件を再送・照合する。評価が利用枠等で止まった場合も、保存済み分は残り時間とリースが有効なら同期する。

stage/evaluate/syncは最大2試行。技術的失敗は理由コードを記録し別の記事を継続する。COLLECTとPULLも失敗コードを記録して候補評価を続ける。認証・利用枠・指定モデル・リース・時間上限のエラーはその起動を止める。保存済みで同期だけが残った記事は、再採点せず同期を再開する。保存工程での中断は、記録済みの評価JSONから再開する。

実行記録が `running` のまま残っていた場合、次の起動で排他リースを取得した後に `interrupted` として終了時刻・経過時間を記録する。前日以降の中断は朝報告と実行監視の異常に含める。保存済み・未同期の記事は既存の同期待ちから回復する。

評価JSONの `id`・記事情報・観測範囲はステージングと設定から作った値を正とし、モデル出力に違いがあれば内容を残さず差分フィールド名だけを記録して正規値へ戻す。

評価対象外にできる技術的理由は、読取の2回確認でHTTP_404（記事削除）またはCOPY_GUARD_SUSPECTED（コピー防止の疑い）が確定した場合だけ。過去の対応する保留記録も移行し、再試行日時を解除する。利用者の不要判断とは区別し、保存済みレポートは削除しない。対象外のみの起動でも一覧を同期する。その他の失敗は評価可能な記事として保留・再試行し、成功率の分母に残す。

読取・評価のその他の技術的保留には再試行日時を保存する。同じ原因の連続失敗は1・2・4・8・16・24時間（以後24時間）の待ち時間を置き、その間は既存順序で次の未試行候補へ進む。候補を不要・完了にはしない。認証・利用枠・モデル設定・リース・staging全体の障害、および保存済みの同期待ちはこの待ち時間の対象にしない。

一時本文・画像は保存後または失敗後に削除する。手動の `stage:public` と確認作業は `.codex-runtime/manual-staging/` を使い、P3の `.codex-runtime/staging/` から分離する。P3自身は実行IDで所有を確認して後片付けする。P3用stagingに実行IDのない記事が残っている場合、24時間以上経過し、書込ロックがなく、記事JSONにも実行IDがないものだけを `.codex-runtime/staging-quarantine/` へ移動してから処理を続ける。これは削除ではなく退避である。新しい手動stagingやP3所有のstagingは容量停止の対象として保持する。

## 報告

- 6時の管理起動では、中断記録の確認直後かつ時間のかかる復旧・収集より前に朝の集計を1日1回保存する。6:10通知処理にも未作成時の生成確認を置き、配信前に最新の使用量を反映する。
- 同じ処理エラーが3起動連続した場合（記事単位の失敗・取得・D1など）、通知を1件作る。`STAGING_CAPACITY` は2起動連続で通知し、朝の報告にも「処理停止」として表示する。続いて同じエラーが出ても同じ連続期間では増やさない。
- 通知CLIは管理処理と独立して、3時間の実行記録欠落と6:30以降の朝集計欠落も監視する。開始前は監視しない。記録欠落から原因までは断定しない。
- 通知ラベル `jp.article-evaluator.notifications` は毎日06:10に、`jp.article-evaluator.notification-retries` は07:10・08:10・09:10に通知キューを確認する。pending/claimedがある場合だけ `codex exec resume <通知スレッドID>` で既存のLuna報告チャットに1ターン実行させ、空ならモデルを起動しない。resume失敗はpendingへ戻し、時刻・理由・stderrを日別dispatch記録に残す。失敗理由はpendingの朝報告本文にも追記し、次回の配信機会に再試行する。実行完了後、最終回答に通知本文と一致する配信確認コメントがあることを検証してから `sent` にする。朝報告は06:00のpipeline起動で作られ、Lunaは `enabledFrom` 後の最初の実行ログからメタデータだけを読んで実測も報告する。
- 通知用のモデル起動は通常1日1回で、朝報告が未配信なら当日最大3回再試行する。通知チャットは取得・評価・同期を実行しない。
- 通知キューは `notifications.sqlite`。`claim` は配信予約であり送信済みではない。前回のチャットの実際の最終回答に本文と配信記録があることを確認した後、`sent` を記録する。履歴不足・配信不明は自動再送しない。

## 記録の場所

すべてプロジェクト内のローカル非公開領域。

- `.codex-runtime/pipeline/latest-run.json`：最新実行の工程・記事・所要時間・使用トークン・理由コード。一括同期の正確な時間・対象ID・件数はsyncBatchに記録する。記事行のSYNC/VERIFY時間は一括時間を件数で均等配分した参考値（`syncTimeAllocation: equal_share_of_final_batch`）で、`elapsedMs`にもこの配分値を加える。
- `.codex-runtime/pipeline/runs/`：実行ごとの履歴。
- `.codex-runtime/pipeline/notification-dispatch/`：日ごとのLunaへのキュー結果。
- `.codex-runtime/pipeline/state.json`：保存の中断点・未同期記事・連続エラー。
- `.codex-runtime/pipeline/morning/`：朝の集計。
- `.codex-runtime/pipeline/evaluations/`：評価の実測値。再試行の各呼び出しは実行履歴にも残す。
- `.codex-runtime/cloudflare/sync-manifest.json`：D1の送信・内容照合の指紋。
- `.app-data/operations/run-lease.json`：実行中ワーカーのリース。

D1へ本文全文・PNG・購入済み一覧・認証情報を送らない。運用ログにも原文・画像・CLIの生の出力を複製しない。

## 手動確認と停止

Nodeの例：`/Users/apple/Projects/記事評価アプリ/.codex-runtime/pipeline/bin/node`。

- `node scripts/pipeline-run.mjs`：開始前は `NOT_ENABLED_YET` で終了する。
- `node scripts/pipeline-run.mjs --once --max-articles=10 --stop-after-synced=5`：開始時刻を待たず1回だけ実行。指定した最大10候補の範囲で完成評価の保存5件に達したら記事処理を止め、最後にまとめて同期・照合する。本番データへ保存・同期する。
- `node scripts/pipeline-notifications.mjs peek`：送信待ち確認。配信証拠なしに `sent` を実行しない。
- `npm run stage:public -- brain|note|tips <記事URL>`：P3キューやstagingを変更せず、`.codex-runtime/manual-staging/` に手動確認用の読取結果を保存する。
- `node scripts/install-pipeline-launchd.mjs --dry-run`：設定生成と構文確認。起動予約は登録しない。
- `node scripts/install-pipeline-notifications-launchd.mjs --dry-run`：06:10通知と07:10・08:10・09:10再試行のLaunchAgentを生成・検査する。起動予約は登録しない。
- 同じ定義の再インストールは開始日時を維持する。登録済みと異なる定義は旧登録をbootoutしてから新しいplistをbootstrapし、launchctlの登録状態を再確認する。稼働中ワーカーがいる場合は、その終了を確認してから登録を更新する。
- 起動予約の停止：`launchctl bootout gui/$(id -u)/jp.article-evaluator.pipeline`。通知予約の停止：`launchctl bootout gui/$(id -u)/jp.article-evaluator.notifications` と `launchctl bootout gui/$(id -u)/jp.article-evaluator.notification-retries`。動作中の記事処理は実行中の管理プロセスの終了まで続く。

有効なリースや生存プロセスのロックを削除しない。認証情報・OAuth・D1のSecretは自動変更しない。権限や認証を直す必要がある場合は、記録された工程と理由を確認してから対応する。

## Windowsで実行する場合

Windows対応は、コードとタスク登録手順を用意した段階である。Mac上の実行を止めてローカルデータを移すまでは、Windowsから本番パイプラインを起動しない。

1. Node.js 24系を導入し、リポジトリで `npm ci` と `npx playwright install chromium` を実行する。Cloudflare同期を使う場合は `npx wrangler login` も行う。
2. 元のMacのスケジューラを停止し、実行中プロセスがなく、`.app-data/operations/run-lease.json` に有効なリースがないことを確認する。上記のMac停止操作と状態確認を済ませてから次へ進む。
3. `.app-data` と `.codex-runtime` は秘匿されたローカル運用データとして、承認済みの安全な方法でWindowsへ移す。キュー、レポート、実行履歴、通知履歴、同期指紋を引き継ぎ、本文・画像・認証ファイルをGitHubやチャットへ置かない。キュー、staging、リースの手編集は禁止。
4. リポジトリ直下に `.env.local` を作り、Windowsで利用するCodex通知スレッドを設定する。例：

   ```dotenv
   ARTICLE_EVALUATOR_NOTIFICATION_THREAD_ID=<Windowsで使用する通知スレッドUUID>
   ARTICLE_EVALUATOR_CODEX_BINARY=codex
   ```

   Codex CLIがPATH上の `codex` として見つからない場合は、`ARTICLE_EVALUATOR_CODEX_BINARY` に実行ファイルの絶対パスを指定する。WindowsではCodex CLIのログインとWranglerの認証も、タスクを登録する同じWindowsユーザーで済ませる。
5. 事前確認は `npm run pipeline:windows -- --dry-run`。準備が揃った後、明示的な登録は `npm run pipeline:windows -- --install --mac-stopped`。登録内容は毎時の評価パイプライン、06:10通知、07:10・08:10・09:10再試行。登録状態の確認は `--status`、削除は `--uninstall`。

Windowsタスクはユーザーの対話ログオンで実行するため、Codex CLI認証を引き継げる同じアカウントでサインインしている必要がある。毎時の境界と朝の通知時刻はWindowsのローカル時刻で判定されるので、東京時間で運用する場合はWindowsのタイムゾーンを東京にする。PCがスリープ中は実行せず、スリープ復帰時に期限超過分を開始する。別PCのcloneには本番データが含まれないため、これらの前提を満たす前に `--install` や `pipeline:run` を実行しない。

Windowsの定期タスクは同梱の `scripts/windows-hidden-launch.vbs` からNode 24と `scripts/run-windows-scheduled.mjs` を起動する。登録時にファイルの存在と登録後の起動先を確認する。`--status` で直近の終了コードと起動先を確認できる。Store版Codexの更新で設定済みのWindowsAppsパスが消えた場合は、インストール済みパッケージから実行ファイルを再検出する。評価開始前にCLIの起動を確認し、失敗時は記事ごとの再試行を止める。保存済みの未同期分は先に同期する。D1の内容照合が30時間以上更新されない場合は、独立した通知処理が異常を記録する。

noteの匿名表示が障害画面になった場合、`scripts/diagnose-note-public.mjs` で通信の許可判定と画面状態を確認できる。`--verify-reader` は過去の失敗3件を公開範囲の読取処理で再確認する。2026-12-16にViewerQueryへ `proPlanTier` が追加され、旧SHAの許可判定で遮断されたため、差分を確認したSHAを追加した。未知のクエリは許可しない。同じ初期化障害が同一実行中に2件発生した場合は、その実行のnote処理を区切り、他サイトの処理を続ける。修正後の保留分はリースがないときに `queue:requeue -- --reason=STAGE:PUBLIC_PAGE_INITIALIZATION_BLOCKED --include-open` で戻す。
