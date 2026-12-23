# Rules (otak-proxy)

作業開始時に必ず読むこと。検証済みの学びだけを載せる。誤りが判明したものは削除する。

## 検証・回帰

- **実装に触る前に、緑のベースラインを記録する。**
  `npm run test:unit:parallel` と `npm test`（VS Code host）の両方。
  2026-12-22（v3.2.27）の基準は、並列レーンも VS Code host も失敗 0 件（host は 779 passing）。以前の「host の既存失敗
  7 件」はもうない。直列の `npm run test:unit` だけは、`UnadoptedProxyChange.flow.test.ts` の 3 件で落ちる
  （`ProxyRuntimeDiagnostics.requiresAuth.test.ts` が共有の shim を読み込み時に書き換えるため。未修正）。
  切り分けは `git stash -u` → HEAD で再実行 → 失敗集合を diff。
  rubric に書くスクリプトの合否（`npm run verify:traceability` など）も、main で 1 回走らせてから書く。期待は
  「main と同じ結果で、増やさない」の形にする。`verify:traceability` は main でも exit 1（2026-09-05 から孤立した
  stable test ID が 5 件。CI はこのスクリプトを実行しない）で、#108 項目 4 の C8 は「exit 0」と書いたため、無関係の
  既存の問題で fail になった（独立検証が `git archive main` で同じ 5 件を確かめた）。

- **`from 'vscode'` を import するテストは unit lane では走らない。** `scripts/run-unit-tests.mjs` の `isVscodeDependentTestFile` が、`vscode` を import するファイルと `.integration.` を外す。`SystemProxyUpdateService.test.ts`、`AutoOffFallback.flow.test.ts`（#152、#158 の回帰テスト）、`ExtensionInitializer` のテストは host lane（`npm test`）でしか走らない。CI では `extension-host-tests` ジョブが host lane の全体を流す（#160 から）。Auto の fallback や Auto: OFF を触る変更は、host lane をローカルでも流してから検証済みとする。host なしで速く回すなら、直接 mocha に shim を付ける（`--require scripts/vscode-shim.cjs`、これらのファイルも走る）— verified by: #158、#160。

- **CI の unit は並列レーンだけなので、直列の `npm run test:unit` だけが落ちる壊れ方は CI に出ない。** 共有の shim を書き換えるテストは、モジュールの読み込み時ではなく `suiteSetup` で書き換える — verified by: 2026-12-22 の調査（143 ファイルを 1 つずつ組にして、原因の 1 ファイルを特定）。

- **Git / npm / pip の書き手の 1 つで失敗の扱いを直したら、残りにも同じ失敗を注入して確かめる。** #138 は Git の時間切れだけを直し、npm と pip では、時間切れの書き込みが残した値を Off が消せない穴が残った — verified by: 2026-12-22 の調査（本物の `ProxyApplier` で apply → 時間切れ → Off）。

- **mode を廃止・移行したら、その mode を条件にする分岐を全部 grep する。** Manual を Auto に移行した後も `mode === Manual` の適用条件が Configure と `settings.json` の経路に残り、使用中の fallback を変えても適用されない — verified by: 2026-12-22 の調査。

- **`npm run test:unit:parallel` は `--bail` 付き。** 失敗の全体像が見えない。
  全件を見たいときは `out/test/**/*.test.js` から VS Code 依存と `.integration.` を除いた
  一覧を作り、`npx mocha --require ./scripts/vscode-shim.cjs --ui tdd --exit` を直接叩く。
  1 つのミューテーションで複数のテストが red になると書くときは、テストを 1 本ずつ（`.only` か単独のファイルで）
  走らせて、それぞれの red を記録する。#108 項目 3 では区間全体のミューテーションで 2 本目の deadlock テストが
  走らず、red の記録が無かった（独立検証 rubric-r3 の C13）。

- **直列化や順序を示すテストは、直列化が無くても同じになる結果だけを assert しない。** #108 項目 3 の
  「配信を 1 つずつ発行順に適用する」テストは、2 つの適用を同じゲートで待たせて enter / exit の順を比べていたので、
  配信の鎖が無くても同じ配列になった（独立検証 C5）。1 本目を止めている間に 2 本目が入っていないことを assert し、
  直列化を外したミューテーションで red になることを確かめる。

- **デッドロックのテストは、処理の鎖全体の完了を、mocha のタイムアウトより短い自前の期限で待つ。** 途中の進み具合
  （適用が終わった、`stop` が呼ばれた）を待つ条件は、デッドロックの前に満たされうる。#108 項目 3 の「停止が並行の
  公開を待つ」テストは、その条件だけを待って終わり、配信の鎖も公開も待たなかったので、区間全体のミューテーション
  でも緑だった（独立検証 C13）。期限切れは `deadlock: <何が> did not settle within <N> ms` のように、テスト自身の
  メッセージで落とす。

- **unit lane は worker ごとに tmpdir と Git / npm 設定を分けている（#103）。** `scripts/lib/unit-mocha.mjs` と
  `scripts/unit-worker-isolation.cjs` が持つ。runner を変えたら `npm run test:unit:isolation` を通す。後片付けは
  runner の `finally` で行い、worker の exit handler には置かない（`--bail` が worker を強制終了する）。
  Git 設定の mutex は worker の tmpdir の中にできる（Windows は `<tmp>/otak-proxy.gitconfig.mutex`、POSIX は
  `<tmp>/otak-proxy-<uid>/otak-proxy.gitconfig.mutex`。#108 項目 4）。`check-unit-worker-isolation.mjs` は共有の
  場所をこの規則で計算するので、場所を変えたら両方を直す。
- **テストが作る一時ディレクトリは、suite の後片付けが消す場所に作る。** unit lane は TEMP / TMP / TMPDIR を
  実行ごとのディレクトリに向けて最後に消すので、`os.tmpdir()` に直接作って消さないテストも unit lane では漏れが
  見えない。mocha を直接動かすと残る（PR #114 の repository モードのテストが `otak-iuc-repo-*` を 2 個残した。
  `makeDir` で suite の `workDir` の下に移し、mocha を直接動かす前後で数が変わらないことを確かめた）。
  同じ仕組みは、テストが `os.tmpdir()` の形を仮定していることも隠す。unit lane の temp は 2 区間以上で、Linux の
  `/tmp` や `D:\` は 1 区間（`isRedactableRoot` が false）。新しいテストは、隔離の preload なし
  （`scripts/unit-worker-isolation.cjs` を付けない）で `TEMP=D:\ TMP=D:\ TMPDIR=D:\` にして 1 回通してから push する。
  #166 の P1 は、Codex が Linux の `/tmp` で動かすまで見えなかった（CI の unit lane も隔離するので観測できない）。
- **mocha を直接叩くときは `GIT_CONFIG_GLOBAL` / `NPM_CONFIG_USERCONFIG` を自分で設定する。**
  分離を用意しているのは `scripts/run-unit-tests.mjs` と `.vscode-test.mjs` の側であって
  mocha ではない。`npx mocha ...` を直に実行すると `GitConfigManager.test.ts` の
  Basic Operations / Round Trip が **実物の `git config --global`** を叩き、
  開発マシンの `~/.gitconfig` を書き換える。2026-09-09 に実際に発生し、
  `~/.gitconfig` が 0 バイトのファイルとして作られた。

  ただし**既存の設定が消えるわけではない**（検証済み: `[user]` セクションを持つ
  gitconfig に対して `git config --global --replace-all http.proxy <url>` →
  `--unset-all http.proxy` を実行しても `[user]` は残る）。テストは set した値を
  unset して片付けるので、元から存在しなかった場合にだけ 0 バイトのファイルが残る。
  それでも他人のホームディレクトリを汚すので、全件実行の前に必ず:

  ```
  GIT_CONFIG_GLOBAL=<temp>/gitconfig NPM_CONFIG_USERCONFIG=<temp>/npmrc npx mocha ...
  ```

  2026-10-03 に再発（#97 の verifier）。`ConfigManagers.crossplatform.test.ts` の errorType テストは
  `http://proxy.example.com:8080` を set して**片付けない**。`~/.gitconfig` の `http.proxy` と
  `~/.npmrc` の `proxy` / `https-proxy` が残り、`git push` が名前解決できない proxy で失敗した。
  上の「テストは片付ける」は全テストには当てはまらない。**verifier や subagent に渡す rubric の mocha コマンドにも
  この env を書き**、rubric に無いテストファイルを直接回さないことも明記する。

- **ミューテーション確認は、戻す前の基準実行が緑であることを先に確かめる。** host lane を `MOCHA_GREP` で
  絞ると、既存の失敗テストにも一致することがある（`unsupported PAC` が `Auto + unsupported PAC + reachable fallback`
  に一致した）。grep は Issue 番号（`(#93)` など）で絞る（#93）。

- **host lane が mocha の集計なしで終わったら、成功扱いにしない。** 拡張ホストが exit code 0 で途中終了することがある
  （#85 の verifier と #93 で 2 回。#93 は `Extension startup OFF self-repair` の途中、#85 は位置を記録していない。原因は未特定）。
  1 回だけ再実行し、止まった位置と再実行の件数を記録する。

- **テスト後にプロセスが本当に終了したか確認する。** `Get-CimInstance Win32_Process` で
  `mocha|vscode-test` を grep。残っていたら CPU を焼き続ける。

- **ブランチを切り替えたら、対応するソースの無い `out/` のビルドを消してからテストを回す。** `tsc` は消えたソースの
  出力を消さず、unit lane と host lane は `out/test/**/*.test.js` をすべて拾う。T04 のブランチでビルドした
  `out/test/security/CredentialDisplayMasking.test.js`（と `out/test/realProxyStateManager.js`）が、T04 のマージ前の
  main から作ったブランチの unit lane で失敗した（#108）。node で `out/**/*.js` と `src/**/*.ts` を突き合わせて探す。
  まとめて消すなら `rm -rf out`（`out` は gitignore 済み、`compile` が作り直す）。#152 のブランチのビルドが残った
  main で、`ProxyMonitor.noSystemProxyTest.test.js` が `setNoSystemProxyTest is not a function` で落ちた（#153）。
  #166 のブランチでビルドした `hostIdentityLeak.test.js` が #165 のブランチに残り、`test:mvp` の unit lane が
  `ERR_MODULE_NOT_FOUND` で 1 件落ちた。規則があったのに、切り替えた直後に `rm -rf out` から始めなかった（#165）。

- **外部仕様の表（Unicode のプロパティなど）は、実物で両方向に確かめる。** 表が実物を覆うこと（漏れ 0）と、
  表のうちその性質を名乗る行が実物に含まれること（非該当 0）。Devin の下書きは Kaithi の記号（U+110BD〜U+110CD）と
  Egyptian の format controls（U+13430〜U+1343F）を Default_Ignorable として入れ、漏れだけを見る網羅テストは
  通っていた。Node 26 で `/\p{Default_Ignorable_Code_Point}/u` を全コードポイントに当てて見つけた（#108）。

- **入力を正規化してから検証するときは、正規化が拒否すべき文字を消さないか確かめる。**
  `String.prototype.trim()` は末尾の `\n` も消すので、拒否していた `http://proxy.com/\n` が
  `http://proxy.com/` になり、受理された（property test の反例、#108）。proxy URL の正規化で除くのは ASCII の空白だけ。

- **property test の期待値は、コードがどの値を返すか（加工前か、保存用に加工した値か）を設計で確かめてから書く。**
  `ProxyStateManager` の Property 3 は、in-memory の fallback から読んだ `lastError` を
  `sanitizeProxyStateForPersistence` の結果と比べていた。`writeState` は加工前の state を memory に持つ（#27 から）
  ので、加工で変わる文字列（反例 `'#:#@'`）が生成されたときだけ落ちた（#108 の host lane で発見）。見つけた反例は
  fast-check の `examples` に入れ、seed に関係なく毎回走らせる（旧アサーションでは最初のケースで red）。

