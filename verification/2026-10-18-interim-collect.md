# 暫定の23時取得ジョブ（Claude Code設置、2026-10-18）

Codexの利用上限で停止中、P3のlaunchd未登録・heartbeat一時停止のため、23時の取得が実行されない状態だった。利用者の依頼で、取得だけを行う暫定launchdジョブを用意した。モデルは使わない。

- ラベル：`jp.article-evaluator.interim-collect`（毎日23:00と23:40）
- 実体：`~/Library/Application Support/article-evaluator-interim/collect.sh`
- 実行内容：`collect-candidates.mjs --new-limit=50 --popular-limit=8 --repair`（Node：ChatGPT同梱 v24.21.0）
- 見送り条件：`jp.article-evaluator.pipeline` が登録済み、または `run-lease.json` の heartbeatAt が15分以内
- 実行前に state.json・evaluation-queue.json を同フォルダの `backup/` へ複製
- ログ：`~/Library/Logs/article-evaluator-interim-collect.log`
- 評価・保存・同期は行わない。取得分はキューに残り、P3パイプラインが評価する。

## Codexへの申し送り

P3の `install-pipeline-launchd.mjs` で本番登録する際に、次で暫定ジョブを削除すること。

```bash
launchctl bootout gui/$(id -u)/jp.article-evaluator.interim-collect
rm ~/Library/LaunchAgents/jp.article-evaluator.interim-collect.plist
```
