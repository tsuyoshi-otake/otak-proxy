# Windows の WinHTTP フォールバックと診断（#192）

## 要件

Windows 上で WinINet の固定プロキシも PAC・WPAD の設定もないとき、WinHTTP の固定プロキシをシステムプロキシとして使う。環境変数・VS Code・プラットフォームの検出順は既存設定に従う。On と Off のどちらでも Windows の設定を変更しない。

## 設計

- WinINet・WinHTTP の固定設定で `http=` または `https=` の片側だけが指定された場合は `unknown` として直前の設定を保持する。読み取れた片側指定を別の取得方法で上書きしない。プロトコル指定のない単一の接続先は両方に使う。認証情報に含まれる等号はプロトコルの指定と区別する（#193）。
- `PlatformProxyDetection.detectWindowsProxy` が優先順位を決める。WinINet の読み取り失敗時は別経路に切り替えない。ユーザーキーの不在が判明した場合は WinHTTP を確認する。
- `WindowsProxySettings.readWinHttpProxy` がレジストリの `WinHttpSettings` を読み、取得・解析できなければ `netsh winhttp show proxy` を一度だけ実行する。固定プロキシは HTTP・HTTPS・除外リストを保って既存の `windows` 検出結果に渡す。直接接続は `direct`、判定不能は `unknown` とし、直前の設定を誤って解除しない。
- `WindowsProxyDiagnostics` が診断用の認証情報を除き、両方の固定プロキシが有効なときに接続先と除外リストを比較する。片方だけの設定を不一致とせず、除外リストの順序と重複も無視する。
- `ProxyRuntimeDiagnostics` は Windows の観測値だけをキャッシュする。プロキシが無効なときの WinHTTP 残存は診断ごとに判定する。残存は意図的な設定もあり得るため、自動修復の対象にしない。リセットには従来どおり専用設定・コマンド・確認が必要。

## 検証項目

| Verify | Expect |
| --- | --- |
| `npm run test:unit:parallel` | WinINet・PAC・WPAD の優先、WinHTTP の単一・分割設定、直接接続、権限拒否、解析不能、認証情報の除去、不一致の判定が通る。 |
| `npm test` | 隔離した VS Code 上で自分が書いた値を除いた再検出、並行診断と切り替え、手動リセットの承認・拒否・失敗が通る。 |
| `npm run lint` と `npm run lint:unicode:dist` | ソースと配布対象に静的検査のエラーがない。 |

## 検証結果

単体テストは 1,903 件成功、環境依存の 5 件をスキップ。隔離した VS Code 1.106.3 では 800 件成功し、必須スイートのログ検査も通過した。作成した VSIX を展開し、読み取りモジュール、16 言語の診断文、不可視文字検査の結果を確認した。

実機では設定の読み取りと `netsh` の照合のみを行った。固定プロキシの切り替え、取得失敗、リセットの実行と拒否はコマンド応答を模擬して検証した。実際の社内プロキシや Remote-SSH 接続先への適用は未検証。