- **本番が通らない fallback 分岐は消し、fake には本番と同じ契約を持たせる。** 初回セットアップの
  「`commitState` が無ければ `saveState`」は、テストの fake だけが通った。`calledOnce(saveStateStub)` を見る
  3 件のテストは本番が通らない経路を検査し、分岐は直した欠陥（#109 への指摘 F2）を黙って戻せた。fake に
  revision 付きの `commitState` を持たせ、「何も書かない」の検査は `saveState` と `commitState` の両方を見る（#78）。
  fake の globalState は、本番と同じくすべてのキーを残す。`proxyState` だけを残す fake では v3 の移行が完了を
  記録できず `getState()` のたびに走り、資格情報付きの設定を移行が代わりに処理するので、`getState()` の取り込みの
  分岐をテストが見ていなかった（#108、`src/test/realProxyStateManager.ts`）。すべてのキーを残す fake にすると、
  取り込みが SecretStorage に資格情報を入れる呼び出しを外すミューテーションで「a credential-bearing setting stores the
  secret and rewrites the setting without credentials」が red になった（#108）。
  本番の型が保証するメソッドを、stub のために `TypeError` の catch で迂回するのも同じ。起動の監視の開始は
  `commitDecidedPatch` の `TypeError` を catch し、最初に読んだ state を `saveState` で書き戻していた。本物の
  `TypeError` も飲み込み、間に採用された同期の配信を上書きできた（#108 項目 3 の R3）。

- **ミューテーションが単独で green なら、別の層が吸収していないか調べる。** 「トグル前のスナップショットとの差分」は、
  identity のガードが `moved` にして吸収した。ガードが守らない範囲（同じ proxy の新しい bookkeeping）でテストを
  書くと、単独で red になった（#78、テスト「same-identity bookkeeping committed inside the CAS window is kept」）。
  吸収する層は、上流の処理や再読み込みのこともある。#108 で `ErrorAggregator.addError` のマスクを外しても、Git の
  テストは manager がマスク済みの文を渡すので green だった。Configure で保存済みの URL を残す分岐を外しても、
  再読み込みが SecretStorage から資格情報を引き直し `requiresAuth` も導き直すので green だった。取り込み口のテストには
  未マスクの文を直接渡し、「残す」分岐はコマンド直後に永続化された state で確かめると、どちらも red になった（#108）。

- **テストは本番の合成そのものを呼ぶ。手順の写しを持たない。** #108 の初稿のテストは `applyProxySafely` の手順
  （state を読む → 計画 → フェンス → `applyWithSafety`）を写していて、本番が未解決の options を渡すように壊しても
  緑だった。合成を `runProxyApplyAttempt`（`src/remediation/ProxyApplyAttempt.ts`）に移して本番とテストが同じ関数を
  呼ぶと、同じミューテーションで 6 件が red になった（#108）。

- **テストの state は本番の書き込み経路（`ProxyStateManager.saveState`）で作る。** 資格情報付きの state を globalState に
  直接書くと、本番には存在しない state になる（永続化は資格情報を外して SecretStorage に分ける）。#108 の初稿はその
  state を通すために `V3MigrationService` の候補を変え、primary と衝突時の優先順位まで変えていた。存在しない state の
  ためにプロダクションコードを変えない。

- **`saveState` の後は、globalState を直接書き換えても `getState()` には見えない。** `saveState` は in-memory の state
  を設定し、`getState()` はそれを返す。テストの途中で state を動かすときは、`getState()` から見える形で動かし、守る
  不変条件を壊すミューテーションで red になることを確かめる。#108 のテスト「state moves under the open prompt」は seed を
  `saveState` に変えた後も globalState を直接書いていて、「applier が同意の後で state を読み直す」ミューテーションでも
  緑だった（独立 verifier が out/ のコピーで確認）。

- **`vscode` の API をスタブするテストは `vscode` を直接 import する。** `scripts/run-unit-tests.mjs` はテストファイル中の
  `import/require('vscode')` で host lane に振り分ける。再エクスポートするヘルパー（#108 の初稿の
  `src/test/vscodeRuntime.ts`）は振り分けをすり抜けて unit lane に残り、2 つ目の流儀になる。直接 import に直すと、
  10 件が host lane に移った（#108）。

- **別のテストと「同じ」結果を示すテストは、同じアサーションを持つ。** レビューでは、テスト名と前提ではなく
  アサーションを 1 つずつ突き合わせる。#108 の書き込み失敗のテストは、片方だけ復元するテストと前提はそろって
  いたが、ゲートの戻り値しか確かめず、同期の受信側（apply しない、`lastError`、何も書かない）を見ていなかった
  （独立 verifier が指摘、レビューでは見落とした）。受信側のアサーションを足すと、受信側のゲートを外す
  ミューテーションで red になった（#108）。

- **ガードや判断の入力を足すブリーフは、守る操作へのすべての経路を表にしてから書く。** #108 項目 1 のブリーフは、
  資格情報のゲートを既存の置き場所（起動と同期）のまま広げ、監視とトグルの経路、起動の reconcile の署名、
  結果コミットの世代を見落とした。3 つとも Codex が見つけた。書き込み関数の呼び出し元を `git grep` で列挙し、
  各行で「ガードを通るか」「判断の入力が再実行の署名に入っているか」「コミットの世代は計画と同じ読み取りか」を
  確かめてからブリーフに書く（#108）。
  表の各行は、本番でその経路が実際に走るかも確かめる。#108 項目 5、6、11 の 1 回目のレビューのブリーフは起動時の移行
  （`migrateManualUrlFromConfig`）に検証を足させたが、`activate()` が先に `getState()` を呼び、その取り込みが手動 URL を
  埋めるので、移行の本体は本番で走らなかった。実際の `ProxyStateManager` を `out/` の probe で通すと、無効な値が
  state に入り、後の保存で永続化されるのが見えた（#108）。
- **ブリーフで既存の関数を使わせるときは、その関数の副作用を読み、呼ばれる頻度と合わせて書く。** #108 項目 5、6、11 の 2 回目の
  レビューのブリーフは、`getState()` のたびに走る取り込みに `canonicalizeValidProxyUrl` を指定しつつ「ここではログを出さない」と
  書いた。この関数は無効な値で `Logger.error` を出すので、無効な設定のままだと `getState()` のたびに
  エラーが出た（検出の経路の `SystemProxyUpdateService.ts` だけで `getState()` の呼び出しが 6 か所ある）。ログを出さない
  `tryCanonicalizeProxyUrl` に分け、取り込み、起動時の確認、Configure の初期値をログを出す形に戻すミューテーションは、
  `Logger.error` を stub したテストでどれも red になった（#108）。
- **省略可能な依存の「未指定」を、キーの有無（`'x' in deps`）で判定しない。** 渡す側が `{ x: options.x }` と
  常にキーを書くと、何も指定していない本番の構成が「無し」になる。`undefined` は既定値、`null` は「無し」と値で
  区別し、何も注入しない（本番と同じ）構成の行を必ず置く — verified by: #108 項目 4 の 1 回目のレビュー。
  `process.getuid` を 1000 を返す関数にして `getuid` を渡さずに `tryAcquire` したプローブが `ioError`（`noUid`）を
  返し、POSIX の適用がすべて止まる状態だった。テストはすべて `getuid` を明示していたので緑だった。値での判定に
  直した後、同じプローブで取得できた。
- **POSIX の実ファイルシステムで所有者を比べる行は、uid を定数にせず `process.getuid()` を使う。** CI の runner の
  uid は開発機と同じとは限らない。Windows ではその行を skip するので、誤りは CI でしか表に出ない — #108 項目 4 の
  1 回目のレビューでコードを読んで見つけた（CI の uid が 1000 でないことは観測していない）。
- **unit lane の vscode shim を書き換えるテストは、`suiteTeardown` で元に戻す。** shim は Mocha worker の中で共有される singleton なので、戻さないと同じ worker の後のテストが別の shim で動く。足したキーは消し、置き換えた値と落とした require cache は戻す — verified by: `ProxyRuntimeDiagnostics.requiresAuth.test.ts` の修正の後、unit lane が 2 回続けて通った（#139、`e1bc098`）。
- **不可視文字スキャナの免除は、「付けるか付けないか」で 1 ビットを運べてはいけない。** 数字の後ろのセレクタを免除すると、桁ごとに 1 ビット隠せた（37 バイトの JavaScript が findings 0）。キーキャップの基底は U+20E3 が続くときだけ免除し、絵文字の基底の後ろの単独のセレクタは 1 ファイル 32 個まで（隠せるのは最大 4 バイト）。連続の検出は、見える区切り文字を挟めば逃げられるので上限にならない — verified by: `InvisibleUnicode.test.ts` の `(#140)` が修正前に `0 !== 137` で落ちた（#140）。
- **実物のプロセスを 1 ms の期限と競わせるテストは、速い Linux の CI でたまに落ちる。** `git` が timer より先に終わると、タイムアウトのテストが `success: true` になった（run 43539968947 で落ち、再実行で通った。Windows では一度も落ちていない）。タイムアウトのテストは子プロセスを seam（`commandSpawner`）で注入し、期限の時点でまだ動いていることをテスト側で保証する — verified by: `GitConfigManager.timeout.test.ts` を 3 回続けて流して通った（#138、`4184b5d`）。
- **Codex の指摘は inline のコメントだけでなく、レビューの本文にも書かれる。** PR #142 の 1 回目（`e5d835a`）の P1 は本文だけにあり、inline の 6 件だけを読んで見落とした。指摘の取りこぼしを防ぐには、`pulls/<n>/reviews` の `body` と `pulls/<n>/comments` の両方を読む — verified by: 2 回目のレビューの前に本文を読み直して見つけた（#137、`670f259` で修正）。
- **テストの helper の default parameter に `undefined` を渡すと、既定値に戻る。「値なし」のケースは overrides のオブジェクトで表す。** `offWithoutSystemProxy(undefined)` は fallback あり（既定値）になり、「fallback が無いと何もテストしない」のテストが、修正の後に落ちた（fallback ありの状態を組み立てていたので、再テストが走った）。原因は実装ではなくテストの組み立てだった。helper は `(overrides: Partial<ProxyState>)` を受け、`{ manualProxyUrl: undefined }` を渡す — verified by: helper を直した後、同じテストは「対象外」の経路を通って合格した（#152）。

## 外部ツールのスタブ

- **`{stdout:'', stderr:''}` を返すだけのコマンドスタブは書かない。**
  書き込みが永続化されたか捨てられたかを区別できず、fail-closed なポストコンディションを
  検証できない。`src/test/fakeConfigStores.ts` の
  `createFakeGitConfig` / `createFakeNpmConfig` / `createFakePipConfig` を使う。
  set が永続化し、get が読み戻し、未設定キーは実ツールと同じ失敗
  （git exit 1 / 5、pip `No such key`、npm は `null` を print）を返す。

- **ポストコンディションが落ちたテストは、本番側を緩めて直さない。** スタブを実物に近づける。

- **実ツールが返さない値は、fake でも返さない。** npm（11.16.0 で確認）は認証情報付きの
  `proxy` / `https-proxy` を `config get` で返さず、`The proxy option is protected` で exit 1 にする。
  `createFakeNpmConfig` がこれを模倣していなかったので、認証情報付き URL の npm 書き込み検証と
  Off の削除が実機で必ず失敗することがテストで見えなかった（CFG-1）。#85 で fake も拒否するようにし、
  user config ファイルの中身は `readUserConfigFile` で返す。

- **再エクスポートした関数は、定義したモジュールで stub する。** tsc は `export { x } from './y'` を getter に
  コンパイルする。`sinon.stub(ProxyUtils, 'testProxyConnectionParallel')` は例外を出さずに成功するが、
  `ProxyUtils.testProxyConnectionParallel` は本物の関数を返し続ける。定義元の `utils/ProxyConnectionTest` を
  stub すると、ProxyUtils 経由の呼び出しにも効く（sinon 21.1.2 と `out/utils/ProxyUtils.js` で確認、#78）。
- **Windows で `execFile` の `timeout` が殺すのは直接の子だけ。** Git for Windows の `cmd\git.exe` はラッパーで、タイムアウトの後も本物の `git.exe`（とその子）が動き続け、`.gitconfig` を書き、lock を持つ。`taskkill /T` は親が死んだ後ではツリーを辿れないので、タイムアウトはランナーの中で実装し、ラッパーが生きている間に `taskkill /PID <pid> /T /F` を呼ぶ。書いたかもしれないキーは residual として報告する。pip のランナーには未適用 — verified by: `GitConfigManager.timeout.test.ts` と、実機で `git.exe` / `sh.exe` / `sleep.exe` が残ることと `taskkill /T` で消えることを確かめた（#138）。

