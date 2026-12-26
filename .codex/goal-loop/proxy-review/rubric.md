# #193 全体レビューの修正

作業場所はリポジトリのルート。最大8回。

| 条件 | Verify | Expect |
| --- | --- | --- |
| C1 認証情報 | npm test および診断出力と再読み込みの回帰テスト | トークンが残らず、明示的な更新と削除が保持される |
| C2 設定解除 | npm test と npm run test:unit:parallel | 外部変更を保持し、残存した HTTPS 設定だけを解除できる |
| C3 同期 | npm run test:unit:parallel と npm test | 停止後に開始中の処理が設定を配信しない |
| C4 診断と復旧 | npm test | 秘密値の綴りが判定に影響せず、1要求あたり再試行は最大1回 |
| C5 Windows | npm run test:unit:parallel と npm test | 等号を含む接続先、分割、片側、解析失敗を区別する |
| C6 品質と公開条件 | npm run lint、npm run compile、npm run lint:unicode:dist、リリースの契約テスト | 未使用コードの検査を含めて成功し、対象コミットの CI が未成功なら配布しない |
| C7 最終回帰 | npm run test:unit:parallel、npm run test:unit:isolation、npm test、node scripts/ci/check-host-lane-log.mjs とプロセス確認 | 失敗0、全必須スイート成功、残留ランナー0 |
