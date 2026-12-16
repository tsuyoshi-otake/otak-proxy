# #176 Off の確定、再検出と予備プロキシの復旧

作業場所はリポジトリのルート。上限は8回。

- C1 同期と連打。Verify: `npm test` で設定適用中に再クリックして同期の Off を挟む。Expect: 再有効化・成功通知がなく、最後は Off。3回目は新しい Auto。
- C2 旧 URL。Verify: `npm test` で前回の URL を保持して再検出する。Expect: 失敗時は Off、書き込みなし。変更時は新しい URL だけを適用。
- C3 監視開始。Verify: `npm test` で適用後の OS 読み取りを保留する。Expect: Off が先に完了し、遅れた結果が設定を変更しない。適用中の書き込みは完了を待つ。
- C4 復旧。Verify: `npm run test:unit:parallel` と `npm test` で PAC と WPAD の定期確認、フォーカス復帰、失敗、復旧を検証する。Expect: 待機中のみ再試行し、応答の証拠を得た時だけ復帰。
- C5 通知。Verify: `npm test` で直接接続、PAC、WPAD の有効化通知を比較する。Expect: 自動構成を検出した時だけ種類を明示し、重複なし。
- C6 回帰。Verify: `npm run lint`、`npm run test:unit:parallel`、`npm test`、`node scripts/ci/check-host-lane-log.mjs <log>`、`git diff --check`、プロセス一覧。Expect: コンパイル、静的解析、既存・追加テストに失敗なし。必須スイート実行、残存プロセス0件。