## npm

- **npm 10.8 以降の `config get` は、redact される値をすべて拒否する。** 判定は `isProtected(key) || redact(value) !== value`。
  redact 対象は URL のパスワード、npm token、UUID。`userconfig` のパスも UUID を含むと拒否される
  （scratchpad のパスで実測）。拒否された値は user config ファイルから読み、ファイルの場所が分からない・
  読めない・認証情報付き URL として確かめられないときは推測せず fail-closed にする（#85）。
- **npm の拒否メッセージは版で文言が違う。** 10.8.0〜11.6.1 は `can not be retrieved`、11.6.2 以降は
  `cannot be retrieved`、10.7 以前は拒否せず値を表示する（npm/cli の `lib/commands/config.js` をタグごとに確認）。
  文言で分岐するときは両方に一致させ、対象の版範囲の文言をソースで確かめる。CI（Node 22）は npm 10.9.9 で、
  ローカルの npm 11 とは文言が違った（v3.2.12 の publish が止まった、#88）。
- **npm は `config delete` で最後のキーを消すと、user config ファイル自体を消す。**
  実 npm テストで削除後にファイルを読むなら、先に存在を確かめる（#85）。
- **audit の修正版が、すべての親の semver の範囲に入るなら、`npm update <pkg>` で lockfile だけを直す。** `overrides` は親が版を固定しているときだけ使う。`npm ls <pkg> --all` で全部の親が 1 つの版に dedupe されたかを確かめ、`git diff --stat` が `package-lock.json` だけかを見る — verified by: `cross-spawn` 7.0.6 → 7.1.2 で 4 つの親（cross-env、execa、foreground-child、eslint）が 1 つの 7.1.2 になり、差分は lockfile の 3 行、`npm audit --audit-level=critical` は exit 0（#153）。
- **npm は password だけでなく、UUID と `npm_…` の token の形も `config get` で伏せ字にする。** 書き込みの確認と読み戻しは 3 つの形をすべて「保護された値」として扱う。補償（partial write の巻き戻し）は user 層だけを読む: 合成された `inspectProxy` を使うと、global 層の値を user の `.npmrc` に写す — verified by: `NpmConfigManager.test.ts` と `NpmConfigManager.partialwrite.test.ts` の `(#138)` が修正前に落ち、実物の npm のプローブで user のファイルが空のまま残った（#138）。
- **CI の `npm audit --audit-level=critical` は、lockfile を変えなくても、新しい advisory の公開で落ちる。** PR の CI が audit だけで落ちたら、`git diff --stat main...HEAD -- package.json package-lock.json` が空かを見て、main の最後の CI の日付と advisory の `published_at`（`gh api advisories/<GHSA>`。Git Bash では先頭に `/` を付けない。付けるとパスに変換されて失敗する）を比べる。PR の変更が原因でなければ、依存の更新は CLAUDE.md の手順（lockfile の版、修正版の公開からの日数、到達性、供給網の確認）で別の Issue / PR にし、機能の PR に混ぜない — verified by: #151 の CI で `cross-spawn` 7.0.6（GHSA-ghv9-86vm-4v8m、2026-12-01 公開）が critical になった。lockfile は main と同じで、main の最後の CI（2026-11-14）は公開の前だった（#150）。

## 世代フェンス

- **fence を前進させてよいのは、apply が報告した `committedRevision === fence.revision + 1` のときだけ。**
  観測した revision と identity で「自分のコミット」と判定しない。Auto OFF は identity を保ったまま
  revision を進めるので、他 writer のコミットと区別できない（#78）。
- **修復リトライのテストは本物の `createFencedApply` を通す。** fake applier だけでは
  「自分のコミットでリトライが superseded になる」欠陥が見えない（#78 で既存テストは全 pass だった）。
- **自分のコミットの後に置くガードは、そのコミットが書いた revision と比べる。** テスト開始時の世代と比べると、
  自分のコミットで世代が進むので常に stale になる。unreachable テスト後の解除は、このため本番で一度も
  動いていなかった（#97、end-to-end テストで発見）。`commitUnlessStaleWithRevision` が返す revision を使い、
  revision を返さない store では mode と URL の identity で比べる。
- **同じチェックの中で先にコミットしたイベントは、後のイベントを stale にする。** モニタは
  proxyTestComplete → proxyStateChanged → proxyChanged の順に出す。新しい endpoint のテスト完了を先に
  コミットすると proxyChanged が捨てられ、途中で変わった system proxy が保存だけで適用されなかった（#97）。
  `state.autoProxyUrl` と違う endpoint のテスト完了は stale にする。イベント順に関わる修正は、本物の
  `ProxyMonitor` と直列キューを通す flow テスト（`AutoModeOffVerdict.flow.test.ts`）で確かめる。
  主 URL が同じで split（HTTPS URL・bypass）だけ変わる場合も同じ（#102）。モニタは proxyChanged を出す
  チェックのテスト結果と反転に `ReportedProxyChange`（開始時の世代と新しい routing）を付け、先の handler は
  「印の世代がまだ新しく、routing が保存値と違う」ときだけ proxyChanged に任せる。世代の条件を外すと、
  proxyChanged が stale で捨てられたときに判定が両方から消える。印は保存しない（`stripGeneration`）。
- **検出が「変わったか」は、どの経路でも主 URL と `splitRoutingIdentity` で決める。** モニタ
  （`handleProxyChanged`）と起動時・Auto への切り替え（`updateAutoProxyState`）が別の比べ方をしていたため、
  bypass だけの変更が起動時に適用されず、apply が使わない HTTPS のコピーのずれで毎回 apply し直していた（#108）。
  経路を足したら、`SystemProxyUpdateService.test.ts` の parity 表に両方の経路を同じ初期状態から動かす行を足す
  — verified by: 修正前の比較で parity の行が red。

- **`ProxyStateManager` の読み取りは await をまたぐ。読んだ後に state を書く処理は、書き込みの列（`serializeWrite`）に入れ、`writeGeneration` が読み始めと同じときだけ書く。** `getState()` は SecretStorage を待ってから `inMemoryState` にキャッシュを書き戻していて、待ちの間に終わったコミットを巻き戻した。`commitState` も revision の確認と書き込みの間に await があり、同じ revision の 2 件が両方通った。世代フェンスと CAS はすべてこの上に載っている — verified by: `ProxyStateManager.concurrency.test.ts` が修正前に 3 件 red、キャッシュの条件を外すミューテーションと列を外すミューテーションでそれぞれ red（#130）。
- **「同じ endpoint か」は `sameProxyEndpoint`（`src/utils/ProxyUrlIdentity.ts`）で比べる。`proxyUrlIdentity` は世代の identity で、資格情報を含む。** モニタは資格情報の無い検出 URL をテストし、`getState()` は同じアドレスに SecretStorage の資格情報を付けて返す。資格情報込みで比べると、手動 URL が system proxy と同じアドレスに資格情報を持つだけで、テスト完了と到達性の変化がすべて「別の endpoint」として捨てられた — verified by: 片側だけ資格情報がある場合を不一致に戻すミューテーションで `EndpointVerdictWithStoredCredentials.test.ts` が 6 件 red（#130）。
- **revision を含む署名やガードは、自分の apply の結果コミット（revision +1）で必ず stale になる。**
  比べるのは apply が返す `committedRevision`、または mode と URL の identity。コマンドの flow テストは
  本物の `ProxyStateManager` と revision を進める applier を通す。stub context は revision を進めないので、
  toggle が mode を保存しない欠陥（#78 の症状をコードで再現した原因、2026-10-18 監査）は全テスト pass のまま
  v3.2.7〜v3.2.16 に出荷された。初回セットアップの署名と起動ループの署名にも同じ取り違えがあった。
- **目的の状態は apply の前にコミットし、最新の保存値には自分が決めたフィールドの差分だけを重ねる。**
  持ち主は `commitDecidedPatch`（`src/core/ApplyConvergence.ts`）で、トグルと初回セットアップが使う。
  トグルは `convergencePending: true` でコミットしてから apply する（apply 中の診断が新しい mode を読む）。
  差分は、検出の後に読み直した state と決定の差（`diffProxyState`、キーの和集合。決定で消したフィールドは消す）。
  スナップショット全体や、検出のときに読んだ値のコピーを重ねると、その後に他 writer が書いた検出・テスト結果を
  消す（#109 への Codex の指摘 F5、F2）。CAS の結果は分けて扱う: revision だけが進んだら重ね直す、mode が
  変わったら superseded、同じ mode で identity が変わったら決め直す、上限まで負けて最後の読み直し（次の項目）
  でもガードを通ったら失敗としてエラーを出す（success を返すと、何も起きないトグルになる、F4）。（#78、各分岐は
  ミューテーションで回帰テストが red になることを確認）
- **CAS を使い切ったら、最新の state をもう一度ガードにかけてから `exhausted`（失敗）と決める。**
  3 回目の負けで勝ったのが別のウィンドウのトグルや新しい検出なら、失敗ではなく `moved`（superseded か決め直し）。
  この読み直しが無かったので、他 writer の正当な変更で「トグル失敗」が出た（#111 への Codex の指摘 F6）。
  読むのは `writer.getState()` で、`superseded` の結果の `current` ではない。`commitState` が返す保存値は
  資格情報を持たないことがあり、`proxyUrlIdentity` は資格情報を含むので、identity が変わったと誤判定する
  （テスト「the moved/exhausted check reads through getState, not the superseded payload」がミューテーションで
  red になることを確認、#78）。
- **初回セットアップの完了の印（`hasInitialSetup`）は、回答を保存できたときだけ書く。** セットアップは
  `exhausted` を `moved` と同じ「終わった」に畳み、`performInitialSetup` が印を書いて、保存されなかった回答は
  二度と聞かれなかった（F7）。`askForInitialSetup()` は `exhausted` のときだけ false を返し、セットアップは
  `error.initialSetupNotSaved` を出す。次の起動で再び聞く（#78、ミューテーションで red を確認）。
- **再試行のラウンドで、ユーザーの意図を読み直した state から計算し直さない。** トグルの次の mode は今の mode
  から決まる。ラウンド 2 で計算し直すと、別のウィンドウが先に Auto を保存したときに Off をコミットし、相手の
  選択を打ち消した（テスト「a mode change before a re-decide round supersedes instead of undoing it」、修正前は `false !== true`）。`fromMode` / `nextMode` は最初の読み取りで固定し、
  mode が変わっていたら superseded にする（#78）。
- **やり直しうる決定の中で、ユーザーに見える副作用を実行しない。** トーストやプロンプトは集めておき、コミットが
  通ったラウンドの apply の後だけ実行する。決定の中で出すと、決め直すたびに出て（2 回）、失敗した
  トグルでも「トグル失敗」と並んで出た（テスト「the fallback toast fires once, only for the committed round」と
  「a failing toggle shows no fallback toast alongside the error」、#78）。
- **結果コミットの世代は、計画を作った読み取りの世代を渡して使う。applier の中で読み直さない。**
  `createFencedApply` は今の fence を `basis` として applier に渡し、`applyProxyDetailed` / `disableProxyDetailed` は
  それで `saveProxyConfigResults` / `recordApplyBlocked` をコミットする。basis が無い直接の呼び出しだけが読み直す。
  読み直すと、fence の確認と書き込みの間に別のウィンドウがコミットした新しい状態に、古い計画の結果が載る。その
  コミットで revision が進み、新しい状態自身の fenced apply が superseded になる（PR #112 への Codex の指摘。
  basis を無視する、fence を渡さない、無効化への委譲で basis を落とす、の各ミューテーションで red、#108）。
  引数を有効化と無効化の両方の分岐に通す変更は、分岐ごとにミューテーションを当てる。無効化で basis を無視する
  ミューテーションは、最初は新しいテストがすべて green のまま残った。
- **再実行を決める署名には、守る判断が読む入力をすべて入れる。** 起動の reconcile の署名（`startupEnforcementTarget`）に、
  起動のゲートと書き込み計画が読む `authRequiredProxyUrls` と split の URL（`splitRoutingIdentity`）が無かった。
  それだけが apply 中に変わると、古い判断のまま止まった（PR #112 への Codex の指摘。どちらかを外すと red、#108）。

