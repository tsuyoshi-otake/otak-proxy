# 検証済みのプロジェクト規則

- `[Mocha]` 直列実行では最初のテストより前に全ファイルが読み込まれる。共有の VS Code shim と require キャッシュを変更する場合、退避・変更は suiteSetup、復元は suiteTeardown で行う。#194 で UnadoptedProxyChange.flow と ProxyRuntimeDiagnostics.requiresAuth の2ファイルを両順序で実行し各15件成功。
- `[fast-check]` 通常プロパティは実行ごとの onAllRunsComplete で記録し、既定の失敗通知を残す。意図した失敗として扱えるのは所定の例外・縮小反例・パスを確認した校正用の実行のみ。#194 の PbtRunner.test.ts で並行実行中の通常の失敗、旧記録の再現、失敗理由の不一致を検証。

- `[npm/CI]` npm 11.16 の `min-release-age` は日単位。リポジトリでは `npm config get min-release-age` が `3` になることを確認する。別のクライアントが作ったロックファイルは、インストール前に `BASE_SHA` を比較元のコミットにして `node scripts/ci/check-npm-release-age.mjs` で検証する。境界、重複、取得失敗時の扱いは `npmReleaseAge.test.ts` にある（#186）。
- `[npm/overrides]` npm 11.16 で通った一括の `glob` 上書きは、CI の npm 10.9.9 で `Missing: glob@10.5.0` になった。依存元ごとに上書きし、`@vscode/test-cli` 配下は対象のメジャー版に限定して `test-exclude` の別系統を保つ。両環境で同じロックファイルから `npm ci` と `npm ls --all` を実行し、インストール対象の版と integrity が一致することを確認した（#186）。

- `[lifecycle]` `ProxyMonitor` の開始・停止境界をまたいで完了する非同期検出結果は、世代（epoch）を照合して破棄する。古いライフサイクルの結果を新しいライフサイクルへ公開してはならない。検証: `F-CANCEL-001` と `npm run verify:assurance`（2026-08-15）。
- `[assurance]` リリース判断用の統合証跡は `npm run verify:assurance` で生成し、各テスト実行後に `scripts/assurance/cleanup-test-processes.mjs` が runner survivor 0 件を記録する。検証: `assurance-run.json` の `allPassed=true`（2026-08-15）。
- `[testing]` コンポーネント自身が時刻を採取する future-timestamp 判定は、実時間の `max+1` 境界を直接使わない。時計を注入・固定するか、scheduler 遅延より十分大きい余裕を持つ値を使う。検証: Linux CI run 31818783246 の `ORC-SYNC-005` と 3.2.5 の再検証（2026-08-15）。
- `[concurrency]` lease を更新中の lock record が一時的に読めない場合、lock path が存在する限り競合側は `held` として fail closed する。部分書込みを I/O failure や再取得可能状態として扱わない。検証: Linux CI run 31819660784 と `ApplyLockService.lease.test.ts`（2026-08-15）。
- `[toggle]` 連打時は最終モードに加え、2回目の操作以降の設定書き込み・表示・通知・試行回数を検証する。システムプロキシなしで手動フォールバックの初回拒否直後に再度トグルし、拒否継続と再試行前の復旧を分ける。キャンセル時は追加試行・書き込み・成功通知がいずれも0件。継続時は確認済みの同じ予備プロキシを監視開始時に再検査せず、Off から改めて有効にする時はシステム検出のキャッシュとして使わない。検証は隔離した VS Code 1.106.3 と `ToggleProxyCommand.cancellation.test.ts`（#174）。
- `[ownership]` 複数ツールを並行更新する場合は、同じ適用処理で保存に成功した所有権の差分を次の保存に引き継ぐ。VS Code で先に保存した設定の記録が後続の保存時に失われ、Off がその設定を外部の値と判定する事例があった。削除時は現在値との照合を維持する。検証は `ProxyApplier.parallel.test.ts` の遅延読み取りと、自動復旧後の全設定解除（#174）。
- `[toggle/sync]` Off の検証では適用前の検出・設定書き込み・監視開始時の検出を別々に保留し、同期の Off を挟む。読み取り中は即時に Off、書き込み中は完了後に所有権を確認して解除する。再有効化は旧 URL、キャンセル済みの検出、検出の保存競合を区別する。検証は `ToggleProxyCommand.cancellation.test.ts` と隔離した VS Code 1.106.3 の `http.proxy` 読み返し（#176）。
- `[fallback]` 待機中の再試行は直接接続・PAC・WPAD の各経路で、拒否・DNS 失敗・407 応答を順に与え、通知の種類と復旧後の次回予定消去まで検証する。確認を実行したことと待機を継続することは別の判定。検証は `ProxyMonitor.noSystemProxyTest.test.ts` と `AutoOffFallback.flow.test.ts`（#176）。
- `[WinHTTP]` Windows の固定プロキシはスキームとパスワードの区切りがない `token@host:port` でも認証情報を含む。汎用の文字列マスクだけに頼らず、診断のキャッシュ前に HTTP・HTTPS ごとに公開 URL へ変換する。検出用の値とは分ける。検証は `WinHttpFallback.test.ts` の分割設定と `ProxyRuntimeDiagnostics.test.ts` の同時診断（#192）。
- `[VSIX]` PowerShell で `npm.ps1` が `npm run package:vsix -- --out` の出力先をバージョンとして渡す場合は、ローカルの `.\node_modules\.bin\vsce.cmd package --out $vsix` を使う。生成した VSIX の展開と不可視文字検査まで確認済み（#192）。
- `[credentials]` 同一接続先の手動認証情報を更新したら、フォールバックや履歴に残る旧値が再保存されないことを、別の状態保存と再読み込みを挟んで確認する。SecretStorage への書き込み失敗時に参照が返らない場合もコマンドは失敗扱いとする。検証は `ConfigureUrlCommand.test.ts`（#193）。
- `[sync]` 登録中の無効化でも同期を停止する。再有効化では旧登録の解除を待ち、読み込みの完了時に開始時と同じセッションか確認してから配信する。検証は `SyncRuntimeEnable.test.ts` の登録・初回読み込み・再有効化の各経路（#193）。
