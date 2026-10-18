# 読み取り事前チェック（10/17バッチ新着150件）

実施：2026-10-18 06:4x〜07:3x JST、Claude Code。現行 `stagePublicCandidate`（Codex P1版、未コミット差分を含む作業ツリー）を、P3の `.codex-runtime/staging` とは別のrootで実行。本文・画像は結果記録後に即削除。キュー・レポート・D1は変更していない。全結果：[2026-10-18-read-precheck-results.jsonl](2026-10-18-read-precheck-results.jsonl)

## 集計

| 媒体 | 成功 | 失敗 | 失敗コード |
| --- | ---: | ---: | --- |
| Brain | 47 | 3 | READER_INVALID_OUTPUT 3 |
| note | 26 | 24 | BODY_OR_BOUNDARY_UNCONFIRMED 24 |
| Tips | 38 | 12 | PUBLIC_CONTENT_CHANGED 6、COPY_GUARD_SUSPECTED 6 |
| 合計 | 111 | 39 | |

- 画像：成功111件で207枚中205枚を撮影。未撮影2枚は PUBLIC_IMAGE_OBSCURED（Brain 1、Tips 1）。
- Brainは成功47件すべてで omittedUnits>0（本文の一部除外あり）。
- 1件の平均6.8秒、最長115秒。

## 原因の調査（各1件で再現、確信度：中）

1. **Tips PUBLIC_CONTENT_CHANGED**：最初の本文読取が遅延読込前に行われる。画像撮影のスクロール後に画像（9〜11番）が追加され、19単位が transparent_descendant になり、前後比較が不一致。記事の変更ではない。例：tips.jp/u/ochaaa_100/a/ainoteochaaa
2. **note BODY_OR_BOUNDARY_UNCONFIRMED（撮影後）**：撮影前の読取は成功し、撮影後の再検証で本文・購入欄・article要素が0件。撮影操作でページが別画面へ遷移・再描画された可能性。例：note.com/jankenpon_gcp/n/n48643dc535a5
3. **note BODY_OR_BOUNDARY_UNCONFIRMED（初回、不安定）**：同じ記事が画像撮影なしの読取では成功し、撮影ありの実行では初回読取で失敗。タイミング依存。例：note.com/ascension_japan/n/ndd26a135a7e6
4. **Brain READER_INVALID_OUTPUT・Tips COPY_GUARD_SUSPECTED**：未調査。

## 失敗一覧