- **読んだ後に書く記帳は、論理 identity をガードにした `commitDecidedPatch` で書く。`commitUnlessStale` にしない。**
  `isStaleGeneration` は revision を先に比べるので、revision だけのコミット（接続テストの結果、監視の開始の
  `proxyReachable` のリセット）でも stale になる。同期の受け手の資格情報のゲートは stale で何もせずに返し、
  Off → Auto の配信で監視が始まらなかった。それを引き受ける収束も無かった（#108 項目 3 の F1。
  `commitUnlessStale` に戻すとテスト 12b が red）。「stale なら返す」と決めるときは、間に入りうるコミットの
  種類ごとに、後の手順（監視、表示、失敗の報告）を誰が引き受けるかを確かめる。
- **ユーザーの入力を待つコマンドは、待つ前に読んだ state を丸ごと保存しない。** 待ちの後に読み直し、コマンドが決めたフィールドだけを `commitCommandPatch`（`src/commands/CommandStateCommit.ts`）で畳み込む。Import の「Save as Manual」と Configure は、通知や入力ボックスの間に入った Off へのトグルを巻き戻し、他ウィンドウへ `auto` を配信していた。他のフィールドから導くフィールド（資格情報の印、Manual から Off への落とし）は、`commitDecidedPatch` に関数で渡し、着地する state から導く — verified by: `ImportProxyCommand.test.ts` / `ConfigureUrlCommand.test.ts` の `(#135)` suite が修正前に `'auto' !== 'off'` で落ちた（#135）。
- **PAC / WPAD の検出は、Auto: OFF を解除する証拠にならない。** PAC は解決しないので、外した endpoint が戻ったことを示さない。Auto: OFF を解除するのは、テストの成功か、応答した手動 fallback だけ。`recordUnsupportedAutoConfig` と `SystemProxyUpdateService` の両方で同じ — verified by: `unsupported PAC under Auto: OFF (#135)` が修正前に `false !== true` で落ちた（#135）。
- **ハンドラが stale として捨てた `proxyChanged` は、モニタに「取り込まなかった」と返す。** `handleProxyChanged` は `'settled' | 'notAdopted'` を返し、initializer が `ProxyMonitor.proxyChangeNotAdopted()` に渡すと、次のチェックが同じ変化を再び報告する。「stale なら必ず再報告」はループする: 起動時はチェック自身のテスト結果が先にコミットされ、その `proxyChanged` は常に stale になる。mode が Auto でない、fallback のエコー、state がすでに検出を持つ、のどれかなら `settled`。再報告は連続 3 回まで — verified by: `UnadoptedProxyChange.flow.test.ts`（実物の initializer、モニタ、state store）（#136）。
- **共有の同一性の関数（`sameLogicalIdentity`）を広げると、それを使うすべてのフェンスで「stale」の意味が変わる。** `isStaleGeneration` を通じて 7 ファイル（接続テストの結果、apply の結果、remote の取り込み、トグル）が使う。1 か所の判定を厳しくしたいときは、その呼び出し元の中だけで追加のフィールドを比べる。`clearPendingThenPublish` は `splitRoutingIdentity` を自分の中で比べる — verified by: `LogicalGeneration.test.ts` の guard test（split routing だけの変化は stale でない）と、`ClearPendingThenPublish.test.ts` の bypass の test（#135、`e049da4`）。
- **モニタが出した報告には、どの経路でも決着の返事を返す。** `proxyChanged` のハンドラが例外を投げたときは `proxyChangeNotAdopted`（上限付きの再報告）、取り込んだときは `proxyChangeSettled`。`stop()` は返事待ちの報告を捨てる。返事待ちが残ると、連続の回数が二度と 0 に戻らない — verified by: `ProxyMonitor.unadoptedChange.test.ts` と `UnadoptedProxyChange.flow.test.ts` の追加の 3 件が修正前に落ちた（#136、`452332b` と `db2a285`）。
- **state の持ち主は、その state を書くコミットの中で書く。後で「解放」する持ち主の記録は漏れる。** `convergencePending` の持ち主をメモリ上の WeakMap（claim / release）で持たせたら、9 か所の呼び出し元のうち、再 fold のたびに claim する所、例外で release しない所、早い return で release しない所、コミットが stale で負けるまでの窓、の 4 通りで漏れ、本物の持ち主が印を消せなくなった（独立した検証役がコンパイル後のコードで再現）。印を立てる fold で `convergencePendingToken` も書くと、着地しなかったコミットは何も書かないので、解放の手順自体が要らない。トークンはウィンドウの外へ出さない（共有ファイルの読み書き、publish、取り込みで外す） — verified by: `ClearPendingThenPublish.test.ts` の 4 つの漏れの場面が修正前に落ちた（#135、`18308ff`）。

## ウィンドウ間の同期

- **ウィンドウをまたぐ順序は共有ファイルの version で決める。revision を別のウィンドウの revision と比べない。**
  revision は writer ごとのコミットの回数で、接続テストのたびに増える。受け手が「自分より小さい revision」を
  捨てたので、忙しいウィンドウは静かなウィンドウのトグルを無視した（#108 項目 3。比較を戻すと
  `CrossWindowSyncOrdering.test.ts` の (a)(b) がタイムアウト）。revision の比較は、同じウィンドウの中の
  snapshot の前後（#17）にだけ使う。持ち主は `SyncManager`（`localHistoryRevision`、`highestSharedVersion`）。
- **届いた配信は届いた時点で採用（保存と watermark の更新）し、遅い副作用（適用、監視、表示）だけを直列にする。**
  採用を順番待ちにすると、待っている間は世代フェンスが配信を見られず、その間に始まった検出の結果が配信の上に
  公開された（#108 項目 3 の R1。採用を delivery chain に戻すとテスト 11 が red）。直列区間は 2 つに分け、
  短い記帳の区間（`transitionQueue`）のタスクは、適用、監視、配信の鎖、公開を待たない。配信全体を記帳の区間で
  実行すると、監視の開始が公開するときに自分を待って止まる（デッドロックのテストが red）。
- **共有ファイルの一時的な読み取り失敗は、「空」でも「致命的」でもない。** EBUSY を空の registry とみなすと、他ウィンドウの entry を消して書き戻す。投げて `register()` を失敗させると、`SyncManager.start()` がそのセッションの同期を止める。読み取りは backoff 付きで 3 回まで試し、それでも読めなければ書き込みだけを飛ばして成功を返す（heartbeat が自分の entry を足し直す） — verified by: `SyncRuntimeEnable.test.ts` の EBUSY の 2 件が修正前に `false !== true` で落ちた（#137、`a14f56a`）。
- **届かなかった publish は、他ウィンドウの state で黙って上書きさせない。** 失敗した publish は 250 ms から 4 s の backoff（jitter ±25%）で再試行し、新しいローカルの publish で置き換え、stop で止める。再試行の間は remote の配信を取り込まず、使い切ったら共有ファイルを取り込み直す。この間に他ウィンドウで行った操作は、再試行が着地すると上書きされる（最大約 8 秒の窓） — verified by: `SyncPublishRetry.test.ts`（#137）。
- **保留中の publish は、再試行の中の stale CAS でも決着させる。** stale で `return` するだけでは、`pendingPublish` が残ったままタイマーが無くなり、remote の取り込みがずっと止まる。再試行で stale になったら、他ウィンドウが勝ったとみなし、保留を消して共有の state を強制で取り込み直す（再試行でない stale と同じ扱い） — verified by: `SyncPublishRetry.test.ts` の `a stale CAS during a scheduled retry ...` が修正前に 8 秒の timeout で落ちた（#137、`670f259`）。
- **取り込みが失敗したら、観測済みのファイルの signature も捨てる。** 共有ファイルが変わっていないので、signature が一致したままだと定期の poll は reconcile を飛ばし、file watcher も鳴らない。`lastObservedFileSignature = null` にすると、次の poll が配信をやり直す（新しいタイマーは不要、`stop()` で止まる） — verified by: `triggerSync` を使わない test が修正前に 8 秒の timeout で落ちた（#137、`c9c8067`）。
- **新しい snapshot の stale CAS は、それより古い保留中の publish も終わらせる。** 他ウィンドウが勝ったのに古い保留のタイマーを残すと、後で古い state を勝者の上に publish し、新しいコミットは再試行されない。保留より新しい snapshot が負けたら、保留を消して共有の state を取り込み直す。保留のほうが新しければ、その保留の再試行に任せる — verified by: `SyncPublishRetry.test.ts` の `(#145)` が修正前に 8 秒の timeout で落ちた（#145）。
- **強制の配信が素通りしてよいのは、watermark と「同じ版」だけ。** 強制は「版が動かないまま取り込み直す」ためのもので、watermark より古い版まで通すと、遅れて届いた古い版が新しいローカルの state を上書きする。強制の取り込みが成功したら、`lastError` を消し、`lastSyncTime` と status を更新する（版が動かない回復では、他に直す経路が無い） — verified by: `SyncPublishRetry.test.ts` の `(#145)` の 2 件が修正前に `true !== false` と `'EPERM: ...' !== null` で落ちた（#145）。

## 診断レポート

- **派生フィールドは `runtimeState` から導き、issue リストから別に計算しない。**
  失敗した書き込みは観測対象が無いので issue が出ず、untrusted workspace は requiresUserDecision で
  blocksConvergence ではない。別計算だと `runtimeState` と食い違う。`converged` は
  `runtimeState === 'applied'`（#78, `ee7f8a1`）。

- **issue を足す・変えるときは、`expectsProxyDisabled`（Off、フォールバックの無い Auto: OFF）での impact を決める。**
  proxy を外す期待のときに、拡張機能が上書きしない外部設定（PAC/WPAD）を blocksConvergence にしない。
  状態に依存しない slow cache 由来の issue は、実行ごとのコピーで下げ、cache は書き換えない（#93）。

- **外部ツールの読み取り失敗を「未設定」と同じ値にしない。** 観測に `readFailed` を持たせ、informational の
  `<tool>.readUnavailable` を出し、mismatch と残留チェックは飛ばす（git #16、npm #93）。観測に項目を足したら、
  観測全体を `deepStrictEqual` で比べるテスト（`ProxyRuntimeDiagnostics.test.ts`）も直す。host lane でしか走らない。

- **「検出が変わったか」はモニタの emit とハンドラの両方で判定している。** 同じ規則で比べる
  （`DetectedProxyValue` の `detectionSplitRoutingIdentity` / `splitRoutingIdentity`）。ハンドラだけ直すと、
  split だけの変化ではイベント自体が来ない（#93）。

- **「変化があったら適用する」条件を広げたら、Auto: OFF でも通るか確かめる。** モニタは split だけの変化で
  接続テストをしないので、`proxyReachable` は undefined になり、`!== false` の判定で到達できない proxy を
  有効にしてしまう。Auto: OFF では到達性について新しい情報が無い変化は保存だけにし、回復時の apply が
  保存した値を読む（#93、verifier が発見）。Auto: OFF の各ターゲットの `*Configured` は proxy を外した結果の
  false なので、`hasKnownEnableFailure` を enable 失敗として読まない。テストの state も disable 後の
  実際の値（`*Configured: false`）で作る。`true` のままだと回帰経路を通らずに pass する（#93 の 2 回目の指摘）。

- **ExecutionContext の capability は拡張ホストの実行環境で決める。** `uiKind === Web` は UI がブラウザという意味で、
  拡張ホストは Node のリモートでもよい（`extensionKind: ["workspace"]`、`browser` エントリ無し）。判定は
  純粋関数 `deriveExecutionContext` でテストする（#93、実機は未確認）。

- **状態に入る条件と出る条件は、同じ分類で決める。** #67 で Auto: OFF に入る条件を endpoint unreachable に
  変えたが、出る条件は success のまま残り、3 つの handler の結論が食い違った（#97）。Auto: OFF は endpoint ごとの
  判定にする。unreachable で入り、alive（success、proxy の応答、proxy への TCP 接続）で出る。どちらも証明しない
  結果（接続前の timeout、DNS 失敗、テストなし）では、同じ endpoint の状態を保つ。新しい endpoint は、unreachable で
  ない限り Auto で始める。

## 排他制御

- **cross-process な排他は `src/utils/FileLease` だけを使う。** 新しく mtime ベースの
  匿名ロックファイルを書かない。所有者 token + heartbeat がないと ABA で二重保持になる
  （`formal/SharedStateCas.tla` の `TLC-CAS-LEASE-ABA` が反例を出す）。