| 媒体 | コード | 記事 |
| --- | --- | --- |
| brain | READER_INVALID_OUTPUT | [3日坊主は意志の弱さじゃなかった——ダイエットが続かない「本当の理由」と、もう失](https://brain-market.com/u/mekuru644/a/bzgTMzUjMgoTZsNWa0JXY) |
| brain | READER_INVALID_OUTPUT | [【2026年最新】AIでシフト作成｜売上・来客数・スタッフの希望からたたき台を作](https://brain-market.com/u/koemusubi/a/bxgzMwcjMgoTZsNWa0JXY) |
| brain | READER_INVALID_OUTPUT | [ファスティング入門バイブル](https://brain-market.com/u/yogamakitango/a/b0YzMwcjMgoTZsNWa0JXY) |
| note | BODY_OR_BOUNDARY_UNCONFIRMED | [【X運用】自力で100ポストを徹底添削して見えた！ファン化を遠ざける7つの大罪](https://note.com/jankenpon_gcp/n/n48643dc535a5) |
| note | BODY_OR_BOUNDARY_UNCONFIRMED | [占い師のSNS、何を発信すればいいの？ネタに一生困らない「相手の問い」発想法と3](https://note.com/genial_stilt6328/n/n021e2451f27a) |
| note | BODY_OR_BOUNDARY_UNCONFIRMED | [【波動通信】波動を強力に引き上げる7つの裏技｜99％の人が見落としている魂の整え](https://note.com/ascension_japan/n/ndd26a135a7e6) |
| note | BODY_OR_BOUNDARY_UNCONFIRMED | [【置き配を、入居した日からデフォルトにする】そのまま使える！初めての宅配便受け取](https://note.com/otouhu_niisan/n/n77666f053f9a) |
| note | BODY_OR_BOUNDARY_UNCONFIRMED | [ThreadsのタグをChatGPTに3つ出させる](https://note.com/threads_hajimete/n/nebbf34a7943f) |
| note | BODY_OR_BOUNDARY_UNCONFIRMED | [お前はまだ、自分の可能性に気づいてない](https://note.com/rei_no1host/n/nea01f627f641) |
| note | BODY_OR_BOUNDARY_UNCONFIRMED | [ChatGPTでかわいく作れる♡もかの画像プロンプト集【随時追加】](https://note.com/moca_aiwork/n/n75f4b01ee6e9) |
| note | BODY_OR_BOUNDARY_UNCONFIRMED | [「40代男性医師・婚活はじめました」各論16 症例#11 夢を実現したかった女性](https://note.com/kerotan_frog/n/n32ab38e6fc6e) |
| note | BODY_OR_BOUNDARY_UNCONFIRMED | [「AIが作ったアプリ、なんかダサい」　UI/UXに悩んでいるあなたへ ”〇〇〇〇](https://note.com/ai_money_labo123/n/nf67b35ed8279) |
| note | BODY_OR_BOUNDARY_UNCONFIRMED | [【教育費準備チェックリスト＆記入シート付き】わが家のお金を整理する方法](https://note.com/pochii0208/n/n4106248a6edf) |
| note | BODY_OR_BOUNDARY_UNCONFIRMED | [専業FX 週間で500pips 1日あたり50～100pips前後  スキャルピ](https://note.com/noa3501/n/nb8a39d38c0e0) |
| note | BODY_OR_BOUNDARY_UNCONFIRMED | [運命の人とは、一度離れてもまた出会うのでしょうか](https://note.com/modern_python548/n/n3c47fafe5c47) |
| note | BODY_OR_BOUNDARY_UNCONFIRMED | [貯金が苦手な人のための家計改善ガイド｜固定費の見直しチェックリストとコピペ用テン](https://note.com/tekicyu3/n/nc70fef3df74c) |
| note | BODY_OR_BOUNDARY_UNCONFIRMED | [Gemini 4 Argon、出力トークンが1Mに拡張されたと聞いて覗いたら、自](https://note.com/beniya7165/n/n176c81bf1228) |
| note | BODY_OR_BOUNDARY_UNCONFIRMED | [【本格稼働初月39万円超】Threads×Amazon収益化完全ガイド](https://note.com/thereds_amazon_y/n/nbcce1f4bed36) |
| note | BODY_OR_BOUNDARY_UNCONFIRMED | [貯金はいくら？と聞きにくい。お金の話は、目的と話せる範囲から始める](https://note.com/hitorimise/n/n252093bd58fa) |
| note | BODY_OR_BOUNDARY_UNCONFIRMED | [スピリチュアル仮説](https://note.com/overweight08/n/ne3e212e773a5) |
| note | BODY_OR_BOUNDARY_UNCONFIRMED | [【スキル不要】家計簿アプリが続かなかった私が、AIにコピペ1回で「自分だけの家計](https://note.com/tadano_money/n/n3da01856f498) |
| note | BODY_OR_BOUNDARY_UNCONFIRMED | [フォロワー300人で月30万！才能に頼らず「仕組み」で稼ぐ占い ココナラ×Thr](https://note.com/chackey_1000/n/nbc8fc6cdbcb6) |
| note | BODY_OR_BOUNDARY_UNCONFIRMED | [AIを使ってコンテンツ販売で稼ぐ方法｜初心者が0から商品を作り、売上を目指す実践](https://note.com/tenten43/n/n5bcbbd242a5f) |
| note | BODY_OR_BOUNDARY_UNCONFIRMED | [【副業】フォロワーが少なくても届く！楽天アフィリエイト＆ROOM「購買につながる](https://note.com/nice_willet532/n/n4f49f5b9c54a) |
| note | BODY_OR_BOUNDARY_UNCONFIRMED | [【先着20部のみ　ワンコイン500円】「AI株で一発逆転」の罠と、月3万円積立の](https://note.com/happy_quokka8524/n/nde076f4835ef) |
| note | BODY_OR_BOUNDARY_UNCONFIRMED | [【0から始めるX運用スタートキット】](https://note.com/r00r/n/nc48c40551949) |
| note | BODY_OR_BOUNDARY_UNCONFIRMED | [ひよりと過ごす、ちょっと特別な休日。🤍](https://note.com/hiyori_noheya/n/n9d718492fca7) |
| tips | COPY_GUARD_SUSPECTED | [⛩️東京都 代々木八幡宮　「芸術・芸能の才能が花開く！木々に囲まれたパワースポッ](https://tips.jp/u/dryadesuigetsu/a/stQmQ95u) |
| tips | COPY_GUARD_SUSPECTED | [【タップル完全攻略】マッチングから初デートまで｜アクティビティで出会いをつくる全](https://tips.jp/u/rebirth_dogcat/a/oJ8SKjae) |
| tips | COPY_GUARD_SUSPECTED | [🍀トイレの運気を下げるニセ開運法](https://tips.jp/u/dryadesuigetsu/a/OyWXbwqm) |
| tips | COPY_GUARD_SUSPECTED | [🏠「お金に困る家ってどんな家〜？Part.2」](https://tips.jp/u/dryadesuigetsu/a/JkoT8OTN) |
| tips | COPY_GUARD_SUSPECTED | [🏠土地や地域の運気が下がる前に起こっている4つのポイント！](https://tips.jp/u/dryadesuigetsu/a/AfBFxzWG) |
| tips | COPY_GUARD_SUSPECTED | [⛩️本当は怖い！神様からの「災厄」の贈り物](https://tips.jp/u/dryadesuigetsu/a/Jlo38UUh) |
| tips | PUBLIC_CONTENT_CHANGED | [後発組の初期垢でも売れる【AI×note販売戦略】](https://tips.jp/u/ochaaa_100/a/ainoteochaaa) |
| tips | PUBLIC_CONTENT_CHANGED | [CodexとClaude Code、月3,000円のプランを2つとも活かす。「正](https://tips.jp/u/tactia_ai/a/aWUvg4SJ) |
| tips | PUBLIC_CONTENT_CHANGED | [【初心者・後発組でもこれなら始められる！】AIツール×Substack自動化完全](https://tips.jp/u/Yu_AIagent/a/neMlo6lg) |
| tips | PUBLIC_CONTENT_CHANGED | [noteの投稿を続けたい人のための【Gensparkでのnote自動運用の教科書](https://tips.jp/u/Yu_AIagent/a/zZqrgHy7) |
| tips | PUBLIC_CONTENT_CHANGED | [【初心者OK】ChatGPT×LINEスタンプ量産術！AIで自動化する「専用ツー](https://tips.jp/u/harupt/a/cQIzpAlk) |
| tips | PUBLIC_CONTENT_CHANGED | [受発注ツールを自作して5か月｜「できますか？」から始める、Claude Code](https://tips.jp/u/orbital-ai/a/LzV3JWMs) |

## 画像の一部未撮影

| 媒体 | 画像番号:理由 | 記事 |
| --- | --- | --- |
| brain | 1:PUBLIC_IMAGE_OBSCURED | [ココナラの最初の1件が売れる出品文がわからない人へ。AIで下書きして、30分で出](https://brain-market.com/u/makikema/a/bwkzMwcjMgoTZsNWa0JXY) |
| tips | 0:PUBLIC_IMAGE_OBSCURED | [マイクロ法人設立のための法人事業の作り方](https://tips.jp/u/imbuddy/a/7Og2FCel) |