- **`ApplyLockService` の読めない（空・途中までの）ロックは、3 つ揃ったときだけ回収する。**
  mtime が TTL より古い（壁時計。注入した `now` はレコードの期限用で、ファイルの古さには使わない）、
  再確認でも読めず mtime が同じ、rename で退避したファイルが読めない。読めたら別ウィンドウが先に回収して
  作った生きたロックなので、`fs.link`（上書きしない）で戻して `held` を返す。期限切れレコードの回収経路の
  ABA は未対応（#93 の範囲外）。

- **`FileLease` のタイムアウトメッセージは契約。** `Timed out acquiring <name>`。
  `isGitConfigMutexTimeout` がこの文字列に依存している。`name` を変えない。

- **`syncDir` にファイルを増やすときは、`FileWatcher` が state file の basename でフィルタしていることを確かめる。**
  一時ファイルを掃除する処理はもう無い（本番から呼ばれていなかった `SharedStateFile.recover()` を #108 項目 4 で
  消した）。壊れた state file は `read()` が null を返し、次の `write()` が置き換える。クラッシュした書き込みの
  `sync-state.json.*.tmp` は残る。publish lock の名前 `sync-state.lock` は変えない（古い版のウィンドウと同じ
  ファイルで排他するため）。

- **POSIX のロックディレクトリは `src/utils/PerUserLockDir.ts` だけが決める（#108 項目 4）。**
  `<tmpdir>/otak-proxy-<uid>` を mode 0700 で作り、`lstat` で実ディレクトリ（symlink でない）、所有者が自分の
  uid、group / other の権限が無いことを確かめる。使えないディレクトリと mkdir / lstat / open の EACCES・EPERM は
  例外にせず `ioError` の結果にする。適用は書き込みをせずに停止理由 `lockIoError` で止まり、Git 設定の書き込みは
  `NO_PERMISSION` を返す。Git 設定の mutex も同じディレクトリに置く。新しいロックファイルはこのヘルパーを通す
  — verified by: 元の `ApplyLockService` で新しい suite が 9 件 red。POSIX の実ファイルシステムの行は ubuntu の CI
  でだけ走る。

## 形式モデル

- **モデルが 1 ステップに抽象化している操作は、実装の分解を疑う。**
  `SyncConvergence` は `Publish(a)` を原子としており、read-compare-write の競合は
  モデルの外だった。ファイルシステム操作単位に分解した `SharedStateCas.tla` で初めて反例が出た。

- 新しい TLC run は `scripts/assurance/run-tla.mjs` の `runs` に追加する。
  バグの存在証明（`invariant-violation` を expected にする run）と
  修正後の証明（`success`）を対にすると回帰に強い。

## リリース

- **`v*` タグの push が publish の唯一のトリガで、不可逆。** `.github/workflows/publish-vscode.yml`
  が VS Marketplace と Open VSX の両方に publish する。build job は、タグが `v` + `package.json` の version で、
  タグのコミットが main から辿れることを確かめてから進む（`scripts/release/check-release-ref.mjs`。v3.2.16 の
  タグで一致・version 違い・branch・main に無いコミットの 4 通りを確認、#108）。版上げの PR を main に merge して
  から、その merge コミットに打つ。同じゲート（`npm run lint` / `npm run test:unit:parallel` /
  `npm run test:smoke` / `npm run lint:unicode:dist`、package と VSIX の走査）は PR の CI
  （`.github/workflows/ci.yml`、Linux）でも走る。タグを打つ前にローカルでも通す。VS Code host の全件
  (`npm test`) は gate ではない。

- **タグを push する前に、publish の最初の関門をローカルで予行演習する。** タグの push は取り消せない。
  `git fetch origin main` のあと、ローカルの annotated タグと同じ値を渡して `scripts/release/check-release-ref.mjs`
  を走らせる: `GITHUB_REF=refs/tags/v<版> GITHUB_REF_TYPE=tag GITHUB_SHA=<merge コミットの sha> node scripts/release/check-release-ref.mjs`。
  `Release ref OK: tag v<版> on <sha> is reachable from origin/main.` が出れば、build job の最初の関門と同じ判定を通っている。
  v3.2.24 は push の前にこれを通し、publish の build は 1 回目で通った（4 ジョブ全部 success、run 48995952997）。

- **公開のゲートは、確かめなかったものを通さない。** 中身を見ずに飛ばす判定は、攻撃者が選べない性質で行う。
  拡張子は選べるうえ、`require()` は `.json` / `.node` 以外の拡張子を JavaScript として読む。不可視文字のスキャナは
  中身のシグネチャで binary を判定し、飛ばしたものが `require()` で `SyntaxError` になることをテストで確かめる
  （`src/test/security/BinarySignature.test.ts`）。読めないファイルと通常ファイルでないエントリは失敗にし、
  想定内の欠落（repository モードの ENOENT）だけを名前を付けて数える。「数えるだけ」のカウンタを通過の根拠に
  しない（PR #114 で Codex が指摘。元のスキャナで payload 入りの `.png` が `0 scanned, 3 skipped by extension`、
  symlink が `2 scanned` で通ることを確かめた、#108）。

- **実物の外部ツールを叩くテストは、タグを打つ前に CI と同じ版でもローカルで回す。** CI は ubuntu-latest +
  Node 22（npm 10.9.9）で、ローカルの npm 11 だけでは版差の不具合を見逃す（#88）。npm は `~/tmp` の一時 dir に
  `<dir>/node_modules/npm`（目的の版）と `<dir>/npm.cmd`（Node 同梱の shim のコピー）を揃え、その dir を PATH の
  先頭に置く（`resolveWindowsNpmCli` がこの 2 つを要求する）。`NpmConfigManager` / `NpmUserConfigValue` の
  テストを `GIT_CONFIG_GLOBAL` / `NPM_CONFIG_USERCONFIG` を隔離して mocha で直接回す。

- **CI の unit はローカルより 1 件少なく、1 pending になる。** Windows 専用テスト
  `Windows npm path does not expand %OS% or split on &` が Linux で pending になるため（v3.2.11 と v3.2.13 のログで確認）。
  件数差がこれ以外なら調べる。

- **ローカルの `npm run lint:unicode` はリポジトリの CI より走査ファイル数が多い。** tracked に加えて
  新規で ignore されていないファイルも走査するため（v3.2.14 は未追跡の PBT evidence JSON 16 件で 616 / 600）。
  差が `git ls-files --others --exclude-standard | wc -l` と合わなければ調べる。

- **publish run が失敗しても、push したタグは付け替えない。** 公開前に止まったなら次の patch 版で出し、
  CHANGELOG の失敗した版に「Not published」と理由を書く（v3.2.12 → v3.2.13、#88）。
  例外: 外部の一時的な失敗で、publish の job がまだ 1 つも動いていない（build が落ちて 2 つとも skipped）とき
  だけ、`gh run rerun <run-id> --failed` で同じタグ・同じ commit のまま再実行してよい。先に
  `gh run view <run-id> --log-failed` で失敗の行を読み、リポジトリのコードに関係しないこと、同じ commit の
  main の CI が通っていること、workflow のファイルが前の版と同じことを確かめる。v3.2.23 は build の
  `apt-get update` が、runner に入っている `packages.microsoft.com` の 403（exit 100）で落ち、attempt 2 で
  成功した。コミットの中身が原因の失敗は、今までどおり次の patch 版で出す。

- **リリースコミットは `CHANGELOG.md` + `package.json` + `package-lock.json` の 3 ファイルだけ。**
  版上げは `npm version <x.y.z> --no-git-tag-version`（lifecycle script なし）。
  タグは annotated で `Release vX.Y.Z`。PR を main に merge してから main HEAD に打つ。

- **`vsce publish` / `ovsx publish` の成功ログは「アップロード成功」であって「公開反映」ではない。**
  実測で Open VSX 約 1〜6 分 / Marketplace 約 5〜9 分の遅延がある（v3.2.14 は約 7 分。v3.2.20 は workflow の完了から Open VSX 4〜6 分、Marketplace 6〜8.5 分。v3.2.22 は Open VSX 約 2 分、Marketplace 約 6 分。v3.2.23 は Open VSX 約 2 分、Marketplace 約 7 分。v3.2.24 は publish の job の完了から Open VSX 約 5 分、Marketplace 約 6 分。v3.2.28 は Open VSX 約 1 分、Marketplace 約 6 分）。
  レジストリ API でバージョンが切り替わるまで「公開済み」と報告しない。
  Marketplace の判定は `https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery`（POST、
  `filterType: 7` に `<publisher>.<name>`）の `versions[0].version` で行う。版別アセット
  （`<publisher>.gallery.vsassets.io/.../extension/<name>/<version>/assetbyname/...`）は upload から 1 分以内に
  200 を返し、検索 API の切り替わりより約 5 分早い（v3.2.16）ので、公開の証拠にならない。

- **過去のコミットの author / committer は書き換えない（2026-10-03 にユーザーが決定）。** 前のアカウント名と
  勤務先ドメインのメールアドレスのコミットが残っているが、書き換えには force push が要り、既存のタグと
  リリースが壊れる。VSIX には git 履歴が入らない。リリース前チェックでは、前回から新しい ID が増えていないか
  だけを確かめて報告し、書き換えの判断はもう求めない。新しい ID が増えていたら、それは新しい指摘として扱う。

- **リリース前の個人情報らしき文字列の走査は、前回のタグからの追加行だけでなく、追跡している全ファイルにもかける。**
  追加行の走査は、前から入っている項目を見ない。v3.2.24 の全体走査で、2026-04-25 のコミットから
  `.vscode/settings.json` に入っている外部サービスの組織 ID（UUID）が 1 件見つかった。追加行の走査（v3.2.23..HEAD）には
  出なかった。VSIX には入らない（`package.json` の `files` が許可リストで、パッケージの中でも確かめた）が、公開リポジトリの
  履歴にはある。前から入っている項目は新しい一致ではないので、リリースは止めずにユーザーへ報告し、残す・消す・履歴ごと
  消すの判断を求める（値は journal.md にも rules.md にも PR にも Issue にも書かない）。
  2026-12-14 にユーザーが「外す PR を作る」と決めた（#172）。現在の main から外し、履歴は書き換えない（書き換えると
  以降の全コミットのハッシュが変わり、公開済みのリリースタグが動く）。同じものが戻らないよう、全追跡ファイルの UUID を
  `hostIdentityLeak.test.ts` が見張る（やり方は「ローカルのユーザーパスと UUID の確認」の項目）。
  新しい項目が増えていたら、それは新しい指摘として扱う。

- **README を変えたリリースは、レジストリが配信している README まで確認する。** 版の切り替わりだけでは足りない。
  Open VSX は `https://open-vsx.org/api/<publisher>/<name>/<version>` の `files.readme`。
  Marketplace は `https://<publisher>.gallery.vsassets.io/_apis/public/gallery/publisher/<publisher>/extension/<name>/<version>/assetbyname/Microsoft.VisualStudio.Services.Content.Details`
  （`marketplace.visualstudio.com/_apis/public/gallery/publishers/.../assetbyname/...` は 404。v3.2.11 で確認）。
  Open VSX の `files.readme` は `openvsx.eclipsecontent.org` への 302 なので、curl は `-L` を付ける
  （付けないと 0 bytes になる、v3.2.13）。配信される README は、vsce が相対リンク（`LICENSE`）を
  GitHub の URL に書き換えた以外はリポジトリの README と同じになる。
  Open VSX は `files.sha256`（`.../<版>/file/<publisher>.<name>-<版>.sha256`）で、保管しているパッケージの
  sha256 を返す。publish の artifact の sha256 と比べると、中身が artifact そのものかも確かめられる
  （v3.2.23 で一致）。

- **リリース前の「ローカルのユーザーパスと UUID の確認」は `src/test/hostIdentityLeak.test.ts` に任せる。`git grep` を手で書かない。**
  追跡しているテキストファイル全部を走査し、残ってよい一致は同じファイルの `DELIBERATE`（1 件ずつ理由つき）だけ。
  新しい一致が出たら、そのパスを消すか、理由を書いて `DELIBERATE` に足す。
  証拠を書き出すスクリプトを増やすときは、書く直前の文字列を `scripts/assurance/redact-host-identity.mjs` の
  `redactHostIdentity` に通す（チェックアウト、temp、ホーム、ホスト名が `<repo>` `<tmp>` `<home>` `<host>` になる）。
  コミット済みのファイルだけを直しても、次の再生成で戻る（#166）。
  パスの始まりと終わりを知っているのは、この module だけ（`JSON.stringify` が改行を `\n`、制御文字を `\uXXXX` と書いた
  直後も始まり）。ガードは `findProfilePaths` / `findDrivePaths` を呼び、自前の正規表現を持たない（PR #167: 同じ
  パターンを 2 か所に持った結果、行頭のパスを 2 か所とも取りこぼした）。ホスト名は、`"host"` フィールドを常に `<host>`
  にし、自由文は `isIdentifyingHostname`（4 文字以上で、数字・`_`・`.`・`-` を含む）のときだけ探す（`unit` `true` `null`
  のマシン名で、JSON のリテラルと check の id が壊れる）。
  journal.md と rules.md もこのガードの対象。例に実在の形のプロファイルパスや UUID を書かず、言葉で書く。記録のコミットの
  あとにも unit lane を回してから push する（#167 の記録のコミットは、書いた例が自分のガードに当たって CI で落ちた）。
  UUID も同じ test が見る（#172）。追跡しているテキストファイル全部で、16 進数の 5 つの塊（8-4-4-4-12）が、前後に 16 進数の
  続きがない形で現れる行を探し、残してよい一致は `DELIBERATE_UUIDS`（1 件ずつ理由つき。何にも当たらない項目は落ちる）
  だけ。失敗メッセージには `file:line` だけを出し、値は出さない（CI のログにも会話にも転記させない）。手で `git grep` を
  書くと、見つけた値をそのまま画面に出す。確かめ方: 外す前は `.vscode/settings.json:14` だけが赤で、出力に UUID の形が 1 つも
  ない。外すと緑。境界は、先頭の塊が 9 桁のもの・末尾の塊が 13 桁のものは一致せず、大文字・ゼロだけ・ハイフンに隣り合う形は
  一致する。何にも当たらない `DELIBERATE_UUIDS` の項目を足すとガードが赤になる（変異で確認）。

- **ワークフローに `apt-get` を直書きしない。`update && install` の連鎖は、使っていないリポジトリの失敗でインストールを飛ばす。**
  v3.2.23 の公開が、使っていない `packages.microsoft.com` の 403 で `apt-get update` が exit 100 になり、
  Ubuntu のアーカイブにある xvfb のインストールが `&&` で飛ばされて落ちた（run 48794543242 の 1 回目、#165）。
  `node scripts/ci/install-linux-test-dependencies.mjs` を呼ぶ: update の失敗は `::warning::`、`install -y xvfb` が関門。
  `releaseWorkflowPolicy.test.ts` が、`xvfb-run` を使うジョブごとにこのスクリプトを最初の使用の前に呼ぶことと、
  ワークフローに apt が直書きされないことを固定している。再実行で凌いだ障害は、同じ連鎖が他にないか探して設計から直す。
  v3.2.24 の publish（run 48995952997）の build が、publish workflow でこのスクリプトを使った最初の run だった。
  `apt-get update` は `packages.microsoft.com` も含めて成功し（403 は再発しなかった）、`xvfb is already the newest version`
  で通った。許容の経路（update 失敗 → `::warning::` → install）はこの run では動いておらず、その挙動の根拠は unit テストだけ。

## 資格情報と URL

- **SecretStorage の資格情報キーは、公開 URL の WHATWG href の sha256。保存する URL の綴りはキーに影響しない。**
  保存側（`splitProxyUrl().publicUrl`）も参照側（`getProxyPublicUrl()` → `toPublicProxyHref`）も、
  `new URL()` で userinfo を空にして直列化し直す（末尾 `/` 付き、scheme と host は小文字）。
  `http://proxy:8080`、`http://proxy:8080/`、`HTTP://PROXY:8080` は同じキーになる。生の文字列を
  `getCredentialKeyForPublicUrl` に渡したときだけ、別のキーになる。キーを引く経路を足すときは `getProxyPublicUrl` を通す
  （node で out/ を読み込んで確認、#108、2026-10-18）。

- **資格情報は proxy のアドレス（公開 URL）単位で保存・復元される。同じアドレスの URL は、どのフィールドでも
  同じ資格情報で復元される。** `hydrateStateForRuntime` は `autoProxyUrl` / `autoHttpProxyUrl` / `autoHttpsProxyUrl` を
  同じキーで引く。`HTTP_PROXY=http://proxy:3128` と `HTTPS_PROXY=http://user:secret@proxy:3128` を保存して再読み込みすると、
  3 つとも資格情報付きで復元され、書き込み計画は 1 つの URL に畳まれる（out/ の probe とテスト「same-host split: after a
  reload every written URL is one consent judged」で確認、#108）。本番で `deleteCredentialsForPublicUrl` を呼ぶ経路は無いので、
  URL から外した資格情報も復元時に付き直る。scheme ごとの資格情報を扱う変更のテストには、両 scheme が同じアドレスの
  場合を必ず入れる。

- **applied-proxy の provider が返す URL と、拡張が `http.proxy` に書いた値は一致しないことがある。** provider は
  hydrate 済みの `autoProxyUrl` を返す。同じアドレスの資格情報が SecretStorage にあれば資格情報付きになり、綴りは
  WHATWG で正規化される（ホストは小文字、既定ポートなし）。検出経路が渡すのは検出した URL で、Windows / macOS の proxy なら
  資格情報が無い。`runProxyApplyAttempt` は、資格情報が要ると記録されたアドレスだけに保存済みの資格情報を足して書く（#180）。
  足した URL は復元と同じ綴りになり、足さない URL は検出したままの綴りで書かれる。
  エコー判定を資格情報まで一致させると自分の書き込みを検出し直し、OS の proxy の変更を拾えなくなる（#29 の再発、
  out/ の probe で再現、#108）。資格情報の無い候補は、同じアドレスならエコーとして扱う。資格情報付きの候補は
  `sameProxyUrlWithCredentials`（秘密のキーと同じ `splitProxyUrl` で分解）で比べ、文字列の完全一致では比べない
  （再読み込みを通したテストで確認。完全一致に戻すと red になる、#108）。

- **資格情報が要るかどうかは、proxy のアドレスごとに記録する。** `requiresAuth` は真偽値なので、split の 2 つの
  アドレスのうち片方だけが復元された場合（SecretStorage への書き込みの失敗、片方の秘密しか持たないマシン）を区別できない。
  `authRequiredProxyUrls` に資格情報付きだった公開 URL を残し、`planUrlsMissingRequiredCredentials` が、資格情報の無い
  計画 URL のうち一覧にあり、同じ公開 URL の資格情報付き計画 URL も無いものを返す。集合に `some` を当てて不変条件を
  判定するときは、その性質が要素ごとに要るのかを確かめる（片方だけ復元するテストと書き込み失敗のテストで確認。
  `some` だけに戻すと red になる、#108）。
- **書き込みの不変条件は、すべての書き込みが通る 1 か所で守る。** 資格情報が要るアドレスを資格情報なしで書かない
  判定は `runProxyApplyAttempt` の中（計画を解決した後、同意と書き込みの前）にある。起動と同期の呼び出し元だけに
  置いていたときは、監視の到達性の経路が片方の資格情報なしで書いた（PR #112 への Codex の指摘。判定を外すと
  監視の経路のテストが red、#108）。
- **検出した URL と `getState()` の URL を文字列で比べない。** 検出側には資格情報が無く、`getState()` は保存済みの資格情報を
  付けて返すので、同じ proxy が「変わった」と判定される。比べる前に `withStoredDetectionCredentials`（state 同士）か
  `stateHoldsRouting`（state と検出結果）を通す。保存する値は検出したままにする。書き込みの関門、適用後の
  `clearPendingThenPublish`、変化の判定の 3 か所が同じ理由で壊れていた（部品を 1 つずつ外す 9 個のミューテーションが
  全部 red、#180）。資格情報を落として比べる・保存するときのキーは `toPublicProxyHref`。`removeProxyCredentials` は
  資格情報の無い URL をそのまま返すので、末尾の `/` の有無だけで別の値になる（#181）。
- **6 つの URL フィールドから導く集約フラグ（`requiresAuth`）で、計画の一部についての判定をしない。** 手動の
  fallback の資格情報だけで、資格情報の無い system proxy の apply まで拒む（3.2.16 も起動と同期で拒んでいた）。
  一覧がある state ではアドレスごとの規則だけを使い、集約規則は一覧の導入前に保存された state にだけ残す
  （集約規則を先に戻すミューテーションで「list present: no skip」が red、#108）。
- **任意の文字列から資格情報を消す規則は、`maskCredentialOccurrences`（`src/security/ProxySecretRedactor.ts`）1 か所が
  持つ。** URL の資格情報と scheme の無い資格情報の正規表現（どちらも `/g`）は非公開で、置き換える文字列は呼び出し元が
  渡す（表示とログは `user:****@`、診断と永続化は `<credentials>@`）。エラー文は `ErrorAggregator.addError` で取り込む
  ときにマスクし、`lastError` へのコミットで redaction を重ねない（`redactString` は改行を `\n` の文字列に変え、tooltip に
  そのまま出る）。正規表現を 2 か所に持っていたときは、片方だけが直されて境界がずれた（#108 項目 5、11）。
- **WHATWG の URL 解析は、special scheme の `\` を `/` として扱う。** `http://DOMAIN\user:pass@proxy:8080` は host が
  `domain`、パスが `/user:pass@proxy:8080` になり、`username` と `password` は空になる。`new URL()` の結果だけで資格情報が
  無いと判断せず、直列化した文字列にも文字列のマスクを当てる（node で確認、#108 項目 11）。
- **マスクやバリデーションの古い経路を共有の実装に置き換えるときは、同じ入力で古い経路と新しい経路の出力を
  比べる。** 手で選んだ表には、パーサーが拒む形（パスワードにそのままの `/`、`?`、`#`、空白）、パーサーが別の意味に
  読む形（パスワードの先頭が `/`、`?`、`#`、`\` だと、`user:` が host と空のポートになり、パスワードはパス側へ移る）、
  文中の形、単独の形を入れる。表に加えて、文字種の広い生成器で作った入力で、古い経路だけが隠した件数を数える
  （差分ファジング）。古い経路だけがマスクしていた行が回帰になる。「バリデーターが拒む」は、漏れを残す理由にならない。
  拒んだ値そのものがエラー詳細とログに載る。T04 は main の `maskPassword` のフォールバックを、整形式の userinfo
  （`[^/\s]+`）だけを想定した共有パターンに置き換え、`/` や空白を含むパスワードを `showInvalidProxyUrl` のエラー詳細に
  出した（PR #113 への Codex の指摘 2 回）。手で選んだ表で 2 回直した後も、main との差分ファジングで 20 万件中
  17,380 件の回帰が残っていた（main のフォールバックを線形の走査で戻して 0 件、#108）。
- **新しい property テストは、マージの前に件数を増やし、seed を変えて回す。** 既定の件数で数回通っても、期待値の誤りは seed しだいで残る。#131 の property は「`@` を含む URL は資格情報を持つ」と期待し、空の userinfo（`http://@[::1]`）で落ちた。ローカル 4 回と PR の CI 2 回は通り、タグ `v3.2.18` の publish workflow の seed で 1105 件目に出て、公開が止まった。期待値は、区切り文字だけの値（空の user、空の password）でも成り立つかを確かめて書く — verified by: 直した期待値は CI の seed と別の 3 つの seed の各 40 万件で通った（#130）。
- **文字種を広げる property の生成器は、区切り文字を値の先頭と末尾にも置く。** 埋め込みパスワードの生成器は値を固定の
  接頭辞（`pw`）で始めていたので、`/` や `?` で始まるパスワードを一度も作らず、`http://user:/abc@host:8080` の漏れ
  （main も同じ）を見逃した。先頭に区切りを置く形を足すと、`maskPassword` が生の文字列を先にマスクしないミューテーションで
  red になった（#108）。
- **差分ファジングの生成器は、マスクする値の位置ごとに作る。経路の分岐は、古い経路と同じ値で決める。** パスワードの
  位置だけでなく、ユーザー名の位置（トークンだけの userinfo、空のパスワード `TOKEN:@`、authority が `?`、`#`、`\` で
  切れる形、後ろに userinfo らしい文字列が続く形）も作る。分岐（パースするか、文字列でマスクするか、どちらのパース結果を
  使うか）を、古い経路が見た値（書いた値）とは別の値で決めると、読み方が古い経路と変わる。T04 の `maskPassword` は
  先にマスクした文字列をパースしていたので、`http://TOKEN:@h?a:b@host`（パーサーにとってはユーザー名だけの `TOKEN`、
  host は `h`）を `http://TOKEN:****@host` と読み、トークンを出した。ユーザー名の位置の 50 万件で 210,412 件の回帰になり、
  パスワードの位置とパスワードの無いトークンだけを作っていたレビュアーのファジングでは見えなかった（独立検証が
  見つけた。書いた値で分岐し、マスク後のパースは host、ユーザー名、パスワードの有無が一致するときだけ使う形で、
  5 つの生成器の 250 万件で 0 件、#108）。
- **区切りまで戻る貪欲な並び（`(?:…)*@`）は、次の開始点（`://`）をまたがないように上限を付ける。** 上限が無いと、
  開始点ごとに残りの全文を読んで戻るので二乗になる（`x://a:b` を 14 万文字で 1.6 s、上限ありで約 1 ms）。上限は時間を
  測るテストで守る（上限を外すミューテーションで `masking stays linear` が red、#108）。スキームの部分
  `\b[a-z][a-z0-9+.-]*:\/\/` は、`a.a.a…` の並びで同じく二乗になる（main も同じ、未対応）。
- **正規表現を手書きの走査に置き換えるときは、結果を正規表現と比べるだけでなく、探索した範囲をもう一度探す経路が
  無いかを読む。** 捨てた探索結果を次の反復で探し直す経路と、区切りの外まで進む `indexOf` は二乗になる。線形時間の
  テストの入力は、ベクトル化された `indexOf` の速さを見込んで大きくする。`maskLooseCredentials` の最初の版は、user が
  空のときに見つけた `@` を捨てて次の `//` で探し直し、`:` の探索を run の外まで進めていた。短い文字種の総当たり
  672 万件で正規表現との差分は 0 で、13.8 万文字の入力では 60 ms と 1000 ms の上限に掛からなかった。138 万文字で
  4.6〜6.9 秒になった（長さ 10 倍で約 100 倍、#108）。
- **パーサーが黙って落とす文字は、検証の前に拒否する。** WHATWG の URL 解析は両端の C0 制御文字と、途中の TAB・LF・CR を落とす。検証が見た文字列と解析される文字列が変わり、先頭の TAB 1 つで scheme の正規表現が外れて authority の検査が飛んだ。`\` 入りの資格情報が通り、資格情報として認識されず、平文で保存された。正規表現が一致しないときに「検査なしで通す」分岐は、その入力を後段が必ず拒むことを実物で確かめる — verified by: `ProxyUrlControlCharacters.test.ts` が修正前に LF・CR 以外の全制御文字で red（#130）。
- **設定の `otakProxy.proxyUrl` を読んで state や SecretStorage に入れる経路は、どれも同じ検証と正規化を通す。** 設定変更の
  ハンドラ（`CommandRegistry.handleProxyUrlChange`）、`getState()` の取り込み（`normalizeConfiguredManualProxyUrl`。
  `migrateOldSettings` も使う）、`getState()` が最初に呼ぶ v3 移行（`V3MigrationService.migrateIfNeeded`）。無効な値は
  state に入れず、SecretStorage にも設定にも書かない。取り込みは `getState()` のたびに走るので、ログを出さない形
  （`tryCanonicalizeProxyUrl`、`src/utils/ProxyUrlUtils.ts`）を使い、無効な設定の警告は起動時に 1 回だけ出す。経路は
  `'proxyUrl'` を `src` 全体で grep して数える。v3 移行は検証より先に設定を読み、パス付きの資格情報入り URL を
  SecretStorage に移して設定を書き換えていた（PR #113 への Codex の指摘。移行を生の読み取りに戻すミューテーションで
  ホストのテストが red、#108）。

## ドキュメント

- **README の設定・挙動の説明は、description 文字列ではなく値を読むコードから書く。**
  `en.json` の description 自体が実装と違うことがある（`diagnosticsEnabled` は diagnose コマンドに効かない、
  `legacyEnvFirstAutoDetection` は読まれるだけで未使用）。「失敗・スキップ時は〜」のようなまとめた言い方は、
  分岐ごとに引数を確認してから書く（スキップでも理由で挙動が逆だった）。書いたら fresh-context で照合する。

- **README に載せるコマンドは、隔離した設定で実際に実行して出力を確かめる。**
  Troubleshooting の `npm config get proxy` が認証情報付きの値で失敗すること、`npm config get userconfig` が
  UUID を含むパスで失敗すること（#85 の修正漏れ）は、README 更新中に実行して初めて分かった。

- **CHANGELOG や PR の「以前は〜だった」は、main のコードで確かめてから書く。**
  #108 の URL 正規化の下書きは、`HTTP://` を「拒否されていた」と書いた。main の scheme 判定は大文字小文字を
  区別していたので、`HTTP://` は authority の検査を素通りして受理されていた。

- **処理の順序や分岐を変えたら、ARCHITECTURE.md の該当フローも同じ変更で直す。** #109 はトグルのコミットと
  apply の順を入れ替えたが、ARCHITECTURE.md の 2 か所は「apply → 保存」のまま残った（#78 の追補で直した）。
  `git grep -n -i "<機能の語>" -- README.md ARCHITECTURE.md CLAUDE.md src/test/README.md` で探す。

- **コードのコメント、テスト名、ARCHITECTURE.md では、比べる相手を `main` と書かない。** マージすると main は
  そのコード自身になり、「main と同じ」「main が隠した」は意味を失う。リリース（`3.2.16`）か「#108 より前」と書く。
  T04 は 3 回の修正で 27 行に `main` と書いていた（レビューで直させた、#108）。コミットメッセージ、PR 本文、
  journal は書いた時点の記録なので `main` でよい。

- **実装者の報告書の主張は、コードか実測と照合してから、指示、rubric、ドキュメントに書く。** #108 項目 3 の
  ARCHITECTURE.md の Known limitations (b) は、報告書の残留リスクの文（リロード後に watermark を入れ直し、
  配信がもう一度届く）をそのまま指示して書かせた。コードにはどちらの仕組みも無かった（F4）。T10 の rubric の
  Expect も、報告書の実測と照合せずに書いて誤った。同じ型の誤りの 2 回目。
  自分で書くコミットメッセージの「すべての X は Y」も、grep で全件を確かめてから書く。#108 項目 3 のメッセージは
  リモート適用のテストの fake がすべて実契約の `commitState` を持つと書いたが、2 つは常に commit する定数の fake
  だった（独立検証 rubric-r3 の C17）。コードのコメントの主張も同じ。同じメッセージは `LogicalGeneration.ts` の
  コメントのとおり「論理 identity は bypass を含む」と書いたが、比べている `noProxy` は本番のコードのどこからも
  書かれず、常に空だった（#108 項目 2 の 1 点目）。

## 接続テストの判定

- **Auto: OFF のような状態を変える判定は、1 回の `unreachable` で決めない。** 接続拒否（`ECONNREFUSED`）と経路なし（`EHOSTUNREACH` / `ENETUNREACH`）は、Wi-Fi の切り替え、スリープ復帰、VPN の再接続、プロキシの再起動で数秒だけ出る。自動テストは `testProxyConnectionAuto`（`src/utils/AutoProxyConnectionTest.ts`）だけを通し、判定が `unreachable` の間だけ約 2・4・8 秒（±25%）後に試し直す（最長約 32 秒）。手動テスト（`testProxyManual`）は 1 回のまま（結果が Auto を切らない）。待ちの長さと回数は、このファイルの定数だけで決まる — verified by: 実 socket のテスト 4 件が修正前の tester と toggle で落ち（試行回数 `1 !== 4` / `1 !== 2`）、修正後に通った（#150、PR #151）。

- **Auto: OFF から出る判定は `proxyEndpointVerdict(result) === 'alive'` で決める。`isProxyEndpointReachable` は使わない。** `isProxyEndpointReachable` は `unknown`（DNS 失敗、接続前のタイムアウト）も届くと数える。OFF からの復帰に使うと、DNS が引けないだけで Auto に戻り、届かないプロキシを書き込む（#152 の時点では `resolveManualFallback` と PAC/WPAD の経路がこの判定のまま残っていて、#158 で直した。次の規則）。システムプロキシなしの再テスト（`retestManualFallback`）は `alive` だけで fallback を使い、`unknown` と `unreachable` では何も書かない — verified by: `SystemProxyUpdateService.test.ts` の `(#152)` の dns / timeout のケースと、実 socket の flow テスト（`AutoOffFallback.flow.test.ts`、DNS 失敗は OFF のまま）が通る（#152、PR #154）。

- **Auto: OFF から fallback に入る条件は、経路ごとに書かず 1 つの述語に置く。** `SystemProxyUpdateService` の `fallbackEngages(state, verdict)`（`alive`、または `unknown` かつ `autoModeOff !== true`）を、起動、PAC/WPAD、監視の「システムプロキシが消えた」（`resolveManualFallback`）、再テスト（`retestManualFallback`）の全部が通る。#152 は再テストだけを `alive` にしたので、同じ Auto: OFF から fallback に入る残りの経路が `unknown`（DNS 失敗、接続前のタイムアウト）で OFF を外し続けた。ネットワークを移った後に、前のネットワークでしか名前が引けない fallback が書かれる（#158）。OFF でない状態は `unreachable` 以外で fallback を使う（#67 の前提のまま。`autoModeOff` が未設定の状態も OFF ではない）。これはシステムプロキシの endpoint 単位の規則（`applyEndpointVerdict`、新しい endpoint は OFF を外す）とは別の規則なので、混ぜない。`ToggleProxyCommand.tryApplyManualFallback`（Off から Auto へのトグル）は、利用者が明示した操作なので `isProxyEndpointReachable` のまま — verified by: 修正前に新しいテスト 10 件が落ちた（単体 7 + 実 socket 3。起動、PAC/WPAD、監視の消失の 3 経路すべて）。修正後は通り、ミューテーション 8 個中 8 個を検出した（旧規則、`alive` だけ、PAC だけ旧規則、`resolveManualFallback` だけ旧規則、再テストだけ旧規則、`autoModeOff` 未設定を OFF 扱い、tester なしを `unknown` 扱い、OFF 以外で `unreachable` も使う）（#158）。

## VS Code ホストの前提

- **`http.proxy` は local window で APPLICATION scope。Settings Sync で他の端末へ同期される。**
  既定の同期除外は MACHINE / MACHINE_OVERRIDABLE / `ignoreSync` だけで、`http.proxy` はどれでもない。
  remote window（`http.useLocalProxyConfiguration` 既定）では、拡張の Global 書き込みが local の
  settings.json に入る。VS Code 1.106.3 と 1.141.0 の workbench bundle で確認（2026-10-18 監査）。
  VS Code の挙動を前提にする判断は、ドキュメントや推測ではなく bundle の実コードで確かめる。
  エージェントの 1 体は scope 1 を machine と読み違えて「同期されない」と結論した。

- **拡張ホストの `http` / `https` は `@vscode/proxy-agent` でパッチされる（`http.proxySupport` 既定 `override`）。**
  localhost / 127.0.0.1 以外への `http.request` は `http.proxy` → env → OS の proxy 経由になり、接続失敗は
  errno の無い "Failed to establish a socket connection to proxies" になる。loopback の fake はこの経路を
  通らないので、接続テストの判定はテストと本番で別の経路を通る（1.106.3 の proxy-agent 0.36.0、
  1.141.0 の 0.45 系で確認）。

- **`.vscode-test.mjs` は `vscode-test` の CLI のプロセスでだけ評価される。** 拡張ホストの runner は設定を
  `VSCODE_TEST_OPTIONS` で受け取り、このファイルを読まない（`@vscode/test-cli` 0.0.11 の `out/bin.mjs`、
  `out/cli/config.mjs`、`out/cli/platform/desktop.mjs` で確認）。CLI は `process.exit` するので、後片付けは同期の
  `exit` リスナー（`rmSync`）で書く。smoke の前後でプロファイルの数が変わらないことで確かめた（226 → 226、#108）。
- **host lane の結果は、合計の行（`N passing` / `N failing`）で読む。exit code では読まない。** extension host が途中で落ちる（`crashed with code -2147483645`）と、テストは 474 件で止まり、合計の行は出ず、`npm test` は exit 0 を返した。同じコードの 2 回目は 679 passing / 7 failing で終わった。合計の行が無い run は、もう 1 回流す — verified by: 2026-11-14 の #135 の確認で 1 回目と 2 回目のログを比べた（#135）。VS Code（1.106.3）をダウンロードした直後の run も、extension host がテストを 1 件も出さずに code 0 で終わり、`npm test` は exit 1 だった。もう 1 回流すと 682 passing / 7 failing（#150。原因は確かめていない）。

## ツール操作

- **末尾に追記するだけの `journal.md` が rebase で衝突したら、手で直さず作り直す。** 2 つのブランチが同じ末尾に追記すると、Git は 2 つの記録を行単位で混ぜた衝突にする。base の行数で自分のコミットの版の先頭が base と同じことを `cmp` で確かめ、「新しい main の journal.md + 自分のコミットが足した行（`tail -n +<base の行数 + 1>`）」で置き換える — verified by: #151 の rebase で、作り直した後の `git diff main --stat` が journal.md の +40 行（#150 の記録だけ）になった（v3.2.22）。
- **Bash ツールのヒアドキュメントはバックスラッシュを食う。**
  `<<'PY'` の中の `\n` / `\\` が壊れ、パッチスクリプトが無言で不一致になる。
  バックスラッシュを含むスクリプトは Write ツールでファイルに書いてから実行する。
  使い捨てのヘルパーも同じ: v3.2.24 のリリース前の走査で、ヒアドキュメントに書いた走査スクリプトの正規表現が、
  バックスラッシュが半分になって `SyntaxError: Invalid regular expression: missing /` で落ちた（Write ツールで書き直して通った）。
  ルールは既にあったが、`## リリース` の節だけ読んで始めて見落とした。作業の最初に rules.md は節ではなく全体を読む。

- **Devin のシェル経由のヒアドキュメント（`node <<'EOF'`）は非 ASCII を壊す。** 文字がコンソールの
  コードページ 932 を通り、16 ロケールのうち 15 個の翻訳が `?`、U+FFFD、ダイアクリティカルマークの欠落に
  なった（テストは全部 pass、レビューで発見、#78）。非 ASCII はファイルツールで UTF-8 のファイルに書かせるか、
  ASCII だけのソースに `\u` エスケープで書かせる。確かめるときはコンソールの表示を信じず、node で
  コードポイントを読むか、UTF-8 のファイルに書き出して Read で読む。

- **Write ツールは LF で書く。作業ツリーの改行コードはファイルごとに違う。** core.autocrlf=true、
  .gitattributes なしで、2026-10-18 の `git ls-files --eol` は w/crlf 397、w/lf 191、w/mixed 25。
  編集の前に node で数え、そのファイルの改行コードを保つ（CRLF のファイルは CRLF 数と LF 数が一致する、
  LF のファイルは CR が 0）。「README は LF」「作業ツリーは CRLF」と一般化して、2 回とも間違えた（#78）。

- **Write ツールは行末空白を削る。** 空白だけの行を含むパッチのアンカーは一致しなくなる。
  アンカーに空白行を入れない（#78）。

- **Write / Edit ツールは `\u` + `FEFF` の形のエスケープを、実体の BOM にして書く。** 不可視文字はテストでも
  `String.fromCodePoint(0xFEFF)` で組み立てる（`otak/no-invisible-unicode` と `lint:unicode` が検出した。rules.md 自体にも一度混入した、#85）。

- **Git Bash の `sed -i` は CRLF のファイルを LF にして書き戻す。** rules.md を `sed -i` で 1 行直したら
  全 173 行が LF になった（#88）。CRLF のファイルは node で書き換え、CRLF 数と LF 数が一致することを確かめる。

- **Git Bash の `grep -c $'\r$'` は CR を数えられない。** LF だけのファイルでも全行が一致した。
  改行コードは node で `\r\n` と `\n` の数を数えて確かめる（#85）。`-P '\r$'` は text mode で CR が剥がれて 0 になる。
  `tr -cd '\r' < file | wc -c` か `git ls-files --eol` でも数えられる。rubric の Verify に `grep` での数え方を書かない:
  #165 の独立検証役は、手順どおりに全ファイル LF の変更を「全 6 ファイル CRLF」と報告した（`git ls-files --eol` は `i/lf w/lf`）。

- **`rm -rf` を含む Bash コマンドは権限で拒否される。** テストの隔離ディレクトリは消さず、
  実行ごとに新しい名前（`iso-<版>-<時刻>` など）で作る（#88）。

- **Codex の再レビュー結果は「Reviewed commit」の sha で判定する。** 結果は新しい issue comment
  （`Codex Review: Didn't find any major issues` か指摘付きのレビュー）の「Reviewed commit: <sha10>」の行で届く。
  要約表のコメント（`codex-pull-request-review-summary`）は最初のレビューで作られ、その後は上書きされる。
  「最後の codex comment に `Completed` と sha の両方」で待った待機スクリプトは結果を見落とした（#97、v3.2.15）。

- **PR を作ったら、Codex の自動レビュー（`chatgpt-codex-connector[bot]`）が届くまでマージしない。**
  #109 は作成（01:24:00Z）の 1 分 39 秒後にマージし、P2 の指摘 5 件はマージ後の 01:30:02Z に届いた。
  直しは別の PR になった。作成から 10 分ほど待ち、届いた指摘は同じ PR で直す（#78、#108、2026-10-18）。
  届き方: 指摘ありは inline comment 付きのレビューで届く（#109）。指摘なしはレビューも新しいコメントも付かない。
  要約コメント（`codex-pull-request-review-summary`）の `codex-review-state` が `"status":"completed"` と
  `"has_any_findings":false` になり、PR に 👍 のリアクションが付く（#110 は作成の 2 分 26 秒後）。
  見る場所: `gh api repos/tsuyoshi-otake/otak-proxy/issues/<N>/comments` の要約コメントと、同じ issue の `reactions`。

- **公開 Issue で項目番号を `#1` の形で書くと、同じ番号の別の Issue / PR に自動リンクする。**
  コメントでは code span で書くか、「項目 1」と書く（#108 の本文で起きた、2026-10-18）。

- `package.nls*.json` は `npm run gen:nls` の生成物。手で編集しない。
  作業ツリーで modified に見えていても中身は改行コード差だけのことがある（`git diff` で確認）。

- **OS や外部ツールへの問い合わせが失敗したら、「なし」ではなく 3 つ目の結果（unknown / detectionFailed）を返し、呼び出しの連鎖の最後まで運ぶ。**
  途中で `void` や `null` に落とすと、上の層（toggle、初回 setup）は「プロキシなし」と読んで設定を外した（#108 項目 7、PR #123）。
  所有権も同じで、確かめられない値は owned でも external でもない unverifiable として持つ（PR #126）。

- **URL パーサは TAB・LF・CR を黙って落とす。** マスクの分岐を決める判定は、元の文字列ではなくこの前提で書く。
  `http://usra0a:80<TAB>#@haa.example` で数字だけのパスワードが port として表示された（CI の property 反例、PR #123）。

- **「何も届かなかった」を assert するテストは、宛先がテストの最後まで同じだったことも assert する。**
  そうしないと、途中で宛先（`http.proxy` など）が書き換わったときに空振りで通る（PR #125）。

- **旧ソースでの fail-before は npm script を使わない。** `npm run compile` は gen:nls を走らせて nls を書き換える。
  `tsc -p .` は型エラーでも emit するので、旧ソースに戻して `tsc` のあと mocha / `npx vscode-test` を直接実行する。
  out/ に新しいコードの .js が残ると「旧ソースで pass」は証拠にならないので、新規ファイルの出力は消す（PR #126）。

- **VS Code の挙動を根拠にするときは、インストール済みバンドルのコードを `grep -o` で引用する。** 言い換えだけでは verifier が別の登録を見て食い違った（`http.proxy` の `scope:s?1:2`、PR #127）。

- **タイミングで落ちるテストは、予算を広げる前に、どのタイマーが勝ったかとその仕組みを確かめる。** 「CI 機が止まった」と見て 200 ms から 1000 ms に広げたが、次の CI でも同じ無通信タイムアウトが勝った（PR #126、#127）。仕組みが分からないときは、テストを約束に絞り、分岐は fake で決定的に確かめる。

- **ネイティブの Windows プログラム（`gh.exe`、`node`）に渡すパスは `$(cygpath -m <path>)` の `C:/Users/...` の形にする。`MSYS_NO_PATHCONV=1` を `export` したシェルで `$HOME/...` や `/c/...` を渡さない。** 変換されず、ドライブ直下からの相対パスとして扱われ、`C:\c\Users\<account>\...` に書かれる（v3.2.23 の公開確認で `gh run download -D "$HOME/tmp/..."` が VSIX を `C:\c\Users\<account>\tmp\...` に書き、`-D` の先は空のままだった。自分で作った 1 ファイルだけを、中身を確かめてから消した。`C:\c` には 2026-10〜11 の日付の他セッションのファイルが前からあり、触っていない）。`MSYS_NO_PATHCONV=1` は、`git show origin/main:.github/...` のように `:` 付きの引数が壊れる git のコマンドにだけ、そのコマンドの前に付ける。

- **`~/tmp` の新しい clone には git の identity がない（グローバルも未設定）。** `git commit` が `Author identity unknown` で止まる。共有のチェックアウトの `git config --get user.name` / `user.email` を、その clone の repo-local に設定する（v3.2.23）。
  同じ clone は、system の gitconfig の `core.autocrlf=true` で作業ツリーが CRLF になる。`\n` 前提のスクリプト
  （競合 hunk の解決など）が 0 件一致で止まったら、`git config core.autocrlf false` にして、
  `rm .git/index && git reset --hard` で LF に作り直す（#168 の競合の解決）。

- **Bash ツールの `grep -E` にバックスラッシュを書かない（半分に削られる）。** #166 の最初の走査は 14 ファイルしか拾わず、
  本当は 26 あった（`tla.json` と、`..` で始まる相対パスの形を取りこぼした）。区切りは `[^[:alnum:]]{1,2}` のように
  文字クラスで書くか、node のテストに任せる。件数は別のパターンでも数えて突き合わせる。

- **GNU tar（Git Bash）は `C:\…` を `host:path` と読む（`tar: Cannot connect to C: resolve failed`）。** 一時的なアーカイブは
  `-f -` で stdin から渡すか、`--force-local` を付ける（#167 の検証スクリプトで踏んだ）。

- **新しいガードが、開いている他の PR を落とすかは、PR の先端ではなく、ガード入りの ref にその PR をマージした木で調べる。**
  `git merge-tree --write-tree <ガード入りの ref> <PR の ref>` が、競合があっても木の OID を返す（競合した hunk は
  両側の内容を含むので、検査は広めに出る）。その木にガードの規則を当てる。先端を走査すると、ガードが書き換える
  ファイルを持ったままの PR が全部落ちて見える（#167 の後、#162・#164・#168 は先端で 65 件ずつ、マージした木では 0 件）。

- **PR でない run（main の push、タグの publish）の完了待ちは、`gh run watch` を 1 本だけバックグラウンドで走らせて終了の通知を待つ。** 自前の sleep ループや定期実行で状態を読まない。
  `gh run watch <run-id> --repo <owner/repo> --exit-status -i 15 > /dev/null 2>&1; echo rc=$?` を `run_in_background` で起動する。run id は
  `gh run list --workflow <ファイル> --limit 3 --json databaseId,headBranch` から選ぶ（タグの run は `headBranch` がタグ名）。
  通知のあとに `gh run view <run-id> --json conclusion,jobs` を 1 回読んで、run と各 job の結論を確かめる（v3.2.24 の main の CI 48995643867 と
  publish 48995952997 で、この形が完了を通知した）。CI ではないレジストリの反映待ちは、状態が変わった行だけを出す監視を 1 本張る
  （30 秒間隔、上限 25 分。v3.2.24 は 2 回の通知で Open VSX と Marketplace の切り替えを検出した）。
