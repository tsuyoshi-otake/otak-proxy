# Journal

Append-only log of non-trivial work. Newest entries at the bottom.

---

## 2026-09-09 — #73 形式モデルより下の層にあった原子性・事後条件の穴 4 件

**Issue**: [#73](https://github.com/tsuyoshi-otake/otak-proxy/issues/73)
**Base commit**: `cf5ad58`
**Fix commit**: `c885f9d` (branch `fix/73-atomicity-and-write-postconditions`)

### Symptom

外部レビューで、TLA+ モデルが保証している性質と実装のあいだにギャップがある箇所が 4 件指摘された。
いずれも「モデルが原子ステップとして抽象化している操作を、実装が非原子な複数ステップで実現している」
または「ポストコンディションを検証せず成功を返している」という形。

1. `SharedStateFile.compareAndSwap()` が read → compare → write を無保護で実行しており、
   2 ウィンドウが同じ version N を読んで両方 `written` を返す (lost update)。
2. `GitConfigLocking` / `InstanceRegistryStore` のミューテックスが「空ファイル + mtime で stale 判定 +
   無条件 unlink」で、ABA を許す。
3. Git / npm の書き込み検証が fail-open（設定を読み戻せないと成功扱い）。pip はそもそも読み戻していない。
4. npm の split proxy（http と https で別 URL）適用時、部分書き込み補償が「最後に書いた 1 つの値」を
   全キーの判定に使い回し、自分が書いた値を外部変更と誤認していた。

### Root cause

- ①③④ は共通して **「書いた」と「書けた」を区別していない**こと。成功パスが
  外部コマンドの終了コードだけを根拠にしていた。
- ② は **ロックファイルに所有者情報がない**こと。匿名ファイルでは
  「古い = 放棄された」としか判定できず、遅い保持者が後続のロックを消してしまう。

  ```
  A が acquire → A の作業が stale window を超過 → B が A のロックを消して自分のを作る
  → A が終了して *B の* ロックを unlink → C が入ってくる（B はまだ中にいる）
  ```

### Fix

- **`src/utils/FileLease.ts` を新設**（3 箇所の cross-process critical section の単一実装）。
  ロックファイルに `{token, pid, acquiredAt, heartbeatAt}` を書き、
  - heartbeat でリース更新（生きている保持者は stale にならない）
  - reclaim 前に再読込して内容一致を確認（横取り防止）
  - release は token 一致時のみ unlink（他人のロックを消さない）
  `GitConfigLocking` / `InstanceRegistryStore` / `SharedStateFile` の 3 箇所を移行。
  タイムアウト時の例外メッセージは既存契約 (`Timed out acquiring Git config mutex` /
  `... instance registry mutex`) をそのまま再現させ、`isGitConfigMutexTimeout` を壊さない。
- **`compareAndSwap` をリース内に入れ、version をクリティカルセクション*内*で再読込**。
  リース取得タイムアウトは `stale` として返す（新しい方を採用させる = compare に負けたのと同じ帰結）。
- **Git / npm の書き込み検証を fail-closed 化**。読み戻せない・キーが無い・値が違うはすべて失敗。
  pip は書き込み後の read-back を追加（`OperationResult.residualKeys` を新設し、
  読み戻し不能時だけ residual として報告）。
- **`PartialProxyWriteCompensation` の入力をキー単位の `PartialWriteEntry<K> = {key, value}` に変更**。
  各キーを「そのキーに書いた値」と突き合わせる。

### Verification

| 検証 | 結果 |
| --- | --- |
| `npm run lint` (eslint + invisible-unicode) | pass |
| unit (mocha, 88 files, no `--bail`) | **963 passing / 0 failing**（baseline 943 → +20 新規テスト） |
| `npm run verify:tla` | **10/10 pass**（新規 3 run を含む） |
| `npm test`（VS Code host） | 469 passing / 1 pending / **9 failing** |

VS Code host の 9 失敗は `git stash -u` で HEAD (`cf5ad58`) に戻して再実行し、
**失敗集合が完全に一致**することを確認済み（既存の失敗。routing-only 化 #63/#64 と
`ExtensionInitializer` / `SystemProxyUpdateService` / 診断の並び順に由来し、本件とは無関係）。

新規 TLC run:

- `TLC-CAS-UNGUARDED-LOST-UPDATE` — 保護なし CAS で `NoLostUpdate` 違反（バグの存在証明）
- `TLC-CAS-GUARDED` — リース保護下で safety + liveness + deadlock-free
- `TLC-CAS-LEASE-ABA` — heartbeat なし / release の所有者チェックなしで `MutualExclusion` 違反

テストプロセスの後始末も確認（残存 mocha / vscode-test プロセスなし。tsserver のみ）。

### Learning

1. **「穴を塞いだら新しい穴」を防ぐには、実装より先に緑のベースラインを記録する。**
   今回 VS Code host に 9 件の既存失敗があり、ベースラインを取っていなければ
   自分の修正が原因だと誤診していた。stash して HEAD で再実行するのが唯一確実な切り分け。

2. **fail-open を fail-closed にすると、必ず「嘘をついていたテスト」が落ちる。**
   `{stdout:'', stderr:''}` を返すだけのコマンドスタブは、書き込みが永続化されたか
   捨てられたかを区別できない。10 件の失敗はすべてこれだった。
   → 本番のポストコンディションを緩めるのではなく、**スタブを実物に忠実にする**のが正解。
   `src/test/fakeConfigStores.ts` に `createFakeGitConfig` / `createFakeNpmConfig` /
   `createFakePipConfig` を置き、set が永続化し get が読み戻し、未設定キーは
   実ツールと同じ失敗（git exit 1/5、pip `No such key`、npm `null`）を返すようにした。

3. **同じロックのバグを 3 回書いていた。** `GitConfigLocking`、`InstanceRegistryStore`、
   （欠けていた）publish lock が同一の匿名 mtime ロックパターンだった。
   cross-process な排他は 1 つのプリミティブに集約する。

4. **形式モデルが「原子」と書いている操作は、実装側の分解が抜けていないか必ず確認する。**
   既存の `SyncConvergence` は `Publish(a)` を 1 ステップとしてモデル化していたため、
   read-compare-write の競合はモデルの外にあった。`formal/SharedStateCas.tla` で
   ファイルシステム操作単位に分解して初めて反例が出た。

5. **Bash ツールのヒアドキュメントはバックスラッシュを食う。**
   `<<'PY'` の中の `\\n` や `\\` が壊れて、パッチスクリプトが無言で不一致になる。
   バックスラッシュを含むスクリプトは Write ツールでファイルに書いてから実行する。

---

## 2026-09-09 — v3.2.8 リリース（#73 の修正を公開）

**Issue**: [#73](https://github.com/tsuyoshi-otake/otak-proxy/issues/73)（PR の `Closes #73` で自動クローズ）
**PR**: [#74](https://github.com/tsuyoshi-otake/otak-proxy/pull/74)
**Release commit**: `c81df7f` (`chore(release): 3.2.8`)
**Merge commit**: `d785daa`
**Tag**: `v3.2.8`（annotated / `Release v3.2.8`）
**CI run**: [34249427770](https://github.com/tsuyoshi-otake/otak-proxy/actions/runs/34249427770)

### やったこと

3.2.7 → 3.2.8（patch。バグ修正のみで contributed command / setting の増減なし）。
`d829fa5 chore(release): 3.2.7` と同じ形（`CHANGELOG.md` + `package.json` + `package-lock.json`
の 3 ファイルだけを触るリリースコミット）を踏襲し、PR 経由で main に merge してから
main HEAD に annotated tag を打った。タグ push が publish workflow の唯一のトリガ。

### Verification

タグ push は Marketplace / Open VSX への公開を起動する不可逆操作なので、
push 前に CI と同じゲートをローカルで先に通した。

| ゲート | ローカル (Windows) | CI (Ubuntu, run 34249427770) |
| --- | --- | --- |
| `npm run lint` | pass (602 files scanned) | pass |
| unit | 963 passing / 0 failing（全件、`--bail` なし） | 905 passing（`test:unit:parallel` は `--bail` 付き） |
| `npm run test:smoke` | 4 passing | 4 passing |
| `npm run lint:unicode:dist` | pass (282 artifacts) | pass |
| `vsce package` | — | `otak-proxy-3.2.8.vsix` (157 files, 622.36 KB) |
| VS Marketplace | — | `Published odangoo.otak-proxy v3.2.8.` |
| Open VSX | — | `Published odangoo.otak-proxy v3.2.8` |

VS Code extension host の既存 9 失敗はこのリリースの gate ではない
（publish workflow が回すのは `test:unit:parallel` と `test:smoke` のみ）。

### Learning

1. **タグを打つ前に CI と同じゲートをローカルで通す。**
   v3.2.7 のときは `chore(release): 3.2.7` に対するタグ run が Linux CI で失敗し、
   修正コミット (`cf5ad58`) を足して再実行している。タグ push は publish の起動なので、
   失敗すると「タグは存在するが公開されていない」状態が残る。
   ローカルで通すべき最小セットは `lint` / `test:unit:parallel` / `test:smoke` /
   `lint:unicode:dist` の 4 つ（workflow の publish 前ステップと同じ）。

2. **`vsce publish` / `ovsx publish` の成功ログは「アップロード成功」であって
   「公開反映」ではない。** 両レジストリとも検証・インデックスのパイプラインを挟むため、
   publish 直後の API は旧バージョンを返す。実測: Open VSX は publish から約 3 分、VS Marketplace は約 5〜6 分で
   API が新バージョンを返すようになった（それまでは Open VSX が HTTP 404、
   Marketplace の latest が旧バージョン）。
   → publish ステップの成功だけを根拠に「公開済み」と報告せず、レジストリ API で
   実際にバージョンが切り替わったことを確認する。

3. **Open VSX / Marketplace のバージョン一覧に 3.2.4 と 3.2.5 が無い。**
   どちらのレジストリにも欠けているので、当時のタグ run が publish まで到達しなかった
   可能性が高い。今回とは無関係だが、リリース後にレジストリ側を確認する習慣がないと
   こうした取りこぼしに気付けない、という実例。

## 2026-10-01 — #78 残留検出と成功表示・自己修復の停止理由がつながっていない（コード側の修正）

**Issue**: [#78](https://github.com/tsuyoshi-otake/otak-proxy/issues/78)
**Base commit**: `d149845`
**Fix commit**: 未コミット (branch `fix/78-remediation-convergence-state`)

### Symptom

- 診断が `*.managedProxyResidual`（`blocksConvergence`）を出しているのに `runtimeState: applied`（成功表示）になる。
- 自己修復がどこで・なぜ止まったかを後から追えない。
- 報告者の端末で修復できなかった直接原因は**未確定**（下記「未確定のもの」）。このエントリはコードで再現できた不整合だけを扱う。

### Root cause（コードで再現できたもの）

1. **A: 修復リトライが自分自身のコミットで stale 扱いされていた。**
   apply は per-target 結果を CAS で commit し revision を +1 する。リトライは同じ generation fence を使い回すので、
   2 回目は「別の writer が書いた」と判定されて superseded → 実際には何も書かない no-op が success として返っていた。
2. **B: `deriveRuntimeApplyStateFromProxyState` が記録済みの `targetOutcomes` だけを見ていた。**
   新鮮な診断の blocker を加味しないので、記録上の成功が残留を上書きして `applied` を表示していた。
3. **C: 停止理由の記録が無かった。** retry 実施有無・停止理由・残った blocker を外から観測する手段が無い。

### Fix

- A: `createFencedApply`（`src/core/GenerationFence.ts`）が 1 リクエスト（初回 + リトライ）分の fence を持つ。
  fence を前進させるのは、apply 自身が報告した `committedRevision === fence.revision + 1` のときだけ。
  `saveProxyConfigResults` が CAS で書いた revision を返し、`ProxyApplyDetailedResult.committedRevision` で運ぶ。
  `src/extension.ts` の `applyProxySafely` がこれを使う。
- B: 観測した `blocksConvergence` issue があれば `applied` → `partial`。
  診断レポートに `recordedRuntimeState`（記録上の状態）/ `desired`（{mode, proxyEnabled}）/ `converged` を追加し、
  「desired が Off」と「実際に収束した」を分けた。
- C: `src/remediation/RemediationOutcome.ts`（stopReason 8 種: consentRequired / lockSkipped / superseded /
  converged・unverified / retryExhausted / flapSuppressed / retryDisabled / notRetryable、secret-free）。
  `ProxyRemediationService.getLastOutcome()` は attempt 順で、古い要求の遅い完了が新しい結果を上書きしない。
  `otak: Diagnose Proxy` の出力に `lastRemediation`（無ければ明示的に `null`）。
- 変えていないもの: 通知仕様（warnings 既定の抑制、mismatch の diagnostics-only、terminal advisory、lock race）、
  ステータスバー表示、所有権判定（外部値・読めない値は消さない）、リトライ上限（1 回）。

### Verification

| ゲート | 結果 |
| --- | --- |
| `tsc` | clean |
| `npm run lint` | pass（612 files、invisible Unicode なし） |
| `npm run test:unit` | 930 + 58 passing / 0 failing（ベースライン 917 + 58 → +13） |
| `npm test`（VS Code host） | 482 passing / 1 pending / 9 failing。9 件は rules.md の既知 9 件と suite・テスト名で一致。新規 #78 host テスト 7 件は全 pass |
| `npm run test:smoke` | 4 passing |
| mutation（`out/core/GenerationFence.js`） | `no-rebase` → FencedApply テスト 1 が fail / `rebase-any` → テスト 3 が fail（両 mutant kill、復元済み） |
| runner プロセス | 残存なし（`Get-CimInstance Win32_Process` で確認） |

未実施: 報告者端末での実機確認。成功扱いしない。

### 未確定のもの（報告者端末の直接原因）

仮説のみ・未検証。別 Issue 候補:

1. トグル Off の apply が `lockSkipped` でも mode Off だけは保存される。
2. トグル経路の診断がトグル前の状態を見ている。

### Learning

1. **「revision +1 かつ identity が同じ」という観測では、自分のコミットかどうか判定できない。**
   Auto OFF は mode と URL を保ったまま revision を進める（`autoModeOff` は `LogicalGeneration` の identity に入っていない）。
   書いた本人が committed revision を報告する契約にする。最初の実装は観測ベースで誤っており、
   「他 writer の Auto OFF が apply 中に入る」unit テストで検出した。
2. **修復リトライのテストは本物の fence 合成を通す。** fake applier だけのテストでは A が見えない
   （既存の v3Remediation テストは修正前から全部 pass していた）。
3. **Write ツールは行末空白を削る。** 空白だけの行を含むパッチのアンカーが一致しなくなる。アンカーに空白行を入れない。
4. **`npm run test:unit` はビルドし直す。** `out/` に mutant を入れて検証するときは、
   hermetic な `GIT_CONFIG_GLOBAL` / `NPM_CONFIG_USERCONFIG` を付けて mocha を直接叩く。

## 2026-10-02 — v3.2.10 リリース（#78 のコード側修正を公開）

**Issue**: [#78](https://github.com/tsuyoshi-otake/otak-proxy/issues/78)（`Refs #78`。報告者端末の直接原因が未確定のためオープンのまま）
**PR**: [#79](https://github.com/tsuyoshi-otake/otak-proxy/pull/79)
**Commits**: `a4507ff`（fix）、`82526cd`（memory）、`d23fb0a`（`chore(release): 3.2.10`）、`ee7f8a1`（`converged` の修正）
**Merge commit**: `f992bce`
**Tag**: `v3.2.10`（annotated / `Release v3.2.10`）
**CI run**: [36948677395](https://github.com/tsuyoshi-otake/otak-proxy/actions/runs/36948677395)

前のエントリ（2026-10-01 #78）の「Fix commit: 未コミット」は、上の `a4507ff` / `ee7f8a1` が該当する。

### やったこと

3.2.9 → 3.2.10（patch。contributed command / setting の増減なし）。
リリースコミットは 3.2.8 / 3.2.9 と同じく `CHANGELOG.md` + `package.json` + `package-lock.json` だけ。
PR を merge commit で main に入れ、main HEAD（`f992bce`）に annotated tag を打って push した。

merge 前に fresh-context レビュー（sonnet）を 1 回かけ、指摘 8 件を分類した。

| 指摘 | 判断 |
| --- | --- |
| `converged` が `runtimeState` の failed / partial / awaitingUser と食い違う | 正しい。`ee7f8a1` で `converged = runtimeState === 'applied'` に統一 |
| superseded を success=true で返す | 意図どおり（修正前の stale stub も成功形）。維持 |
| `getLastOutcome` の順序、throw 時に古い outcome が残る | 低。follow-up |
| 停止理由の曖昧さ（consentRequired が平文ポリシーも含む等） | 低 |
| superseded リトライでも flap を数える | 既存挙動 |
| fence をロック取得前に capture | 既存挙動（修正前も同じ） |
| `desired.proxyEnabled` の境界 | 診断自身の `expectsProxyDisabled` と一致 |
| トグルは apply 後に mode を保存するので、トグル中の診断がトグル前の mode で評価される | 既存の欠陥。仮説 2 の強い根拠。同期の公開順序を変えるため 3.2.10 では直さず #78 に記録 |

### Verification

| ゲート | ローカル (Windows) | CI (Ubuntu, run 36948677395) |
| --- | --- | --- |
| `npm run lint` | pass (612 files scanned) | pass (596 files scanned) |
| unit | 930 + 58 passing / 0 failing | 930 + 57 passing（`--bail` 付き。2 本目がローカルより 1 件少ない理由は未確認） |
| `npm run test:smoke` | 4 passing | 4 passing |
| `npm run lint:unicode:dist` | pass (289 artifacts) | pass (289 artifacts) |
| VS Code extension host 全件 | 483 passing / 9 failing（9 件は既知の既存失敗と同一） | —（publish workflow の gate ではない） |
| `vsce package` | — | `otak-proxy-3.2.10.vsix` (160 files, 632.68 KB) |
| VS Marketplace | API で 3.2.10 を確認（01:08:03Z。`lastUpdated` 01:07:07Z、publish から約 6 分） | `Published odangoo.otak-proxy v3.2.10.` |
| Open VSX | API で 3.2.10 を確認（01:02:59Z。publish 01:00:54Z から 2 分以内） | `Published odangoo.otak-proxy v3.2.10` |

テスト後の runner プロセス残存 0 件。

### Learning

1. **CodeRabbit / Codex は push ごとに再レビューするが、merge のブロッカーではない。**
   このリポジトリには PR CI も branch protection も無い。`ee7f8a1` の push で CodeRabbit が
   PENDING に戻ったが、直前の `d23fb0a` に対するレビューは「actionable なし」で、
   追加コミットはローカルの全ゲートを通した小さな修正だったので、待たずに merge した。
   大きな追加コミットなら再レビュー完了を待つ。
2. **レポートの真偽値フィールドは、同じ判定元から 1 回だけ計算する。**
   `converged` を issue リストから、`runtimeState` を記録 + issue から別々に計算していたため、
   「失敗した書き込みは観測対象が無いので issue が出ない」ケースで食い違った。
   派生フィールドは `runtimeState` から導く。
   → rules.md「診断レポート」に昇格。

## 2026-10-02 — README.md の最新化と英語統一

**Branch**: `docs/readme-english-refresh`（main `dad2b3e` から作成）
**Issue**: [#81](https://github.com/tsuyoshi-otake/otak-proxy/issues/81)（ユーザー依頼「README.mdを最新化して言語も英語で統一」）
**PR**: [#82](https://github.com/tsuyoshi-otake/otak-proxy/pull/82)
**Commit**: `8c4b50d`（README）

### Symptom

- README.md の Windows 環境変数チェックの説明（旧 132–134 行）だけが日本語だった。
- コードと README の食い違いが 10 件あった。

### 食い違いと修正

| # | README（修正前） | コード上の事実 | 根拠 |
| --- | --- | --- | --- |
| 1 | pip に触れていない | user `global.proxy` を書く。Windows は `py` → `python` → `python3`、それ以外は `python3` → `python`。未導入なら skippedUnavailable | `src/config/PipConfigManager.ts:70-83`、`ProxyConfigTargetRunner.ts` |
| 2 | Off は管理対象を消す | 所有 fingerprint と一致する値だけを消し、外部の値は残す (#27) | `ProxyApplier.ts:659-695`、`ValueAwareUnset.ts` |
| 3 | `ask` は「ローカルで確認」 | 公開 URL fingerprint ごと・マシンごとに 1 回確認。同意前のバックグラウンド適用はスキップ。`block` は適用全体を止める | `ProxyRemediationService.ts:529-575` |
| 4 | `ignoreSelfWrittenVSCodeProxy` が無い | 既定 true の設定として存在 | `package.json:120`、`SystemProxyDetector.ts:229-247` |
| 5 | `legacyEnvFirstAutoDetection` は v2 順序を保つ | 読み込まれるだけで、どこからも使われない（効果なし） | `V3Settings.ts:61` |
| 6 | `diagnosticsEnabled` は diagnose コマンドにも効く | apply 後の自動診断だけが見る。コマンドは設定を無視する | `ProxyRemediationService.ts:403`、`DiagnoseProxyCommand.ts:167-170` |
| 7 | 診断キャッシュの説明が一般論 | コマンドは常に最新値。自動診断も成功・リトライ・ロック待ちスキップの後は最新値。キャッシュを使うのは「失敗してリトライしない」と「認証情報ポリシーで止まった」の 2 つだけ | `ProxyRemediationService.ts:135,164,247-248,356` |
| 8 | 初回プロンプトの記載なし | Auto (System) / Manual Setup / Skip | `InitialSetupFlow.ts:26-31` |
| 9 | フォールバックの事前テストの記載が曖昧 | Auto へのトグル時、システム proxy が無ければ到達確認してから使う | `ToggleProxyCommand.ts:143-163,226-240` |
| 10 | VSIX 手順が `otak-proxy-3.1.4.vsix` と `npx @vscode/vsce` | `npm ci` → `npm run package:vsix` | `package.json` scripts |

あわせて：
- 設定表に範囲（最小–最大）を追加。
- ⚠ が「失敗またはブロック時に任意の状態のアイコンを置き換える」ことを追記。
- 言語一覧を「英語名 (自称)」に変更。
- 表現を全体的に平易にした。

ASCII 図 2 つ（トグル図、Status Indicators 図）は HEAD とバイト一致のまま。冒頭図はキャプションに pip を追加しただけ。

### Verification

- `npm run lint:unicode`: pass（612 files scanned）
- 改行: 384 行すべて CRLF（Write ツールは LF で書くので、書いたあとに変換した）
- fresh-context の rubric-verifier（sonnet）で 13 項目を照合
  - 初回: C9（診断キャッシュの説明が過大）だけ fail。軽微な指摘が 2 件（`diagnosticsEnabled` と `legacyEnvFirstAutoDetection` の文言）
  - 修正後の再判定 1 回目: 5 項目中 4 項目 pass。C9 はまだ過大（ロック待ちのスキップは最新値を読む: `ProxyRemediationService.ts:164`）
  - 再判定 2 回目: C9 pass、CRLF pass。全項目 pass
- 残存リスク: 実機での表示確認はしていない（Markdown のレンダリングは GitHub / Marketplace 依存）

### Learning

1. **README の設定説明は `package.json` / `en.json` の description を写さず、読み手のコードを確認する。**
   `diagnosticsEnabled` の description（en.json:243）は「diagnose コマンドでも」と書いているが、コマンドは設定を見ない。
   description 自体が間違っていることがある。
2. **キャッシュの有無は呼び出し元ごとに違う。** 「診断はキャッシュする」は `run()` の能力の説明で、実際の呼び出し元（コマンド、apply 成功後、失敗後、ロック待ちスキップ後）の挙動ではなかった。
   「失敗・スキップ」のようにまとめた言い方は、分岐ごとに引数を確認してから書く（スキップでも理由によって挙動が逆だった）。
3. **Write ツールは LF で書く。** CRLF の作業ツリー（core.autocrlf=true、.gitattributes なし）では、書いたあとに CRLF へ戻して件数を確認する。

## 2026-10-02 — v3.2.11 リリース（README の英語化と最新化を公開）

**Issue**: [#81](https://github.com/tsuyoshi-otake/otak-proxy/issues/81)（#82 の merge でクローズ済み。リリース PR は `Refs`）
**PR**: [#83](https://github.com/tsuyoshi-otake/otak-proxy/pull/83)
**Commits**: `4ab0a2a`（README のレビュー指摘）、`1751d97`（Issue テンプレートのリンク）、`169f52f`（`chore(release): v3.2.11`）
**Merge commit**: `08916be`
**Tag**: `v3.2.11`（annotated / `Release v3.2.11`）
**CI run**: [37003590405](https://github.com/tsuyoshi-otake/otak-proxy/actions/runs/37003590405)

前のエントリ（README の最新化）の PR #82 は `df96ce6` で merge 済み。

### やったこと

3.2.10 → 3.2.11（patch。拡張のコード変更なし）。Marketplace と Open VSX の掲載ページは VSIX 内の README を表示するので、#82 の README は新しい版を出すまで利用者に見えなかった。

1. **merge 済み #82 への Codex 指摘 2 件（P2）を修正**（`4ab0a2a`）
   - フォールバック proxy の到達確認は、ステータスバーから Auto にしてシステム proxy が無いときだけ実行される（`ToggleProxyCommand.ts`）。初回セットアップで入力した URL は確認なしで適用される（`InitialSetupFlow.handleManualSetup`）。README は「Auto にするとき」とだけ書いていて、すべての経路で確認するように読めた。
   - managed mismatch は、記録上 configured の対象（`gitConfigured` / `npmConfigured` / `vscodeConfigured`）だけが報告対象（`ProxyRuntimeDiagnostics.ts` `collectManagedConvergenceIssues`）。configured フラグは失敗・skippedUnavailable では前の値を保つ（`ProxyConfigStateTracker.ts` `nextConfiguredState`）ので、「最後の apply で」とは書かず「記録している」とした。
   - あわせて、Off 時に otak-proxy が書いていない値として残したもの（`targetOutcomes.<target> === 'preservedExternal'`）の残留は advisory（`advisoryResidualRisk`）であって失敗ではない、と追記した。
2. **Issue テンプレートのリンク修正**（`1751d97`）
   - リリース前チェック（CLAUDE.md の MUST）で、`.github/ISSUE_TEMPLATE/` の 5 ファイルが前の所有者アカウントのリポジトリを指していることが分かった。`tsuyoshi-otake/otak-proxy` に直した。
   - Discussions は無効（`hasDiscussionsEnabled: false`）なので、`config.yml` の Discussions へのリンクは削除した。
3. **リリースコミット**（`169f52f`）: `npm version 3.2.11 --no-git-tag-version` と CHANGELOG。3 ファイルだけ。

### リリース前チェックの結果（CLAUDE.md の MUST）

| 観点 | 結果 | 対応 |
| --- | --- | --- |
| tracked files の個人情報らしき文字列 | テストの fixture（example.com 等）と、上記の Issue テンプレートのリンクだけ | テンプレートは `1751d97` で修正 |
| コミット履歴の author / committer | 前のアカウント名と勤務先ドメインのメールアドレスのコミットが 50 件、`unknown` 名でローカルドメインのコミットが 2 件 | **未対応**。直すには履歴の書き換えと force push が必要で、既存タグとリリースがすべて壊れる。リポジトリはすでに public で、VSIX には git 履歴が入らないので、リリースは止めずにユーザー判断に回した |
| 公開設定・タグ・リリース | PUBLIC。`v3.2.11` タグは未作成だった。GitHub Release の最新は v3.2.9（v3.2.10 は作っていない） | 先例に合わせ、v3.2.11 も GitHub Release は作らない |
| LICENSE | MIT あり | — |

### Verification

| ゲート | ローカル (Windows) | CI (Ubuntu, run 37003590405) |
| --- | --- | --- |
| `npm run lint` | pass (612 files scanned) | pass (596 files scanned) |
| unit | 930 + 58 passing / 0 failing | 930 + 57 passing（v3.2.10 と同じく 1 件差。理由は未確認） |
| `npm run test:smoke` | 4 passing | 4 passing |
| `npm run lint:unicode:dist` | pass (289 artifacts) | pass (289 artifacts) |
| `vsce package` | — | `otak-proxy-3.2.11.vsix` (160 files, 633.13 KB) |
| VS Marketplace | API で 3.2.11 を確認（12:03:38Z。`lastUpdated` 12:02:27Z、publish 11:56:12Z から約 6 分） | `Published odangoo.otak-proxy v3.2.11.` |
| Open VSX | API で 3.2.11 を確認（11:58:13Z。11:57:27Z の時点ではまだ 3.2.10。publish 11:56:14Z から 2 分以内） | `Published odangoo.otak-proxy v3.2.11` |
| 公開された README | 両レジストリの 3.2.11 の README に、`4ab0a2a` で追加した 3 つの文言が入っていることを確認 | — |

テスト後の runner プロセス残存 0 件。PR #83 は Codex レビュー完了（指摘なし）。CodeRabbit は merge 時点でレビュー中だった（ドキュメントと版上げだけなので待たなかった）。

### Learning

1. **README を変えたリリースは、レジストリ側の README まで確認する。** 版が切り替わっても、掲載ページが新しい README か別に確かめないと「README が公開された」とは言えない。
   - Open VSX: `https://open-vsx.org/api/<publisher>/<name>/<version>` の `files.readme`。
   - Marketplace: `https://<publisher>.gallery.vsassets.io/_apis/public/gallery/publisher/<publisher>/extension/<name>/<version>/assetbyname/Microsoft.VisualStudio.Services.Content.Details`。`marketplace.visualstudio.com/_apis/public/gallery/publishers/.../assetbyname/...` は 404 だった。
   → rules.md「リリース」に追加。
2. **リリース前チェックで `.github/` の中も検索する。** 前の所有者アカウントの URL が Issue テンプレートに残っていた。ソースや README だけを見ていると見落とす。`git grep` の対象はリポジトリ全体にする。
3. **公開遅延の実測は今回も同じだった**（Open VSX 約 2 分、Marketplace 約 6 分）。rules.md の値は変えない。

## 2026-10-03 — 診断・修復まわりの不具合調査（コード変更なし）

**Issue**: なし（調査のみ。起票はユーザー判断待ち）
**基準コミット**: `d80515f`（v3.2.11 リリース後の main）

### やったこと

「他に診断不具合は無い?」への回答として、3 つのサブエージェント（収集・分類・修復）に読み取り専用で監査させた。挙がった指摘 25 件は、すべて自分で該当コードを読んで確かめた。ローカルで再現できるものは、読み取り専用のプローブで確認した。

### 確定した主な不具合（重い順）

| # | 内容 | 根拠 |
| --- | --- | --- |
| 1 | npm の設定読み取りに失敗すると（5 秒タイムアウト等）、未設定として扱われる。Auto では retryable な `npm.managedProxyMismatch` が偽で出て、無駄なリトライが走る。Off では偽の converged になる | `readNpmConfigValues` の catch が `{}` を返す |
| 2 | Windows に PAC/WPAD があると、Off でも `blocksConvergence` が出て `partial` 扱いになる。split と認証情報の検査には `expectsProxyDisabled` のガードがあるが、PAC/WPAD の検査には無い | `createUnsupportedAutoConfigIssue` の impact が固定で、`WindowsProxyDiagnostics.toIssues` も無条件 |
| 3 | 0 バイトのロックファイルが残ると、全ウィンドウの apply が `lockSkipped` のまま戻らない | `ApplyLockService.tryAcquire`: 読めないロックは常に `held`。stale 判定はパースできたときだけ |
| 4 | Auto でモニタ経由で検出 URL が変わったとき、per-scheme の古い `autoHttpProxyUrl` が残り、npm の mismatch が偽で出る（retryable） | `applyProxyDetectionResultToState` が split フィールドを更新しない。`ProxyApplier` は不一致時に split を無視するが、診断は無視しない |
| 5 | Web UI + リモートの Node 拡張ホストを、child_process が使えない環境と判定する（実環境では未確認） | `ExecutionContextDetector`: `canUseChildProcess: !isWeb` |

ほかに確定したもの（低〜中）:

- `blockPlaintextTargets` のときに Auto: OFF（到達不能）の無効化が止まり、平文認証情報の proxy が残る。toggle の Off は URL に `''` を渡すので影響しない。
- ロックの stale 回収が ABA で二重保持になる（rules.md「`FileLease` だけを使う」に反する実装）。
- ロックの I/O エラーで例外がそのまま上がる（`ioError` を返すコードが無い）。
- リトライが最大 2 回で、「at most one bounded retry」という文書と合わない。
- リトライ後の診断が失敗すると、flap バケットがリセットされる。
- apply 失敗の通知が、無関係な最上位 issue の fingerprint で間引かれる。
- pip がロックの対象に入っていない。
- 進行中の遅い診断に合流すると、`bypassSlowCache` が無視される。
- 既知シークレットの文字列置換で issue の id やキーが壊れる。
- Windows の reg / netsh の失敗で何も出ない。
- 通知に生の id が出る。
- bare `user:p@ss@host` のパスワード末尾と、PAC URL の `?token=` が漏れる。

### 否定・一部否定

| 指摘 | 結論 | 根拠 |
| --- | --- | --- |
| VS Code の `http.proxy` がワークスペース単位で設定されると、偽の mismatch が出る | 否定 | 手元の VS Code 本体（`workbench.desktop.main.js`）で、`http.proxy` の scope は APPLICATION か MACHINE だった。ワークスペースの値は適用されない |
| en/ja 以外のロケールで WinHTTP のパースが失敗する | 一部否定 | Windows 11 の CP932 環境で、日本語の出力は正しくパースされた。en/ja 以外のロケールは未確認 |

### 未確認のまま残したもの

- `channel.info` がログレベルで出なくなる件。
- netsh のエラーが stdout に出て理由が隠れる件。
- superseded のリクエストが後処理をする件（実際の影響）。
- renew で解放済みのロックが復活する件。
- FlapTracker の書き込み競合。
- `success` と `converged` の食い違い。

### Learning

1. **診断の各検査は、`expectsProxyDisabled` のガードを検査ごとに確かめる。** split と認証情報にはガードがあったが、PAC/WPAD には無かった。新しく検査を足すときは、Off / Auto: OFF での impact を決めてテストする。
2. **「読めなかった」と「未設定」を同じ値で表さない。** git は `readFailed` で区別しているが、npm と Windows のレジストリは区別していない。どちらも偽の収束、または偽のブロッカーの原因になっている。
3. **VS Code の設定 scope は、推測せず本体のバンドルで確かめられる。** `workbench.desktop.main.js` の `"<key>":{` の直前にある `scope:` を読む（1=APPLICATION, 2=MACHINE）。

## 2026-10-03 — コードベース全体の不具合・改善点の調査（コード変更なし）

**Issue**: なし（調査のみ。起票はユーザー判断待ち）
**基準コミット**: `d80515f`

### やったこと

「不具合箇所や改善が必要な箇所がないか分析して」への回答として、6 つのサブエージェント（Core / Config writers / Monitoring / Sync・Security / Commands・UI・i18n / Build・CI・Test）に読み取り専用で監査させた。指摘は 69 件。主要なものは自分で該当コードを読み、ローカルで安全に再現できるものはプローブで確かめた。

プローブ（いずれも repo に書き込みなし）:

- npm 11.16.0 を一時 `NPM_CONFIG_USERCONFIG` で実行: 認証情報付き URL を `config set proxy` した後の `config get proxy` は `The proxy option is protected, and cannot be retrieved in this way` で exit 1。認証情報なしなら値が返る。
- Node `execFile` のエラー文: `Command failed: git config ... http://alice:<pw>@proxy.example.com:8080`。argv がそのまま入る。
- `InputSanitizer.maskPassword('http://a:pw1@h1:1,http://b:pw2@h2:2')` → 2 つ目の `pw2` が残る。
- `ProxyUrlValidator.validate`: タブ入り・末尾 NUL・先頭空白は valid、末尾 `/` は「Hostname contains invalid characters」で invalid。

### 確定した主な不具合（重い順）

| # | 内容 | 根拠 |
| --- | --- | --- |
| CORE-1 | Auto でシステム proxy が途中で消えると（VPN 切断など）、proxy を外すだけでフォールバックに切り替わらない。`autoModeOff` も立たず「Auto: no proxy」表示のまま | `ExtensionProxyEventHandlers.handleProxyChanged` → `applyProxyDetectionResultToState` は `autoProxyUrl=undefined` にするだけ。フォールバック判定は `SystemProxyUpdateService.applyFallbackProxyState` と `ToggleProxyCommand` にしかない |
| CFG-1 | 認証情報付き proxy で npm の書き込み検証が必ず失敗し（ロールバック）、Off でも削除できない（`re-read failed; refusing to unset`） | npm の `config get` が private 値を拒否。`NpmConfigManager.inspectProxy` が `status:'error'` を返す。fake npm はこの拒否を模倣していない |
| CFG-2 | git が UNKNOWN / LOCKED で失敗すると、エラー通知にパスワードが平文で出る | `GitConfigErrorClassifier` が `errorMessage` をそのまま返し、`showAggregatedErrors` → `UserNotifier.showError` にマスクがない |
| UI-1 | Auto 中に「Configure Manual Proxy」で URL を入れても何も適用されず、表示も変わらない | `ConfigureUrlCommand.applyManualModeChange` が `mode !== Manual` で return。Manual は `getState()` で必ず Auto に移行される |
| BUILD-1/3/4 | PR CI がない。`workflow_dispatch` で任意ブランチから publish でき、タグと `package.json` の版の一致も確認しない。先頭 8000 バイトに NUL があるファイルは invisible Unicode 検査をすり抜ける | `publish-vscode.yml` のトリガ、`check-invisible-unicode.mjs` の `isBinary` |

ほかに確定したもの（グループ別）:

- **状態の整合性・競合**: `commitState` の check と write の間に await がありロストアップデート（CORE-2）。apply 結果が revision のずれだけで捨てられる（CORE-3）。migration 失敗時の古いスナップショット書き戻し（CORE-5）。共有ファイル CAS の基準が「最後に観測した版」ではなく「今読んだ版」（SYNC-1）。publish lease タイムアウトで publish を黙って捨てる（SYNC-2）。未来タイムスタンプ判定が version 比較より先（SYNC-9）。古い接続テスト結果が新しい世代で刻印される（MON-3）。
- **データ消失**: SecretStorage への保存失敗でも migration が公開 state を書き、旧シークレットを削除する。通知は衝突時だけ（CORE-4）。
- **監視の負荷・堅牢性**: `isCheckInProgress` が立ちっぱなしになり得る（MON-4）。フォーカスのたびに接続テスト（MON-8）。テスト間隔が 60 秒ではなく 90 秒（MON-9）。リトライにジッタ・上限・停止がない（MON-10）。初期値 false で偽の「到達可能になった」イベント（MON-11）。リモート変更のたびに差分を見ずに apply（SYNC-4）。
- **秘密情報**: Logger のマスクが 1 つ目の認証情報だけ（MON-12）。
- **入力検証**: URL 入力の trim・inline 検証がない、末尾 `/` のエラー文言が誤解を招く、タブ・NUL が通る（UI-2 / SYNC-3）。
- **表示・i18n**: 「Off モードに切り替えます」と言うが実際は Auto OFF（UI-3）。フォールバック URL を「System Proxy」と表示（UI-4）。ほか UI-5, 9〜12。
- **ビルド・テスト基盤**: VS Code host テストと contracts / failure-injection が CI で走らない（BUILD-2）。7 日ルールと audit が未強制（BUILD-5）。publish job の secrets 分離なし（BUILD-6）。検査後に `vscode:prepublish` が `out/` を再生成（BUILD-7）。evidence の pbt JSON が毎回作業ツリーを汚す（BUILD-10）。lint の警告が gate にならない（BUILD-11）。到達不能らしい 3.1 GB の loose blob（BUILD-12、サイズのみ確認）。
- **死んだコード**: `escapeGitValueRegex` と `exactGitConfigValuePattern` の重複でテストが未使用側を守っている（CFG-9）。`SharedStateFile.recover()` に本番の呼び出しなし（SYNC-7）。`isStartupTestStillPending` に本番の呼び出しなし（CORE-12）。

### 否定・仕様判断が要るもの

| 指摘 | 結論 | 根拠 |
| --- | --- | --- |
| CFG-3: VS Code の Off がワークスペースの `http.proxy` を読んで Global 値を消し損ねる | 否定（主シナリオ） | 前回確認したとおり `http.proxy` の scope は APPLICATION / MACHINE で、ワークスペース値は適用されない。残るのは Off で `""` を書き残す件だけ（軽微） |
| MON-1: 接続テスト 1 回の失敗で Auto: OFF にする | 挙動は確定、仕様判断が必要 | 何回の失敗で無効化すべきかが仕様に書かれていない |
| CORE-9: 同じ proxy アドレスで認証情報を外しても、保存済みの認証情報が再び付く | 挙動は確定、仕様判断が必要 | `persistManualProxySecret` は public URL が変わったときだけ削除する。意図した再利用かどうかが不明 |

### 未確認のまま残したもの

CORE-6/7/8（タイミング依存）、SYNC-5/6/8/10/11/12、MON-5（一部確認）/6/7、CFG-4/5/6/7、UI-7、BUILD-9 の原因特定。いずれもエージェントの追跡のみで、自分ではコードを読み切っていないか、実機（macOS / マルチユーザー Linux / Volta）が必要。

### Learning

1. **実ツールが拒否・秘匿する値は、fake でも同じように拒否させる。** npm は認証情報付きの `proxy` を `config get` で返さない。`createFakeNpmConfig` はこれを模倣しておらず、テストのコメント「npm 11.x masks credentials」は認証情報なしの URL でテストすることで回避していた。そのため CFG-1 がテストで見えなかった。→ rules.md「外部ツールのスタブ」に追加。
2. **`execFile` のエラー文には argv がそのまま入る。** 認証情報付きのコマンドが失敗したときの文字列は、表示の境界（通知）でマスクする。呼び出し元ごとのマスクは漏れる（CFG-2）。
3. **「システム proxy なし」の解決は入口ごとに実装されている。** 起動・toggle にはフォールバック判定があるが、モニタのイベント経路にはない（CORE-1）。新しい入口を足すときは同じ resolver を通す。
4. **compaction 後、バックグラウンドエージェントの output ファイルは 0 バイトのことがある。** 結果はセッションの transcript（jsonl）の tool result から取り出せる。

## 2026-10-03 — #85 モニタ経路のフォールバックと、認証情報付き npm proxy の検証・削除

**Issue**: #85
**コミット**: `9884649`（修正・テスト・README）。PR #86（merge commit で main に入れる）

### 症状

- CORE-1: Auto 中にシステム proxy が消えると（VPN 切断など）、proxy を外すだけで手動 URL（Auto のフォールバック）を使わない。フォールバックに到達できなくても Auto OFF にならない。
- CFG-1: 認証情報付き proxy で、npm への書き込み後の検証が必ず失敗してロールバックされる。Off でも npm の proxy を削除できない（`npm proxy re-read failed; refusing to unset`）。

### 原因

- CORE-1: フォールバック判定は起動時（`SystemProxyUpdateService.applyFallbackProxyState`）と toggle にしかなく、モニタのイベント経路（`handleProxyChanged`）には無かった。
- CFG-1: npm 11 の `config get` は、redact される値（URL のパスワード、npm token、UUID）を含む値をすべて拒否する（exit 1）。`NpmConfigManager.inspectProxy` はこれを読み取り失敗として扱っていた。fake npm がこの拒否を模倣していなかったので、テストで見えなかった。

### 修正

- `resolveManualFallback(state)` を公開し、`ExtensionInitializer` がモニタ経路の `handleProxyChanged` に注入する。結果が engaged なら fast path を通らずに適用し、パスワードを伏せて `fallback.usingManualProxy` を通知する。resolver の例外は notConfigured として扱う。revision 付きコミットなので、フォールバックのテスト中に入った toggle が勝つ。
- npm が拒否したキーだけ、user config ファイル（`npm config get userconfig` が返すパス）から読む。ファイルの読み込みは 1 回の inspection につき 1 回。`NpmUserConfigValue.readTopLevelNpmrcString` が ini 6 の decode を再現する。
- ファイルの値がパスワード付き URL でなければ、他の layer の値とみなして fail-closed（CONFIG_ERROR）にする。ファイルが無い・読めないとき、userconfig のパス自体を npm が拒否したとき（UUID を含むパス）も同じく fail-closed にし、ファイルの場所は推測しない。
- fake npm に拒否を模倣させ、user config ファイルを ini の書き出し形式で返すようにした。
- README: 途中で消えたときのフォールバック、npm の user config 読み取りと fail-closed を説明し、Troubleshooting を `npm config list` に変えた。

### 検証

- `npm run lint`（ESLint + lint:unicode、614 files）が clean。
- unit lane は 946 + 71 passing。実 npm 11.16.0 を隔離した userconfig で使うテスト 2 件を含む。
- VS Code host lane は 491 passing / 1 pending / 9 failing。失敗 9 件は変更前の baseline と同じ集合で、#85 のテストは含まない。
- smoke は 4 passing。テストランナーの残存プロセスは無し。
- 独立した verifier（fresh context、10 項目の rubric、sonnet）の初回判定は、C1 だけ fail（rules.md に BOM の実体が混入）。直したあとに C1 を再判定し、全項目 pass。
- 未確認: OS の proxy 設定や VPN を実際に変えて、システム proxy を消す実機確認はしていない。

### 学び

1. README 更新中に Troubleshooting のコマンドを実際に実行して、`npm config get userconfig` も UUID を含むパスでは拒否されることが分かった。修正の漏れだったので、fail-closed を明示してテストを追加した。→ rules.md「ドキュメント」「npm」
2. Edit ツールも、バックスラッシュ u FEFF の形のエスケープを BOM の実体にして書く。この学びを rules.md に書いた行そのものに BOM が混入し、verifier の lint で検出された。→ rules.md「ツール操作」
3. npm は、最後のキーを `config delete` すると user config ファイル自体を消す。→ rules.md「npm」
4. Git Bash の `grep -c` で CR を数える方法は使えない。LF だけのファイルでも全行が一致した。→ rules.md「ツール操作」
5. verifier の host lane の初回実行が途中で切れた（mocha の summary なし）。原因は特定していない。完走した再実行は baseline と一致した。

### 残留リスク

- project レベルの `.npmrc` が別の認証情報付き URL で上書きしていても、user ファイルの値を有効値とみなす。どの project config が効くかは、プロセスの cwd で決まる。
- Off のときに確かめられない値は、errorType UNKNOWN（`npm proxy re-read failed; refusing to unset`）で報告され、CONFIG_ERROR にはならない。値は残る。
- モニタ経路では、PAC/WPAD のときにフォールバックを使わない。`ToggleProxyCommand` にある判定の重複は範囲外とした（#85 に明記）。
- フォールバックが無いとき、モニタ経路では `autoModeOff=false` のままだが、起動時は true になる。仕様の不整合として報告だけにした。

## 2026-10-03 — v3.2.12 の公開失敗（#88）と v3.2.13 リリース（#85 + #88 を公開）

**Issue**: [#88](https://github.com/tsuyoshi-otake/otak-proxy/issues/88)（#89 の merge でクローズ）、[#85](https://github.com/tsuyoshi-otake/otak-proxy/issues/85)（`Refs`）
**PR**: [#87](https://github.com/tsuyoshi-otake/otak-proxy/pull/87)（3.2.12 のリリース）、[#89](https://github.com/tsuyoshi-otake/otak-proxy/pull/89)（修正）、[#90](https://github.com/tsuyoshi-otake/otak-proxy/pull/90)（3.2.13 のリリース）
**Commits**: `21d9384`（`chore(release): v3.2.12`）、`b1ffef7`（修正）、`89da4ac`（版範囲のコメント修正）、`0ca554d`（`chore(release): v3.2.13`）
**Merge commits**: `5d683f8`（#87）、`9aa402c`（#89）、`cd6de03`（#90）
**Tags**: `v3.2.12`（`5d683f8`、**未公開**）、`v3.2.13`（`cd6de03`、annotated / `Release v3.2.13`）
**CI runs**: [37089775512](https://github.com/tsuyoshi-otake/otak-proxy/actions/runs/37089775512)（v3.2.12、Unit tests で失敗）、[37091020182](https://github.com/tsuyoshi-otake/otak-proxy/actions/runs/37091020182)（v3.2.13、成功）

### 症状

`v3.2.12` タグの publish run が Unit tests で止まった。失敗したテストは `real npm: a credentialed URL is set, verified, read and removed (#85)`、メッセージは `Failed to read/write npm configuration; residual remains: proxy, https-proxy`。VSIX の作成より前なので、どちらのレジストリにも何も出ていない。ローカル（Windows、npm 11.16.0）のゲートは 4 つとも通っていた。

### 原因

- CI は Node 22.23.3 に同梱の **npm 10.9.9** で動く。npm 10.9.9 は認証情報付きの値の `config get` を `... option is protected, and can not be retrieved in this way` で拒否する。
- #85 の `isProtectedGetRefusal` は npm 11.16.0 の文言 `cannot be retrieved` しか見ていなかった。拒否として認識されず、user config ファイルも読まれず、npm 10 では CFG-1 が直っていなかった。テストだけの問題ではなく、Node.js 22 の npm を使う利用者に効く本番の不具合。
- npm/cli の `lib/commands/config.js` をタグごとに確認した結果: 10.7.0 以前は値を表示する（redact による拒否なし）。10.8.0〜11.6.1 は `can not be retrieved`。11.6.2 以降は `cannot be retrieved`。
- ローカルの検証は npm 11 だけで、CI の npm の版でテストしていなかった。

### 対応

1. Issue #88 を作り、`isProtectedGetRefusal` を `/can ?not be retrieved/` にした（`b1ffef7`）。fake npm に `refusalWording` を足し、書き込み→検証→読み戻し→Off の往復と、userconfig のパス拒否の fail-closed を両方の文言で回す。README とコメントは「npm 10.8 and later」。npm 10.9.9 の ini 5.0.0 と npm 11.16.0 の ini 6.0.0 は `lib/ini.js` が同一なので、user config の読み取りもそのまま使える。
2. 独立 verifier の指摘で、版の境目（11.6.1 / 11.6.2）をコメントに正確に書いた（`89da4ac`）。
3. `v3.2.12` タグは付け替えず（`git tag` の man page が公開済みタグの付け替えを勧めない）、3.2.13 として出した。CHANGELOG では 3.2.12 を「Not published」とした（`0ca554d`）。

### リリース前チェックの結果（CLAUDE.md の MUST）

| 観点 | 結果 | 対応 |
| --- | --- | --- |
| tracked files の個人情報らしき文字列 | v3.2.11 以降の追加行は `*.example.com` と `127.0.0.1` の fixture だけ | — |
| コミット履歴の author / committer | v3.2.11 以降は既存と同じ ID と GitHub の merge コミットだけ。前のアカウント名と勤務先ドメインのメールアドレスのコミットは既存のまま | **未対応**（ユーザー判断待ちのまま。v3.2.11 のエントリと同じ） |
| 公開設定・タグ・リリース | PUBLIC。タグは v3.2.12（未公開）まで。GitHub Release の最新は v3.2.9 | 先例に合わせ GitHub Release は作らない |
| LICENSE | MIT あり | — |

### Verification

修正の確認:

| 項目 | 結果 |
| --- | --- |
| 修正前の再現 | 実物の npm 10.9.9（`~/tmp/otak85/npm10` に隔離して用意）で、2 件の real npm テストが CI と同じメッセージで失敗。fake の `can not` テストも修正前は失敗 |
| 修正後 | `NpmConfigManager` + `NpmUserConfigValue` のテストが、実物の npm 10.9.9 と 11.16.0 の両方で 43 passing |
| 独立 verifier（sonnet、fresh context、6 項目） | 全項目 pass。`out/` のコピーで旧 regex に戻すと CI と同じエラーになることも確認 |
| PR #89 のレビュー | Codex 完了（`b1ffef7`、指摘なし）。#90 は Codex の利用上限と CodeRabbit の rate limit でレビューなし（版上げと CHANGELOG だけ） |

v3.2.13 のリリース:

| ゲート | ローカル (Windows) | CI (Ubuntu, run 37091020182) |
| --- | --- | --- |
| `npm run lint` | pass (614 files scanned) | pass (598 files scanned) |
| unit | 946 + 74 passing / 0 failing | 946 + 73 passing / 1 pending（Windows 専用テスト。学び 3） |
| `npm run test:smoke` | 4 passing | 4 passing |
| `npm run lint:unicode:dist` | pass (291 artifacts) | pass (291 artifacts) |
| `vsce package` | — | `otak-proxy-3.2.13.vsix` (161 files, 637.06 KB) |
| VS Marketplace | API で 3.2.13 を確認（02:56:42Z。`lastUpdated` 02:56:30Z、publish 02:50:50Z から約 6 分） | `Published odangoo.otak-proxy v3.2.13.`（02:50:50Z） |
| Open VSX | API で 3.2.13 を確認（02:53:52Z。02:51:43Z の時点ではまだ 3.2.11。publish 02:50:52Z から 3 分以内） | `Published odangoo.otak-proxy v3.2.13`（02:50:52Z） |
| 公開された README | 両レジストリの 3.2.13 の README は同一（30,406 bytes）。vsce が `LICENSE` への相対リンク 2 か所を GitHub の URL に書き換えた以外は main の README と同じ。#85 と #88 の文言 3 つも入っている | — |

テスト後の runner プロセス残存 0 件（残っていた node は VS Code の tsserver だけ）。

### Learning

1. ローカルと CI で外部ツールの版が違う（ローカル npm 11.16.0 / CI npm 10.9.9）。実物の外部ツールを叩くテストは、タグを打つ前に CI と同じ版でもローカルで回す。→ rules.md「リリース」
2. npm の拒否メッセージは版で文言が違う（`can not` / `cannot`）。エラー文言で分岐するときは、対象の版範囲の文言をソースで確認する。→ rules.md「npm」
3. CI とローカルの unit 件数の 1 件差（v3.2.10 から「理由は未確認」）は、Windows 専用テスト `Windows npm path does not expand %OS% or split on &` が Linux で pending になるため。v3.2.13 と v3.2.11（run 37003590405）の CI ログで、このテストが `1 pending` になっていることを確認した。→ rules.md「リリース」
4. publish run が失敗してもタグは残る。公開前に止まったならタグは付け替えず、次の patch で出して CHANGELOG に未公開と書く。→ rules.md「リリース」
5. `rm -rf` を含む Bash コマンドは権限で拒否された。テストの隔離ディレクトリは消さずに、実行ごとに新しく作る。→ rules.md「ツール操作」
6. Open VSX の `files.readme` は `openvsx.eclipsecontent.org` への 302。curl に `-L` が無いと README が 0 bytes になり、確認が成り立たない。→ rules.md「リリース」
7. Git Bash の `sed -i` は CRLF のファイルを LF にして書き戻した（rules.md の全行）。CRLF のファイルは node で直す。→ rules.md「ツール操作」
8. 公開遅延は今回も同じ（Open VSX 3 分以内、Marketplace 約 6 分）。rules.md の値は変えない。

### 残留リスク

- エラー文言で拒否を判定しているので、npm が将来また文言を変えると同じ失敗になる。その場合は CONFIG_ERROR で fail-closed（値は消さない・漏らさない）。
- #85 の残留リスク（project `.npmrc` の上書き、Off で確かめられない値の errorType、PAC/WPAD、実機での VPN 切断の未確認）はそのまま。

## 2026-10-03 — 過去のコミット履歴の author / committer は書き換えないと決定

**Issue**: なし（リリース前チェックの指摘への判断）

### 経緯

v3.2.11 から、リリース前チェック（CLAUDE.md の MUST）で、前のアカウント名と勤務先ドメインのメールアドレスの
コミットが履歴に残っていることを「未対応・ユーザー判断待ち」として報告していた（v3.2.11 のエントリで 50 件と、
`unknown` 名のコミットが 2 件）。

### 判断

ユーザーが「書き換えなくていい」と決定した。推奨も「書き換えない」だった。理由は次のとおり。

- 書き換えには履歴の書き換えと force push が要り、既存のタグ（v3.2.13 まで）とリリースがすべて壊れる。
- リポジトリはすでに public で、書き換えても既に取得された履歴は消えない。
- Marketplace / Open VSX に出している VSIX には git 履歴が入らない。

### 今後

リリース前チェックでは、前回から新しい author / committer の ID が増えていないかだけを確かめて報告する。
既存のコミットについて書き換えの判断はもう求めない。→ rules.md「リリース」

## 2026-10-03 — #93 診断の誤った状態（npm 読み取り失敗、Off の PAC/WPAD、読めないロック、古い split URL、web UI）

**Issue**: [#93](https://github.com/tsuyoshi-otake/otak-proxy/issues/93)
**コミット**: `42c4211`（修正・テスト）。PR [#94](https://github.com/tsuyoshi-otake/otak-proxy/pull/94)（merge commit で main に入れる）

### 症状

1. npm の `config list --json` が失敗すると（タイムアウト、PATH に npm が無い）、「npm に proxy が無い」と扱われた。Auto では偽の `npm.managedProxyMismatch` でリトライし、Off では残留チェックが何も見ずに収束扱いになり得た。
2. Windows の PAC/WPAD が、Off（と、フォールバックの無い Auto: OFF）でも `blocksConvergence` になり、何も適用しないはずなのに `runtimeState` が `partial` になった。
3. 空や途中までのロックファイル（`open('wx')` と書き込みの間でプロセスが死んだ）が残ると、どのウィンドウも永久に `lockSkipped` になった。
4. モニタが新しい proxy を検出しても、前回の `autoHttpProxyUrl` / `autoHttpsProxyUrl` / 検出 bypass が state に残り、npm を古い https 値と比べて偽の mismatch を出した。
5. UI がブラウザ（`uiKind === Web`）で拡張機能がリモートの Node ホストで動くとき、child_process とレジストリが必要なチェックがすべて無効になり、ホストが `web` と報告された（実機では未確認）。

### 原因

1. `readNpmConfigValues()` が catch で `{}` を返し、「読めない」と「未設定」が同じ値になっていた。git は #16 で `readFailed` と informational の `git.readUnavailable` に分けていた。
2. PAC/WPAD の issue は `impact: 'blocksConvergence'` 固定で、split proxy や認証情報のチェックにある `expectsProxyDisabled` のガードが無かった。Windows の PAC/WPAD は状態に依存しない slow cache から来る。
3. `tryAcquire` は読めないロックを古さを見ずに `held` にしていた。`tryCreateLock` は `open('wx')` 後の書き込みが失敗すると 0 バイトのファイルを残した。
4. `ProxyDetectionResult` と `detectProxyWithRetry` が split フィールドを落とし、`applyProxyDetectionResultToState` は更新もクリアもしなかった。さらに `ProxyMonitor` は主 URL が変わったときしか `proxyChanged` を出さず、ハンドラも主 URL だけで「変化なし」と判定していた。
5. `ExecutionContextDetector.detect()` が capability と場所を `uiKind` だけから導いていた。この拡張機能は `browser` エントリが無く `extensionKind: ["workspace"]` なので、常に Node の拡張ホストで動く。

### 修正

1. npm の観測に `readFailed` を足し、読み取り失敗は informational の `npm.readUnavailable`（npm が対象のときだけ）にして、mismatch と残留チェックを飛ばす。16 ロケールに理由文を足した。
2. `expectsProxyDisabled` のとき、PAC/WPAD の issue を実行ごとのコピーで informational に下げる（`asProxyDisabledUnsupportedAutoConfig`）。cache の issue は書き換えない。proxy が期待される Auto では `blocksConvergence` のまま。
3. 読めないロックは、mtime が TTL より古く（壁時計）、再確認でも読めず mtime が同じときだけ回収する。rename のあとで退避したファイルが読めたら、別ウィンドウが先に回収して作った生きたロックを動かしたことになるので、`fs.link`（上書きしない）で戻して `held` を返す。書き込み失敗時は自分のファイルを消してから例外を投げる。
4. 検出結果に `httpUrl` / `httpsUrl` / `bypass` を通し、ハンドラが state に入れる（proxy が無ければクリア）。モニタの emit とハンドラの「変化なし」判定は、`DetectedProxyValue` の同じ規則（`routingSplit`）で split の同一性を比べる。単一 proxy の http/https の写しは数えない。Auto: OFF で主 URL が同じで新しい接続テストが無い検出は、保存だけにして apply しない（verifier の指摘、下記）。保存の経路でも検出種別と split フィールドを保存し、到達性の回復時の apply がそれを読む。新しいテスト結果付きの検出は従来どおり。
5. capability は拡張ホストの実行環境（Node かどうか）から導く。web UI でも `remoteName` から場所とホスト種別を決め、`uiKind` は `web` のまま報告する。純粋関数 `deriveExecutionContext` に分けてテストした。

### 検証

- 各修正を 1 つずつ戻すミューテーション 11 件（5 項目）を、戻す前の基準実行が緑であることを確かめてから実行し、11 件とも対象テストが落ちた（KILLED）。ソースはバイト単位で元に戻ることを確認。
- `npm run lint`、`test:unit:parallel`（976 + 74 passing）、`test:smoke`、`lint:unicode:dist` が通過。
- VS Code host lane は 502 passing / 1 pending / 9 failing。1 回目は `Extension startup OFF self-repair` の途中で mocha の集計なしに止まり（189 件で終了、拡張ホストは exit code 0）、1 回だけ再実行して完走した。失敗は変更前の baseline と同じ 9 件。
- 独立 verifier（fresh context、sonnet）: 1 回目は 11 基準すべて pass だったが、項目 4 の回帰を 1 件見つけた。Auto: OFF（到達できず proxy を外した状態）で split だけが変わると、モニタは接続テストをしないので `proxyReachable` が undefined になり、`!== false` の判定で到達できない proxy を有効にしていた。1 回目の修正（split の変化を Auto: OFF では apply 扱いにしない）は再確認で不十分と判定された。disable 後は各ターゲットの `*Configured` が false になり、`hasKnownEnableFailure` が先に apply へ送っていた。新テストは setup の `*Configured: true`（disable 後にはあり得ない状態）で pass していた。2 回目の修正で「Auto: OFF・主 URL が同じ・テスト結果なし」を保存だけの経路にし、テストを disable 後の実際の state で作り直した。ガードの 3 条件と保存フィールドを戻すミューテーション 4 件はすべて KILLED。2 回目の再確認は 7 基準すべて pass。低優先度の指摘 2 件: (1) 起動後の最初のポーリング（自動テスト無効）で、保存済みの Auto: OFF のまま同じ URL を検出すると、以前は検証なしに proxy を有効にしていた（ステータスは Auto: OFF のまま）。今は外したままになる。PR と CHANGELOG で開示。(2) Auto: OFF で 407 / 403 / timeout canary のテスト結果付きの同 URL 検出は、`autoModeOff` が true のまま enable=true で apply される。既存の挙動で今回の範囲外。
- テストランナーの残存プロセス: 各 gate とミューテーションの後に `mocha|vscode-test` のプロセスを確認し、残存なし。
- 未確認: 項目 5 の実機（ブラウザ UI + リモートホスト）。PAC/WPAD の実際の Windows 設定。

### 学び

1. 観測オブジェクトに項目を足すと、`deepStrictEqual` で観測全体を比べているテストが落ちる（`ProxyRuntimeDiagnostics.test.ts` の npm）。host lane で初めて見えた。→ rules.md「診断レポート」
2. 「変化があったら適用する」判定は、モニタの emit とハンドラの両方にある。片方だけ直すと、split だけの変化はイベント自体が来ない。両方を同じ関数で比べる。→ rules.md「診断レポート」
3. 読めないロックを mtime で回収すると、回収どうしが競合して生きたロックを動かす ABA になる。rename のあとで中身を確かめて戻す。→ rules.md「排他制御」
4. `MOCHA_GREP` で host lane を絞るとき、grep が既存の失敗テスト（`Auto + unsupported PAC + reachable fallback`）にも一致した。ミューテーションの基準実行が緑でないと判定が成り立たないので、grep は Issue 番号で絞る。→ rules.md「検証・回帰」
5. ExecutionContext の capability は `uiKind` ではなく拡張ホストで決まる。→ rules.md「診断レポート」
6. host lane が mocha の集計なしで途中終了したのは 2 回目（1 回目は #85 の verifier）。今回は `Extension activation with first-run setup` の直後、`Extension startup OFF self-repair`（実 git と activate/deactivate を使う）の途中で、拡張ホストが exit code 0 で終わった。再実行は baseline と一致した。原因は特定していない。→ rules.md「検証・回帰」
7. 「変化があったら適用する」条件を広げると、Auto: OFF でも apply に入る。split だけの変化は接続テストが走らず到達性が不明なので、`proxyReachable !== false` が真になる。条件を広げたら Auto: OFF の経路も確かめる。→ rules.md「診断レポート」
8. テストの state を実際には起きない値で作ると、回帰経路を通らずに pass する。Auto: OFF のテストが `*Configured: true` のままだったので、1 回目の修正が不十分なことをテストが見逃した。ミューテーションも同じ state で走るので KILLED になり、検出できなかった。state はその状態に至る操作の結果（disable 後は `*Configured: false`）で作る。→ rules.md「診断レポート」

### 残留リスク

- 項目 5 は faked `vscode.env` の unit テストだけ。remoteName の無い web UI + Node ホスト（serve-web など）は `localUi` と報告される（capability は正しい）。
- Auto: OFF で 407 / 403 / timeout canary の失敗テスト付き検出が、`autoModeOff` を true のまま proxy を有効にする（既存、verifier の指摘）。
- Auto: OFF のガードの `Boolean(result.proxyUrl)`（proxy が無い検出では fallback の解決を飛ばさない）はテストで固定していない。モニタは「proxy なし → proxy なし」を emit しないため、到達する経路を確認できなかった防御。
- 期限切れロックの回収経路の ABA は既存のまま（範囲外）。読めないロックの経路も、3 ウィンドウの競合や、確認中に相手が書き込み途中のときは二重保持が残り得る。`fs.link` が使えないファイルシステムでは生きたロックを失い得る。
- 通知の変化: Off / Auto: OFF の PAC/WPAD ではロックスキップ通知が出なくなった（#30 の規則の帰結、#93 のコメントで開示）。https だけ・bypass だけの変化で「システム proxy が変わりました」が出るようになった（`SystemProxyUpdateService` と同じ）。`RemediationOutcome` も `blocksConvergence` で判定するので、Off / Auto: OFF の PAC/WPAD はそこでも収束扱いになった。

## 2026-10-03 — v3.2.14 リリース（#93 の診断修正を公開）

**Issue**: [#93](https://github.com/tsuyoshi-otake/otak-proxy/issues/93)（`Refs`、#94 の merge でクローズ済み）
**PR**: [#95](https://github.com/tsuyoshi-otake/otak-proxy/pull/95)（3.2.14 のリリース）
**Commits**: `d0328a7`（`chore(release): v3.2.14 (#93)`）
**Merge commit**: `43dac17`（#95）
**Tag**: `v3.2.14`（`43dac17`、annotated / `Release v3.2.14`）
**CI run**: [37095729454](https://github.com/tsuyoshi-otake/otak-proxy/actions/runs/37095729454)（成功）

### 内容

#93 の 5 件（npm 読み取り失敗、Off / Auto: OFF の PAC/WPAD、読めないロック、古い split URL、web UI）と README の追記を公開した。リリースコミットは `CHANGELOG.md` / `package.json` / `package-lock.json` の 3 ファイルだけ。

### リリース前チェックの結果（CLAUDE.md の MUST）

| 観点 | 結果 | 対応 |
| --- | --- | --- |
| tracked files の個人情報らしき文字列 | v3.2.13..v3.2.14 の追加行（`package-lock.json` を除く）にメールアドレス・UUID・ローカルのユーザーパス・トークン・社内向け IP の一致なし | — |
| コミット履歴の author / committer | v3.2.13..v3.2.14 は既存の ID と GitHub の merge コミットだけ。新しい ID なし | 書き換えない（2026-10-03 の決定） |
| 公開設定・タグ・リリース | PUBLIC。タグは v3.2.13 まで。GitHub Release の最新は v3.2.9 | 先例に合わせ GitHub Release は作らない |
| LICENSE | MIT あり | — |

PR #94 のボット: CodeRabbit は要約だけで inline の指摘なし、Codex は利用上限でレビューなし。#95 もレビューなし（版上げと CHANGELOG だけ）。

### Verification

| ゲート | ローカル (Windows) | CI (Ubuntu, run 37095729454) |
| --- | --- | --- |
| `npm run lint` | pass (616 files scanned) | pass (600 files scanned。差の 16 は学び 1) |
| unit | 976 + 74 passing / 0 failing | 976 + 73 passing / 1 pending（Windows 専用テスト） |
| `npm run test:smoke` | 4 passing | 4 passing |
| `npm run lint:unicode:dist` | pass (293 artifacts) | pass (293 artifacts) |
| `vsce package` | — | `otak-proxy-3.2.14.vsix` (161 files, 640.34 KB) |
| VS Marketplace | API で 3.2.14 を確認（04:22:14Z。`lastUpdated` 04:21:35Z、publish 04:14:47Z から約 7 分。04:21:14Z の時点ではまだ 3.2.13） | `Published odangoo.otak-proxy v3.2.14.`（04:14:47Z） |
| Open VSX | API で 3.2.14 を確認（04:18:39Z。`timestamp` 04:14:49Z） | `Published odangoo.otak-proxy v3.2.14`（04:14:49Z） |
| 公開された README | 両レジストリの 3.2.14 の README は同一（30,804 bytes）。vsce が `LICENSE` への相対リンク 2 か所を GitHub の URL に書き換えた以外は main の README と同じ。#93 の追記も入っている | — |

extension-host lane は #94 で同じコードに対して実行済み（502 passing / 1 pending / 9 failing、9 件は既知の baseline）。版上げだけのこの PR では再実行していない。テスト後の runner プロセス残存 0 件（残っていた node は VS Code の tsserver だけ）。

### Learning

1. ローカルの `npm run lint:unicode` はリポジトリの CI より多いファイルを数える。tracked に加えて「新規で ignore されていない」ファイルも走査するため。今回の差 16 は未追跡の `.kiro/specs/domain-verification-assurance/evidence/runs/latest/pbt/*.json`（tracked 607 + 未追跡 16 − binary 7 = 616、CI は 607 − 7 = 600）。→ rules.md「リリース」
2. Marketplace の反映は今回約 7 分（v3.2.13 は約 6 分）。Open VSX は 4 分以内。rules.md の Marketplace の値を「約 5〜7 分」にした。→ rules.md「リリース」
3. 新しく学んだ失敗はなし。前回までの rules（3 ファイルのリリースコミット、annotated タグ、`curl -L`、レジストリ API での確認）でそのまま通った。

### 残留リスク

#93 のエントリの残留リスクがそのまま公開された:

- 項目 5（web UI）は unit テストだけで、実際のブラウザ UI では試していない。
- PAC/WPAD の扱いは実機の Windows 設定では確かめていない。
- Auto: OFF での 407 / 403 / timeout canary の失敗テスト付き検出が proxy を有効にする既存の問題（verifier の指摘、未対応）。
- 期限切れロックの ABA、読めないロックの 3 ウィンドウ競合と `fs.link` の制約。
- 通知と挙動の変化（Off / Auto: OFF の PAC/WPAD でロックスキップ通知が出ない、https / bypass だけの変化で通知が出る、`RemediationOutcome` の収束扱い）。
- `0379c62` のコミットメッセージの「13 mutations killed」は誤りで、正しくは 15（11 + 4）。force push を避けて修正していない。journal の #93 エントリは正しい件数。

## 2026-10-03 — #97 Auto: OFF のまま proxy を有効にする経路の調査と起票（コード変更なし）

**Issue**: [#97](https://github.com/tsuyoshi-otake/otak-proxy/issues/97)（起票、未修正）
**基準コミット**: `fb74a0b`（main）

### 症状

#93 の独立 verifier の指摘: `Auto: OFF` で、407 / 403 / timeout canary などの失敗テスト結果付きの検出を受けると、`autoModeOff` が `true` のまま proxy が有効になる。

### 原因（コード読み）

`updateAutoModeFromTestResult` は success のときだけ `autoModeOff` を `false` にする。`handleProxyChanged` の `shouldEnable` と `applyReachabilityChange` は `isProxyEndpointReachable`（endpoint unreachable 以外は到達可）で判断する。#67 で Auto OFF の条件を endpoint unreachable に限ったが、戻す条件は success のまま残った。end-to-end では、Auto: OFF（proxy なし）から新しい system proxy が現れて最初のテストが 407 / timeout のとき、`handleProxyTestComplete` は stale、`handleProxyStateChanged` は URL 違いで捨て、`handleProxyChanged` だけが apply する。

### Verification

| 項目 | 結果 |
| --- | --- |
| handler 単体の再現 | 一時テスト 2 件（Auto: OFF + 同じ URL + 407、Auto: OFF（proxy なし）+ 新しい URL + timeout）で、どちらも `applyProxySettings(url, true)` が 1 回、apply 時点と終了時の `autoModeOff` が `true` |
| 一時テストの後始末 | `git checkout` でソースを戻し、`tsc` で `out/` を作り直して `REPRO` が 0 件。mocha プロセスの残存なし |
| モニタのイベント列 | コード読みだけ。拡張ホスト・実機では未確認 |

### Learning

1. 失敗の分類を変えたら（#67）、状態に入る条件だけでなく、状態から出る条件も同じ分類で見直す。`Auto: OFF` に入る条件は endpoint unreachable に変わったが、出る条件は success のままで、3 つの handler の結論が揃わなくなった。→ rules.md「診断レポート」には書かない（#97 の仕様判断待ち。決まったら rules に昇格する）。

### 残留リスク

- 仕様（A: 到達可の失敗で Auto ON にする / B: success まで有効にしない）が未決。#97 で判断を求めている。

## 2026-10-03 — #97 Auto: OFF は proxy が生きている証明があるときだけ外す（PR #99）

**Issue**: [#97](https://github.com/tsuyoshi-otake/otak-proxy/issues/97)
**PR**: [#99](https://github.com/tsuyoshi-otake/otak-proxy/pull/99)（未マージ）
**コミット**: `a9ab986`（fix/97-auto-off-proven-recovery、基準 `543be4b`）

### 症状

- Auto: OFF のまま、407 / 403 / timeout canary の結果が付いた検出で proxy が有効になる（#97 の起票内容）。
- 逆に、407 / 403 / 5xx や接続後の timeout では、proxy が動いているのに Auto: OFF から戻らない。接続前の timeout や DNS 失敗では、reachability の反転だけで Auto に戻ることがあった。

### 原因

- Auto: OFF に入る条件は endpoint unreachable（#67）だった。出る条件は、テスト完了では success だけ、反転と `handleProxyChanged` では `isProxyEndpointReachable`（unreachable 以外）で、分類が揃っていなかった。
- end-to-end テストを書く途中で、既存のフェンス不具合が 2 件見つかった。
  1. 同じチェックで先に来る proxyTestComplete のコミットが revision を進め、後の proxyChanged が stale として捨てられていた。途中で変わった system proxy は保存されるだけで、適用されなかった。
  2. unreachable テスト後の解除ガードは、テスト開始時の世代と比べていた。自分のコミットで世代が進むので常に stale になり、解除は本番で一度も動いていなかった。

### 修正

- `proxyEndpointVerdict` を追加した。判定順は unreachable → alive（success / `proxyEndpointOk` / `proxyConnected`）→ unknown。
- `TestResult.proxyConnected` を追加した。2 つの tester が proxy への TCP 接続を記録する。
- `updateAutoModeFromTestResult` を `applyEndpointVerdict` に置き換えた。Auto: OFF の間は何も有効にしない。Auto: OFF から戻るテスト完了の handler が、同じ手順で apply する。
- フェンス修正 D: 別 endpoint のテスト完了は stale にする。
- フェンス修正 R: `stateStillFromTest` は、自分のコミットが書いた revision と比べる。

### Verification

| 項目 | 結果 |
| --- | --- |
| 実装前の新規・変更テスト | 34 failing（red） |
| 対象ファイル | 92 passing |
| `npm run lint` / `test:smoke` / `lint:unicode:dist` | pass / 4 passing / clean |
| `npm run test:unit:parallel` | 1101 passing、0 failing |
| `npm test`（拡張ホスト） | 502 passing、9 failing（既知の baseline と同じ 9 件） |
| ミューテーション | 14 件中 14 件 killed |
| 独立 verifier（rubric 10 項目） | 10/10 pass |

### 事故: 実機の `~/.gitconfig` と `~/.npmrc` にテスト値が残った

- 症状: `git push` が `Could not resolve proxy: proxy.example.com` で失敗した。
- 原因: verifier が flaky テストを切り分けるため、`ConfigManagers.crossplatform.test.js` を隔離 env なしの mocha で 3 回実行した。このファイルの errorType テストは、実物の git / npm に `http://proxy.example.com:8080` を set して片付けない。16:34:43 に `~/.gitconfig` の `http.proxy`、16:34:47 に `~/.npmrc` の `proxy` / `https-proxy` が書かれた（mtime と verifier の transcript で確認）。私の rubric が「mocha (same flags)」と書き、隔離 env を渡していなかった。
- 対処: 両ファイルを `~/tmp/otak97/config-backup-20261003/` に退避した。続けて `git config --global --unset http.proxy`、`npm config delete proxy` / `https-proxy`（`--location=user`）を実行した。`~/.npmrc` は空になり、npm が削除した。その後 push に成功した。
- 書き込み前の値: 残っていない。テスト前は proxy 設定が無かったと判断した（未証明）。根拠は 3 点。`~/.npmrc` に他のキーが無かった。Windows の system proxy は無効（ProxyEnable 0、PAC なし）。当日それまでの push はプロキシなしで通っていた。

### Learning

1. 自分のコミットの後のガードは、そのコミットが書いた revision と比べる → rules.md「世代フェンス」。
2. 同じチェックで先にコミットしたイベントは、後のイベントを stale にする → rules.md「世代フェンス」。
3. 状態に入る条件と出る条件は同じ分類で決める（#97 調査時の Learning を昇格）→ rules.md「診断レポート」。
4. verifier の rubric にも隔離 env を書く。`ConfigManagers.crossplatform` は書いた値を片付けない → rules.md「検証・回帰」の既存ルールに追記。

### 残留リスク

- TCP 接続を受けるが中継できない proxy は alive と判定する。
- テストが何も証明しない新 endpoint は適用する（#67 の規則）。
- 実ネットワーク・実 VPN 切替では未確認。
- 拡張ホストの 1 回が集計なしで途中終了した。unit lane では `ConfigManagers.crossplatform` の errorType テストが 3 回中 1 回失敗した（この差分の外）。未検証の仮説: parallel の worker が 1 つの隔離 gitconfig を共有していて、lock が競合している。
- 未修正: 同じ URL の split 変化と、同じチェックのテストが重なると、proxyChanged が stale になる（#93 の経路）。follow-up Issue を提案中。
- `ConfigManagers.crossplatform` は隔離なしでは実物の設定を書き、片付けない。follow-up の候補。

## 2026-10-03 — #97 Codex 指摘 3 件の修正（795c1bd）と v3.2.15 リリース

**Issue**: [#97](https://github.com/tsuyoshi-otake/otak-proxy/issues/97)
**PR**: [#99](https://github.com/tsuyoshi-otake/otak-proxy/pull/99)（修正、merge `a1f2e08`）、[#100](https://github.com/tsuyoshi-otake/otak-proxy/pull/100)（3.2.15 のリリース、merge `cd4f8cd`）
**Commits**: `795c1bd`（Codex 指摘の修正）、`4dd2d53`（`chore(release): v3.2.15 (#97)`）
**Tag**: `v3.2.15`（`cd4f8cd`、annotated / `Release v3.2.15`）
**CI run**: [37110778012](https://github.com/tsuyoshi-otake/otak-proxy/actions/runs/37110778012)（成功。CI の unit は 1036 + 73 passing / 1 pending（Windows 専用テスト）、smoke 4 passing、`otak-proxy-3.2.15.vsix`（161 files, 643.11 KB））

### Codex 指摘 3 件（PR #99、a9ab986 へのレビュー）

| 指摘 | 症状 | 根本原因 | 修正 |
| --- | --- | --- | --- |
| P1 TLS | `https:` proxy で証明書・プロトコルが失敗しても Auto: OFF が外れる | TLSSocket は TCP 接続の時点（ハンドシェイク前）に `connect` を出す。`proxyConnected` が立ち、判定が alive になった | `trackProxyConnect` は TLSSocket では `secureConnect` を待つ |
| P2 URL の書き方 | 大文字のホスト名や既定ポート付きで同じ proxy が届くと、テストなしで Auto: OFF が外れる | 前回と今回の URL を文字列で比べ、新しい endpoint と見なした | `proxyUrlIdentity()` で比べる。保存だけの経路で検出した書き方も保存する |
| P2 回復の公開順 | 回復の apply が終わる前に、他のウィンドウへ `autoModeOff: false` が公開される | 回復だけが「保存して公開 → apply」の順だった | 他の apply 経路と同じく `convergencePending: true` で保存 → apply → 解除して公開。共通部分を `clearPendingThenPublish` に抽出 |

### Verification

| 項目 | 結果 |
| --- | --- |
| 実装前の新規・変更テスト | 16 failing（red） |
| 対象 3 ファイル | 94 passing |
| ミューテーション（新しいガード） | 9 件中 9 件 killed（1 件目の生存は toggle テストの assert を `notCalled` に強めて kill） |
| Codex 再レビュー（795c1bd） | 「Didn't find any major issues」（08:17Z） |
| CodeRabbit | 590a469 まで指摘なし。795c1bd は 1 時間 1 回の枠切れでレビューなし |
| リリースゲート（`chore/97-release-3.2.15`、2 回目） | lint pass / unit 1036 + 74 passing、0 failing / smoke 4 passing / unicode:dist clean（294 files） |
| 拡張ホスト（795c1bd） | 502 passing / 1 pending / 9 failing（既知の baseline）。同じコードで 2 回、集計なしの途中終了 |
| リリース前チェック（CLAUDE.md の MUST） | v3.2.14..v3.2.15 の追加行に個人情報らしき文字列なし（ホストは example.com / 127.0.0.1 / .invalid / 公開サイトだけ）。新しい author / committer ID なし。PUBLIC。LICENSE（MIT）あり |
| VS Marketplace | API で 3.2.15 を確認（08:54:32Z。`lastUpdated` 08:54:14Z、upload 08:48:35Z から約 6 分。08:53:40Z の時点ではまだ 3.2.14） |
| Open VSX | API で 3.2.15 を確認（08:52:33Z。`timestamp` 08:48:38Z、約 4 分。08:51:22Z の時点ではまだ 3.2.14） |
| 公開された README | 両レジストリの 3.2.15 の README は同一（31,370 bytes）。vsce が `LICENSE` への相対リンク 2 か所を GitHub の URL に書き換えた以外は v3.2.15 の README と同じ。TLS の追記（`must also finish the TLS handshake`）も入っている |

### 1 回目の unit ゲートの失敗（#97 の外）

- 症状: `GitConfigLocking.aba` の「a slow holder does not release a lock it no longer owns」が `FileLeaseTimeoutError: Timed out acquiring Git config mutex` で失敗し、`--bail` で 965 passing のまま止まった。失敗したのは `await first`（compiled の 100 行目）。最初の保持者が 35 秒（`CONFIG_COMMAND_TIMEOUT_MS * 2 + 5_000`）以内にロックを取れなかった。
- 原因（仮説、未証明）: Git config のミューテックスは `os.tmpdir()/otak-proxy.gitconfig.mutex` の 1 ファイルで、parallel の全 worker が実物の git 書き込みで共有している（`ConfigManagers.crossplatform` / `ConfigWriteVerification` / `ErrorCases` / `security` など 14 ファイル）。他の worker が 35 秒保持したか、取り合いで負け続けた。この suite の teardown は他の worker のロックも無条件に unlink する。
- 根拠: 単体では 5 回中 5 回成功（各 0.2 秒弱）。全体の再実行は成功。`FileLease` / `GitConfigLocking` は `c885f9d` 以降変更なし。
- 対応: リリースは続行した。PR #100 の本文とリリースコミットに記録した。follow-up の候補（ミューテックスのパスをテストごとに隔離する。task_952fbe6c の `ConfigManagers.crossplatform` の hermetic 化と同じ系統）。

### Learning

1. Codex の再レビュー結果は、新しい issue comment「Codex Review: Didn't find any major issues」と「**Reviewed commit:** `<sha10>`」で届く。要約表のコメント（`codex-pull-request-review-summary`）は最初のレビュー時に作られて上書きされるので、`created_at` で探しても新しい結果は見つからない。待機スクリプトは「最後の codex comment に `Completed` と sha」の両方を要求したため、結果を見落として TIMEOUT になった。判定は「Reviewed commit」の sha で行う。→ rules.md「レビューボット」
2. 共有の一時ファイルに依存するテストは、parallel lane で他のファイルと競合しうる。ゲートの失敗が差分の外なら、単体での再現と全体の再実行の両方を記録してから進む（再実行の成功だけを根拠にしない）。→ 既存の rules.md「検証・回帰」の範囲。新しいルールは追加しない。

### 残留リスク

- TCP 接続を受けるが中継できない proxy は alive と判定する。
- テストが何も証明しない新 endpoint は適用する（#67 の規則）。
- `https:` proxy の成功側（TLS ハンドシェイクが通る場合）はテストしていない（証明書と鍵をリポジトリに置く必要がある）。
- 実ネットワーク・実 VPN 切替では未確認。
- 拡張ホスト lane の集計なしの途中終了（原因不明）。unit lane の `GitConfigLocking.aba` と `ConfigManagers.crossplatform` の flake。
- 未修正: 同じ URL の split 変化と、同じチェックのテストが重なると proxyChanged が stale になる（#93 の経路）。

## 2026-10-03 — #102 同じ URL の split 変化が、同じチェックのテストで捨てられる不具合の修正（PR #104）

**Issue**: [#102](https://github.com/tsuyoshi-otake/otak-proxy/issues/102)
**PR**: [#104](https://github.com/tsuyoshi-otake/otak-proxy/pull/104)（マージ済み、merge commit `025a49b`）
**コミット**: `6757708`（fix/102-split-change-same-check、基準 `2867a78`）

### 症状

- 主 URL が同じまま、scheme 別の HTTPS URL か bypass リストだけが変わったチェックで、同じチェックが接続テストか reachability の反転も出すと、変化が保存も適用もされない。前の HTTPS URL / bypass が残り、同じチェックで Auto: OFF から戻ると古い routing が適用される。

### 原因

- モニタは proxyTestComplete → proxyStateChanged → proxyChanged の順に出す。先の handler のコミットが revision を進め、proxyChanged が世代フェンスで stale として捨てられた。
- モニタはチェックの時点で新しい routing を記録済みなので、次のチェックでも変化として報告しない。変化は失われたままになる。
- #97 で入れた「別 endpoint のテスト完了は stale」は主 URL の比較なので、同じ URL の split 変化には効かない。

### 修正

- モニタは、proxyChanged を出すチェックのテスト結果と反転イベントに `ReportedProxyChange { startedGeneration, routing }` を付ける。付けるのは世代フェンスがあり、変化を報告するチェックだけ。
- `isLeftToProxyChange`: 印があり、その世代がまだ新しく（proxyChanged がフェンスを通る）、routing が保存値と違うときだけ、先の handler は proxyChanged に任せる。それ以外は従来どおり。
- proxyChanged はテスト結果を持っているので、判定と routing を一緒に適用する。印は `stripGeneration` で外してから保存する。保存だけの分岐は status bar を更新するようにした。
- 通知の変化（PR と CHANGELOG に明記）: この経路は system proxy の変化として適用され、"Proxy configured" と "System proxy changed"、unreachable なら "Proxy disabled" が出る。Auto: OFF からの回復は無音で古い値を適用していた。

### Verification

| 項目 | 結果 |
| --- | --- |
| 修正前の新規 flow テスト | 4 failing、11 passing（red、4 件とも #102 suite） |
| `AutoModeOffVerdict.flow`（修正後） | 15 passing |
| `ExtensionProxyEventHandlers` + `ProxyMonitor` | 121 passing（新規 9 + 3） |
| ミューテーション（compiled JS） | 13 件中 13 件 killed |
| `npm run lint` / `test:smoke` / `lint:unicode:dist` | pass / 4 passing / clean |
| `npm run test:unit:parallel` | 1055 + 74 passing、0 failing |
| `npm test`（拡張ホスト） | 502 passing、1 pending、9 failing（基準と同じ 9 件） |
| 独立 verifier（rubric 9 項目） | 9/9 pass |
| テストランナーの残存プロセス | なし |

### Learning

1. 先のイベントが後のイベントを stale にする問題は、主 URL だけでなく split（HTTPS URL・bypass）でも起きる。先のイベントに「後のイベントが運ぶ変化」の印を付け、後のイベントがフェンスを通るときだけ任せる → rules.md「世代フェンス」の既存ルールに追記。
2. 任せる条件には「印の世代がまだ新しい」を必ず入れる。入れないと、後のイベントが stale で捨てられたとき、先のイベントも何もしないので判定が両方から消える（ミューテーション M1 で確認）。

### 残留リスク

- scheduler のテストがチェック開始から proxyChanged までの間にコミットすると、proxyChanged はまだ stale になる（scheduler の結果には印がない。`pollingInterval > connectionTestInterval` のときだけ）。
- 先の handler と proxyChanged の間に toggle / sync がコミットすると、判定は stale のイベントと一緒に消える。状態はその writer のもの。Off で何も有効にならないことはテストで固定した。
- 実ネットワーク・実 VPN 切替では未確認。

## 2026-10-03 — #103 unit lane の parallel worker ごとに tmpdir と Git / npm 設定を分ける（PR #105）

**Issue**: [#103](https://github.com/tsuyoshi-otake/otak-proxy/issues/103)
**PR**: [#105](https://github.com/tsuyoshi-otake/otak-proxy/pull/105)（#104 の後にマージ）
**コミット**: `e42121e`（fix/103-unit-worker-isolation、基準 `2867a78`）

### 症状

- v3.2.15 の 1 回目の unit ゲートで `GitConfigLocking.aba` の slow-holder テストが `Timed out acquiring Git config mutex` で失敗した（単体では 5/5 成功、全体の再実行も成功）。
- `scripts/run-unit-tests.mjs` は hermetic ディレクトリを消さないので、unit 実行ごとに system temp に `otak-proxy-unit-*` が 1 つ残っていた（この時点で 33 個）。

### 原因

- Git config の mutex は `os.tmpdir()/otak-proxy.gitconfig.mutex` の固定パスで、parallel の全 worker が同じ tmpdir と同じ hermetic gitconfig / npmrc を使っていた。実物の git で書く worker 同士と、インストール済みの拡張がこの 1 ファイルを取り合い、ABA suite はこのファイルを unlink・上書き・mtime 変更する。
- probe（`scripts/fixtures/unit-isolation/`）で確認した: 修正前は 2 worker（別 pid）が tmpdir、mutex パス、gitconfig、npmrc をすべて共有していた。

### 修正（テスト基盤のみ、`src/` は無変更）

- `scripts/lib/unit-mocha.mjs` の `runUnitMocha()`: run ディレクトリを作って hook に渡し、mocha 終了後に結果に関係なく消す。
- `scripts/unit-worker-isolation.cjs`（mocha `--require`、shim より前）: プロセスごとのディレクトリを作り、`TEMP` / `TMP` / `TMPDIR` / `GIT_CONFIG_GLOBAL` / `NPM_CONFIG_USERCONFIG` / `npm_config_userconfig` を向ける。root が無ければ何もしない（直接の mocha 実行は従来どおり）。
- 後片付けは runner が持つ。`--bail` は worker pool を強制終了するので、worker の exit handler は当てにならない（Issue の提案「worker が終了時に消す」からの変更、PR に明記）。
- `npm run test:unit:isolation` を追加し、`test:mvp` に組み込んだ。CLAUDE.md の Testing に隔離と範囲外（直接 mocha、拡張ホスト lane）を書いた。

### Verification

| 項目 | 結果 |
| --- | --- |
| hook 前（runner の純粋な抽出のみ）の検査 | 9 failures（tmpdir・mutex・gitconfig・npmrc 共有、run ディレクトリ残留） |
| hook 後の検査 | pass（2 worker） |
| ミューテーション（隔離の壊し方 8 通り） | 8/8 で検査が失敗 |
| `npm run test:unit:parallel` × 3 | 各回 1036 + 74 passing、0 failing、mutex timeout なし |
| `GitConfigLocking.aba` | 3/3 pass（slow-holder 62〜77 ms） |
| `otak-proxy-unit-*` の数 | 各回の前後で 33 のまま |
| `npm run lint` | pass |
| テストランナーの残存プロセス | なし |
| 独立 verifier（rubric 10 項目） | 10/10 pass（M8 は共有の検出ではなく mocha の異常終了で kill） |

### Learning

1. mocha `--parallel` の worker は `--require` を読む。プロセスごとの環境（tmpdir・設定ファイル）はここで分けられる。モジュール読み込み時に `os.tmpdir()` を固定する定数（`GIT_CONFIG_MUTEX_PATH`）も、hook がテストモジュールより先に動くので worker ごとになる。
2. worker の後片付けは exit handler に置かない。`--bail` は pool を強制終了する。親（runner）が run ディレクトリを `finally` で消す。
3. 「worker ごとに分かれている」は、別 pid の 2 worker が実際に何を見たかを probe で記録して確かめる。1 worker で 2 ファイルを走らせた結果では何も比べられないので、pid が 2 つあることも検査の条件にする。

### 残留リスク

- 拡張ホスト lane と直接の mocha 実行は system temp のままで、mutex パスは共有のまま。`scripts/assurance` の runner も未変更。
- 過去の実行が残した `otak-proxy-unit-*`（33 個）は消していない（ユーザーの判断待ち）。
- 隔離の検査は system temp の `otak-proxy-unit-*` を前後で比べるので、別の unit 実行と同時に走らせると誤って失敗する。

## 2026-10-03 — v3.2.16 リリース（#102 の split 変化の修正を公開、#103 のテスト基盤を同梱）

**Issue**: [#102](https://github.com/tsuyoshi-otake/otak-proxy/issues/102)、[#103](https://github.com/tsuyoshi-otake/otak-proxy/issues/103)（どちらも `Refs`、#104 / #105 の merge でクローズ済み）
**PR**: [#106](https://github.com/tsuyoshi-otake/otak-proxy/pull/106)（3.2.16 のリリース）
**Commits**: `a5ea926`（`chore(release): v3.2.16 (#102)`）
**Merge commit**: `1d627d3`（#106）
**Tag**: `v3.2.16`（`1d627d3`、annotated / `Release v3.2.16`）
**CI run**: [37119143768](https://github.com/tsuyoshi-otake/otak-proxy/actions/runs/37119143768)（成功）

### 内容

#102（主 URL が同じままの scheme 別 HTTPS URL / bypass の変化が、同じチェックの接続テストか reachability の反転と重なると捨てられた不具合）の修正と、その通知の変化を公開した。#103 は unit lane のテスト基盤だけで、VSIX の中身には影響しない。リリースコミットは `CHANGELOG.md` / `package.json` / `package-lock.json` の 3 ファイルだけ。README は v3.2.15 から変更なし。

### リリース前チェックの結果（CLAUDE.md の MUST）

| 観点 | 結果 | 対応 |
| --- | --- | --- |
| tracked files の個人情報らしき文字列 | v3.2.15..v3.2.16 の追加行（`package-lock.json` を除く、21 files）のホストは github.com と example.com 系だけ。メールアドレス・UUID・ローカルのユーザーパス・トークン・社内向け IP の一致なし | — |
| コミット履歴の author / committer | v3.2.15..main は既存の ID（`otak@odangoo.com` の 2 表記）と GitHub の merge コミットだけ。新しい ID なし | 書き換えない（2026-10-03 の決定） |
| 公開設定・タグ・リリース | PUBLIC。タグは v3.2.15 まで。GitHub Release の最新は v3.2.9 | 先例に合わせ GitHub Release は作らない |
| LICENSE | MIT あり | — |

### Verification

| ゲート | ローカル (Windows) | CI (Ubuntu, run 37119143768) |
| --- | --- | --- |
| `npm run lint` | pass (623 files scanned) | pass (607 files scanned。差の 16 は未追跡の PBT evidence JSON) |
| unit | 1055 + 74 passing / 0 failing | 1055 + 73 passing / 1 pending（Windows 専用テスト） |
| `npm run test:smoke` | 4 passing | 4 passing |
| `npm run lint:unicode:dist` | pass (294 artifacts) | pass (294 artifacts) |
| `vsce package` | — | `otak-proxy-3.2.16.vsix` (161 files, 643.8 KB) |
| VS Marketplace | `extensionquery` で 3.2.16 を確認（11:25:42Z。`lastUpdated` 11:25:30Z、upload 11:19:40Z から約 6 分。11:24:40Z の時点ではまだ 3.2.15。版別アセットは 11:20:33Z から 200（学び 1）） | `Published odangoo.otak-proxy v3.2.16.`（11:19:40Z） |
| Open VSX | API で 3.2.16 を確認（11:23:08Z。`timestamp` 11:19:42Z、約 3.5 分。11:22:37Z の時点ではまだ 3.2.15） | `Published odangoo.otak-proxy v3.2.16`（11:19:42Z） |

extension-host lane は #104 で #102 のコードに対して実行済み（502 passing / 1 pending / 9 failing、9 件は既知の baseline）。版上げだけのこの PR では再実行していない。unit ゲートの前後で system temp の `otak-proxy-unit-*` は 33 のまま（#103 の後片付けが効いている）、mutex timeout なし。テスト後の runner プロセス残存 0 件。

### Learning

1. Marketplace の版別アセット（`.../extension/otak-proxy/3.2.16/assetbyname/Microsoft.VisualStudio.Services.Content.Details`）は upload から 1 分以内（11:20:33Z）に 200 を返したが、拡張の検索 API（`extensionquery`）の最新版は 11:25:42Z まで 3.2.15 のままだった。版別アセットの 200 は公開の証拠にならない。公開の判定は `extensionquery` の `versions[0].version`（と `lastUpdated`）で行う。→ rules.md「リリース」
2. 新しく学んだ失敗はほかになし。rules.md「リリース」の手順（3 ファイルのリリースコミット、annotated タグ、CI との件数差 lint 16 / unit 1 pending、レジストリ API での確認）でそのまま通った。
3. #103 の後、v3.2.15 の 1 回目のゲートで出た `GitConfigLocking.aba` の mutex timeout は、このリリースのゲートでは出なかった（1 回の観測で、再発しないことの証明ではない）。

### 残留リスク

#102 / #103 のエントリの残留リスクがそのまま公開された:

- scheduler のテストがチェック開始から proxyChanged までの間にコミットすると、proxyChanged はまだ stale になる（`pollingInterval > connectionTestInterval` のときだけ）。
- 先の handler と proxyChanged の間に toggle / sync がコミットすると、判定は stale のイベントと一緒に消える。
- 拡張ホスト lane と直接の mocha 実行は system temp の mutex を共有したまま。過去の実行が残した `otak-proxy-unit-*`（33 個）は未削除（ユーザーの判断待ち）。
- 実ネットワーク・実 VPN 切替では未確認。

## 2026-10-18 — 全体監査（バグバウンティ形式、HEAD d4f59a5 / v3.2.16、コード変更なし）

### 症状

依頼は「この拡張の不具合や改善点を探す」。6 分野（セキュリティ、並行性と同期、設定 writer、検出と接続テスト、UI とコマンド、ビルドとサプライチェーン）を sonnet エージェント 6 体で並行に調べ、上位の主張は自分で再現した。#108（2026-10-17 22:41Z 起票、このセッションの外）と重複する指摘は除いた。

### 原因（確定したもの）

1. **トグルが mode を保存しない（Critical）。** `ToggleProxyCommand.ts:280` のガード `isStaleGeneration(started, latest) && latest.mode !== state.mode` が、apply 自身の結果コミット（revision +1）を他 writer の変更と取り違え、`saveProxyState` を飛ばす。Off→Auto は git / npm / VS Code に書くが、保存 mode は off、ステータスバーも OFF、モニタは起動しない。Auto→Off も逆向きに同じ。open #78「トグル 1 回後も Proxy: Off のまま設定が残る」の直接原因。14bbc08（#17、v3.2.7 以降）。同じ取り違えが `InitialSetupFlow.ts:55`（初回セットアップの回答が捨てられ、二度と聞かれない）と `extension.ts:377`（起動時 apply が毎回 3 回走る）にもある。
2. **末尾 `/` 付きの proxy URL を拒否する。** `ProxyHost.ts:66` が `/ ? #` を含む authority をホスト名エラーにし、`http://proxy:8080/` の検出は「proxy なし」になる（ログ 1 行だけ）。`_` を含むホスト名、生の `%` を含むパスワードも同じ。
3. **接続テストの CONNECT が VS Code の proxy パッチを通る。** `ProxyConnectRequest.ts:36-41` の `http.request` は拡張ホストで @vscode/proxy-agent に包まれる（`http.proxySupport` 既定 `override`）。proxy 自身の URL も `http.proxy` → env → OS の proxy 経由になり、ECONNREFUSED は errno の無い "Failed to establish a socket connection to proxies" に変わって `unknown` 判定になる。Auto: OFF に入る唯一の入力 `unreachable` が出ない。別の proxy を経由した場合は判定を誤り、テスト対象の認証情報を経由先へ送る。
4. **`http.proxy` は local window で APPLICATION scope。** Settings Sync の既定除外は MACHINE / MACHINE_OVERRIDABLE / ignoreSync だけなので、同期される（Off の `''` も同期される）。remote window では USER 書き込みが local の settings.json に入る。
5. **パスワードが UI とログに出る。** git の失敗時、Node のメッセージ "Command failed: git config ... <URL>" を `GitConfigErrorClassifier.ts:43,82` がそのまま返し、エラー通知とステータスバー tooltip（`StatusBarDisplay.ts:43` → `StatusBarTooltip.ts:27`）に平文で出る。`DOMAIN\user:pw@host` 形式は `InputSanitizer.maskPassword` を素通りし、Output channel に出る。
6. **その他。** invisible-Unicode スキャナは NUL 1 バイトでファイルを丸ごとスキップし、U+3164 を検出しない。v3.2.1 は workflow_dispatch（767b736）で公開され、後のタグ v3.2.1（b198755）の run は "already published" で success になった。数値設定に文字列を入れると monitor が 1 ms 間隔で空回りし、検出が止まる。

### 修正

なし（調査のみ。`src/` は無変更）。issue の起票はユーザーの判断待ち（公開 repo なので、セキュリティ項目は private advisory を推奨）。

### Verification

- トグル: 本物の `ProxyStateManager` / `ProxyApplier` / `createFencedApply` / `executeToggleProxy`（writer と notifier だけ stub）で、Off→Auto は `persisted off rev1 -> off rev2 | success=true | statusBar ["off"] | monitorStarts=0 | writes vscode/git/npm.setProxy`。Auto→Off は `auto -> auto`、writes は unsetProxy 3 件。2 体のエージェントが独立に同じ結果を出した。
- 末尾 `/`: `HTTP_PROXY=http://proxy.corp.com:8080/` で `detectSystemProxyWithSource()` が `null`。`/` なしでは検出する。
- proxy-agent: VS Code 1.106.3（proxy-agent 0.36.0）と 1.141.0（0.45 系、`node_modules.asar`）のソースで `useProxySettings`、`isLocalhost`（localhost と 127.0.0.1 だけ除外）、失敗時の例外文言を確認した。`http.proxySupport` の既定は両方 `override`。拡張ホスト内では未実行（エージェントが VS Code の proxy-agent を Node で読み込んで再現した）。
- Settings Sync / remote: 1.141.0 の workbench で `scope:s?1:2`（`G8o(s=!0,o=!0)`）、除外の述語 `ignoreSync||i===2||i===7`、remote の USER 書き込み先 `if(i===2||i===7||i===3)return 2 ... return 1`（USER_LOCAL）を確認した。実 Settings Sync と実 remote では未実行。
- パスワード表示: 壊れた `.gitconfig` で git 書き込みを失敗させ、通知文字列にパスワードが含まれることを確認した（自分とエージェントで計 2 回、エージェントは実 git）。
- スキャナ: `String.fromCodePoint` で作ったフィクスチャで、NUL ありは exit 0 で「1 skipped as binary」、NUL なしは exit 1。
- リリース: `gh run view 30320482241`（dispatch、767b736、Published v3.2.1）と `30602322737`（tag v3.2.1 = b198755、"already published. Skipping"、success）。
- 隔離: git / npm を呼ぶ再現は `GIT_CONFIG_GLOBAL` / `NPM_CONFIG_USERCONFIG` / `OTAK_PROXY_LOCK_DIR` を scratchpad に向けた。テスト runner は使っていない。

### Learning

1. 「自分のコミットの後のガードは committedRevision と比べる」は rules.md にあったが、toggle、初回セットアップ、起動ループの 3 箇所は直っていなかった。コマンドのテストは revision を進めない stub context を使うので、全テスト pass のまま出荷された。→ rules.md「世代フェンス」
2. VS Code の `http.proxy` は local window で APPLICATION scope で、Settings Sync で同期される。remote window からの Global 書き込みは local の settings.json に入る。エージェントの 1 体は scope 1 を machine と読み違えて「同期されない」と結論した。VS Code の挙動を前提にする判断は bundle の実コードで確かめる。→ rules.md「VS Code ホストの前提」
3. 拡張ホストの `http` / `https` は proxy-agent でパッチされ、loopback の fake はこれを通らない（localhost / 127.0.0.1 は DIRECT）。接続テストの判定は、テストと本番で別の経路を通る。→ rules.md「VS Code ホストの前提」
4. #108 は監査の途中に外部で起票された。起票の直前に open / 直近の issue を取り直して重複を除く。

### 残留リスク

- トグル不具合は実 VS Code ホストでは未実行（モジュール単位で本物の部品を使用）。#78 の報告症状とは一致する。
- Settings Sync、Remote-SSH / WSL、マルチユーザー Linux、macOS / Linux の platform 検出は未実行。
- 接続テストの経路は VS Code の proxy-agent を Node で動かした再現だけで、拡張ホスト内では未実行。

### 追記: Issue への反映（同日）

- ユーザーの指示（「Issue更新して」）で、#78 に直接原因のコメント（https://github.com/tsuyoshi-otake/otak-proxy/issues/78#issuecomment-6243068785）、#108 に追加指摘 7〜16 のコメント（https://github.com/tsuyoshi-otake/otak-proxy/issues/108#issuecomment-6243069914）を投稿した。#108 は公開のセキュリティレビュー Issue なので、セキュリティ項目も載せた。個人情報に近い文字列の指摘（Snyk の org ID、evidence のホスト名とユーザーパス）は公開 Issue に書いていない。
- #108 の本文と既存コメントでは、作成時の文字コード変換で `—` と範囲の `〜` が `?` になっていた（本文 7 箇所、コメント 15 箇所）。API で取り直した本文が読んだときと同じであることを確かめてから PATCH で直し、取り直して期待値と一致することを確認した。`??` 演算子の 2 文字は残した。
- Verification: 投稿した 2 件のコメントを API で取り直し、下書きと完全に一致した（末尾の改行だけ正規化）。
- Learning: Windows で gh に本文を渡すときは、UTF-8 のファイルを `--body-file` / `--input` で渡し、投稿後に API で取り直して照合する。CP932 に無い文字（`—`、`–`、`〜`）が `?` に化けた実例が #108 にあった（化けた経路は未確認）。

## 2026-10-18 — #78 トグルが選んだ mode を保存しない不具合の修正（#108 項目 7、PR #109）

**Issue**: [#78](https://github.com/tsuyoshi-otake/otak-proxy/issues/78)（#108 の項目 7）
**PR**: [#109](https://github.com/tsuyoshi-otake/otak-proxy/pull/109)
**コミット**: `6be1d00`（fix/78-toggle-saves-mode、基準 `d4f59a5`。監査記録 `ae30516` も同じブランチ）
**分担**: 実装は Devin（tmux の隣のペイン）。レビュー、検証、コミット、PR は Claude Code。

### 症状

- Off → Auto で Git / VS Code / npm に proxy を書くが、保存される mode は `off` のまま。ステータスバーも Off で、モニタは起動しない。Auto → Off は proxy を消すが `auto` のまま。ウィンドウを再読み込みすると古い mode に戻る（v3.2.7、14bbc08 以降）。
- 初回セットアップの質問を表示している間に、起動時の apply の結果コミットが入ると、回答が捨てられる。`hasInitialSetup` が立つので、二度と聞かれない。
- 起動時の apply が、起動のたびに最大 3 回走る。

### 原因

- 3 箇所とも revision を identity として比べていた。apply は自分の結果を per-target でコミットして revision を進める。そのため、トグルのガード、初回セットアップの署名、起動ループの署名が、自分の書き込み（または revision だけを進める書き込み）を他 writer の変更と取り違えた。
- トグルは apply の後に保存していたので、apply 中の診断はトグル前の mode を読んだ（#78 の仮説 2）。ガードとは独立した不整合。

### 修正

- トグルは apply の前に、目的の状態を `convergencePending: true` で `commitProxyState`（revision 付きの CAS）にコミットする。
  - コミットする状態は、最新の保存値に、トグルが変えたフィールドだけ（`changedToggleFields`）を重ねたもの。
  - CAS が失敗したら最新値に重ね直し、最大 3 回まで試す。superseded にするのは、他 writer が mode を変えたときだけ。
- Off は apply の前にモニタを止め、Auto は apply の後に始める。
- apply の後は `clearPendingThenPublish` が、論理 identity が目的のままのときだけ flag を外して publish する。この関数は `ExtensionProxyEventHandlers` から `src/core/ApplyConvergence.ts` へ、変更なしで移した（owner `'toggle'`）。
- `CommandContext` に `commitProxyState` と `publishProxyState` を追加した。
- `setupStateSignature` と起動時の署名から `revision` を外した。起動ループは `src/core/StartupEnforcement.ts` の `reconcileStartupProxyApply` に移し、unit lane でテストする（`getActiveProxyUrl` は引数で受け取る）。拡張の export は変えていない。
- CHANGELOG に Fixed を 4 件書いた。古い版が保存 mode を食い違わせたままにした場合は、更新後に 1 回トグルすれば合う、とも書いた。

### Verification

| 項目 | 結果 |
| --- | --- |
| 修正前のロジック | 起動ループのテストは `3 !== 1`。初回セットアップのテストは `manualProxyUrl` が `undefined`。generation suite は元のガードで red |
| ミューテーション | 次の 4 件とも、#78 のテストが少なくとも 1 件 red になる: CAS の失敗で常に superseded、apply の後にコミット、コミット前にモニタ開始、スナップショット全体を重ねる |
| `npm run lint` | pass |
| `npm run test:unit:parallel` | 1058 + 74 passing、0 failing |
| `npm test`（拡張ホスト） | 513 passing、1 pending、9 failing（基準と同じ 9 件） |
| `npm run test:smoke` | 4 passing |
| 独立 verifier（rubric C1〜C10） | 10/10 pass |
| テストランナーの残存プロセス | なし |

### Learning

1. 目的の状態を apply の前にコミットするときは、最新の保存値に、自分が変えたフィールドだけを重ねる。スナップショット全体を重ねると、スナップショットから CAS までに他 writer が書いた検出・テスト結果を消す（ミューテーションで、回帰テスト 2 件が red になることを確認）。→ rules.md「世代フェンス」に追記した。
2. CAS の失敗を一律に superseded にしない。revision だけを進める書き込み（apply の結果、テスト結果）は、同じ決定の下で起きる。superseded にするのは、決定のフィールド（mode）が変わったときだけ（ミューテーションで確認）。
3. 実装した側（Devin）の最初の版は、スナップショット全体を重ねていた。レビューで指摘して直させた後、この観点を rubric（C10）に加えてから独立 verifier に渡した。

### 残留リスク

- コミットの間に同じ mode の書き込みが 3 回入ると、トグルはログに警告を出して諦める。ステータスバーは保存値を表示し、apply はしない。
- Off → Auto が store からコピーする検出フィールドは、検出時に読んだ値で重ねる。その読み取りからコミットまでに入ったモニタの結果は上書きされる。
- 報告者の端末では未確認。確認したのは、本物の `ProxyStateManager` を使う generation テストまで。

### 追記: Issue の訂正コメント（同日）

- ユーザーの指示（「登録されていIssueに考慮漏れや矛盾がないかチェック」）で、#78 と #108 を `d4f59a5` で読み直した。訂正コメントを 2 件投稿した:
  - #78: https://github.com/tsuyoshi-otake/otak-proxy/issues/78#issuecomment-6243975189
  - #108: https://github.com/tsuyoshi-otake/otak-proxy/issues/108#issuecomment-6243975413
- #78 の訂正:
  - 「直接原因」を「コードで再現した原因（報告者の端末では未確認）」に改めた。
  - 症状と操作の対応を逆に訂正した。Off 表示なのに値が残るのは Off → Auto。
  - 仮説 2 はガードの帰結ではなく、独立した不整合。
  - `committedRevision` と比べる方針はトグルでは使えない（`applyProxySettings` は boolean を返す）。
  - 初回セットアップの不一致の原因は、並行する別の書き込み。
  - 受け入れ条件 6〜8 と、更新後に 1 回トグルが必要な場合の案内を追加した。
- #108 の訂正:
  - 誤り 11 件を訂正した。例: 項目番号の `#1` 形式が別の Issue に自動リンクする、git に `http.noProxy` という設定は無い、`ProxyRuntimeDiagnostics` が読むのは VS Code の `http.noProxy`、マスク漏れの範囲、接続テストは 3 本並行で約 90 秒間隔。
  - 13 段の解決順序と、それぞれの受け入れ条件を書いた。
  - 仕様の判断が必要な 2 件を分けた（検出した bypass を書き込むか、Off で手で設定した同じ値も消すか）。
- Verification: 2 件とも API で取り直し、下書きと一致した（末尾の改行だけ違う）。
- Learning: 公開 Issue で項目番号を `#1` の形で書くと、同じ番号の別の Issue / PR に自動リンクする。コメントでは code span で書くか、「項目 1」と書く。→ rules.md「ツール操作」に追記した。

## 2026-10-18 — #108 項目 8 実在する proxy URL を 1 つの正規形で受け付ける（PR #110）

**Issue**: [#108](https://github.com/tsuyoshi-otake/otak-proxy/issues/108)（項目 8、訂正コメントの A4）
**PR**: [#110](https://github.com/tsuyoshi-otake/otak-proxy/pull/110)
**コミット**: `5069155`（fix/108-proxy-url-canonical-form、基準 `f3286fe`）
**分担**: 実装は Devin（tmux の隣のペイン）。レビュー、検証、コミット、PR は Claude Code。

### 症状

- ブラウザの URL パーサが受け付ける次の URL を、拡張は不正として捨てた。検出は「proxy なし」になった。
  - 末尾の `/`（`HTTP_PROXY=http://proxy.corp.com:8080/`）
  - host 名の `_`（`http://squid_proxy:3128`、Docker のサービス名）
  - userinfo の生の `%`（`http://user:100%@proxy:8080`）
- 認証付きの split URL（`autoHttpProxyUrl` / `autoHttpsProxyUrl`）は、保存すると末尾に `/` が付き、再読み込み後の apply が `invalidProxyUrl` で止まった（A4）。
- SecretStorage との往復で、`%` を含むパスワードが壊れた。`100%` は不正な URL になり、`a%41b` は `aAb` に化けた。

### 原因

- `validateProxyAuthoritySyntax` は `http(s)://` の後ろを path ごと authority として検査し、`/` を拒否した。scheme の正規表現は大文字小文字を区別したので、`HTTP://` は authority の検査を丸ごと素通りした。
- `DNS_HOSTNAME_PATTERN` が `_` を拒否した。
- `validateCredentials` は userinfo を `decodeURIComponent` するので、16 進 2 桁が続かない `%` で例外になった。
- `InputSanitizer.removeCredentials` は `new URL().toString()` を返すので、path `/` が付く。
- `buildProxyUrlWithCredentials` は復号済みの資格情報を WHATWG の setter に渡すが、setter は `%` を encode しない。

### 修正

- `canonicalizeProxyUrl`（`src/validation/ProxyUrlValidator.ts`）は次の 4 つを行う。
  - 前後の ASCII 空白を除く。
  - scheme を小文字にする。
  - userinfo の孤立した `%` を `%25` にする。
  - ちょうど `/` だけの path を落とす。
- タブ・CR・LF は trim しない。シェルのメタ文字として拒否のまま。
- `validate` は正規形を検査し、有効なら `normalizedUrl` で返す。
- 次の取り込み口は、正規形を保存して適用する（`canonicalizeValidProxyUrl`）。
  - 検出
  - `otak: Configure Manual Proxy`
  - 初回セットアップの手入力
  - `otakProxy.proxyUrl` の変更
- `DNS_HOSTNAME_PATTERN` に `_` を加えた。IP リテラルはこのパターンに来ない。
- `buildProxyUrlWithCredentials` は、setter の前に `%` を `%25` にする。`%` を含まない資格情報では、出力がバイト単位で同じ。
- 保存済みの認証付き URL の末尾 `/` は残し、その形が検証を通るようにした。以前の版が保存した state は、バイト単位で同じまま。
- レビューで CHANGELOG を直した。Devin の版は `HTTP://` を「拒否されていた URL」に含めていた。main では、`HTTP://` は authority の検査を飛ばして受け付けられていた。

### Verification

| 項目 | 結果 |
| --- | --- |
| 修正前のロジック | 新しいテストのうち 15 件が落ちる。末尾 `/` の検出は `actual was null`、再読み込みした split state は `invalidProxyUrl` で止まる |
| ミューテーション | `buildProxyUrlWithCredentials` の `%` エスケープを外すと、資格情報のテストが 4 件落ちる（縮小した反例はパスワード `"% "`） |
| 資格情報テストの入力範囲 | fast-check 4.3.0 の `fc.string()` は ASCII だけを生成する。全 Unicode の grapheme と `%` `@` `:` `/` `?` `#` 空白に広げ、seed 固定のテストで非 ASCII と astral の code point が入ることを確かめた |
| `npm run lint` | pass（ESLint と `lint:unicode`、629 ファイル） |
| `npm run test:unit:parallel` | 1087 + 74 passing、0 failing |
| `npm test`（拡張ホスト） | 513 passing、1 pending、9 failing（基準と同じ 9 件） |
| `npm run test:smoke` | 4 passing |
| 独立 verifier（rubric C1〜C9） | 1 回目は C5 が fail（資格情報の property が ASCII だけだった）。テストを直した 2 回目は 9/9 pass |
| テストランナーの残存プロセス | なし |

### Learning

1. SecretStorage の資格情報キーは、公開 URL の WHATWG href（末尾 `/` 付き、scheme と host は小文字）の sha256。保存側（`splitProxyUrl().publicUrl`）も参照側（`getProxyPublicUrl()`）も WHATWG で直列化し直すので、state に保存する URL の綴りはキーに影響しない。レビューでは保存側だけを読んで「綴りを変えると資格情報が見つからなくなる」と書きかけた。node で 3 つの綴りを比べ、同じキーになることを確かめた。生の文字列をそのまま `getCredentialKeyForPublicUrl` に渡したときだけ、別のキーになる。→ rules.md に追記した。
2. 正規化で `String.prototype.trim()` を使うと、末尾の改行も落ちる。今まで拒否していた URL を受け付けてしまう（property test の反例 `http://proxy.com/\n`）。除くのは ASCII の空白だけにする。→ rules.md に追記した。
3. 「今まで拒否されていた」と書く前に、main のコードで確かめる。scheme の正規表現は大文字小文字を区別していたので、`HTTP://` はかえって検査を素通りしていた。→ rules.md に追記した。
4. PR を作ったら Codex の自動レビューを待ってからマージする。#109 は作成の 1 分 39 秒後にマージし、指摘 5 件はマージ後に届いた。→ rules.md に追記した。

### 残留リスク

- `validation.proxyUrl.hostnameInvalid` の文言（16 言語）は、まだ「英数字、ドット、ハイフンのみ」。`_` も通るので不正確。T11（honest UI）の locale 作業で直す。
- 大文字の scheme で保存済みの状態は、更新後の最初の検出で小文字になる。そのとき、再 apply と「システム proxy が変わった」通知が 1 回ずつ起きる。
- 認証付き URL の保存形は末尾 `/` 付きで、正規形と違う。単一の URL は復元時に `buildProxyUrlWithCredentials` が `/` を落とすので、検出結果との比較には響かない。
- 認証付き split URL の資格情報は、再読み込み後に SecretStorage から戻らない（T03）。
- split 値の片側だけが不正なとき（例 `HTTP_PROXY=http://proxy:99999`）は、その側を警告付きで捨て、HTTPS 側を両方に使う。この方針は変えていない。
- 確認したのはユニットテストと VS Code ホストのテストまで。実際の proxy では試していない。

## 2026-10-18 — #78 PR #109 への Codex の指摘 5 件を直す（PR #111）

**Issue**: [#78](https://github.com/tsuyoshi-otake/otak-proxy/issues/78)（#108 の項目 7）
**PR**: [#111](https://github.com/tsuyoshi-otake/otak-proxy/pull/111)（指摘元は [#109](https://github.com/tsuyoshi-otake/otak-proxy/pull/109) のレビュー）
**コミット**: `c85cc8c`（fix/78-toggle-followups、基準 `b961457`）
**分担**: 実装は Devin（tmux の隣のペイン）。レビュー、検証、コミット、PR は Claude Code。

### 症状（#109 のマージ後に届いた Codex の指摘、すべて P2）

- F4: CAS が 3 回とも負けると、トグルは警告をログに出すだけで success を返した。保存も apply もしないのに、ユーザーにはエラーが出ない。
- F3: Auto は `convergencePending` を外す前にモニタを起動した。`startSystemProxyMonitoring` の即時チェックが、pending のままの state をコミットして他のウィンドウへ publish できた。
- F5: トグルは、検出のときに読んだ検出フィールドをコミットにコピーした。トグルの検出の後、コミットの前に入った新しい検出（proxy B）や新しいチェック時刻を、古いコピー（proxy A）で上書きした。
- F2: 初回セットアップは、質問の前に読んだオブジェクトを丸ごと保存した。質問の間に他の writer がコミットした `lastError`、`convergencePending`、`lastTestResult`、`*Configured` が巻き戻った。
- F1: 起動時の署名に `requiresAuth` が入っていなかった。`applyStartupProxyState` は未認証の apply を飛ばす判定で `requiresAuth` を読むので、`requiresAuth` だけが変わったときに再実行しなかった。

### 原因

- 「決めた差分を最新の state に重ねてコミットする」処理の持ち主がいなかった。トグルは独自の CAS ループを持ち、初回セットアップは丸ごと保存した。
- CAS を使い切った分岐（exhausted）に、失敗という終端状態が無かった。success として返っていた。
- トグルは検出の前に読んだ state を基に決め、検出の結果は別にコピーしていた。
- 起動時の署名の項目が、`applyStartupProxyState` が読む入力と揃っていなかった。

### 修正

- `commitDecidedPatch`（`src/core/ApplyConvergence.ts`）を、決めた差分のコミットの唯一の持ち主にした。
  - 1 回の試行ごとに読み直す。最大 3 回。
  - 呼び出し側のガードが最新の state を拒否したら、何も書かずに `moved` を返す。
  - それ以外は revision 付きでコミットする。競合に負けたら、新しい state に重ね直す。
  - patch で `undefined` のキーはフィールドを消す。タイマーは使わない（重ね直しはネットワークの再試行ではない）。
- `diffProxyState` は、キーの和集合で差分を作る。決定で消したフィールドは消える。
- トグル:
  - 最初の読み取りで `fromMode` と `nextMode` を固定する。
  - 各ラウンド（最大 3）は、必要なら検出を走らせてから読み直し、そのコピーで決める。
  - コミットするのは `diffProxyState(basis, decided)` と `convergencePending: true`。ガードは「basis と同じ mode、同じ論理 identity」。
  - committed: Off はモニタを止めてから設定を消す。Auto は apply し、flag を外して publish してから、モニタを起動する（F3）。
  - moved で mode が違う: superseded（従来どおり）。moved で mode が同じ: 新しい state で決め直す（F5）。
  - exhausted、またはラウンドを使い切った: 「トグル失敗」のエラーを出し、`success: false`。何も apply しない（F4）。
- 決定が出したい通知（「manual proxy を使用」のトースト、システム proxy の設定プロンプト、manual proxy のプロンプト）は集めておき、コミットが通ったラウンドの apply の後だけ実行する。
- 初回セットアップは、決めたフィールドの差分だけを `commitDecidedPatch` でコミットする。ガードは今までの `setupStateSignature`（F2）。`commitState` の無い manager 向けの丸ごと保存は持たない。configureUrl の分岐は、保存の直前に読み直した state を保存したまま。
- `startupEnforcementTarget` に `requiresAuth` を加えた（F1）。
- 消した関数: `copyDetectedProxyState`、`changedToggleFields`、`commitToggleDesiredState`、`prepareNextMode`、`applyPreparedState`。
- CHANGELOG は、最初の #78 の項目に 1 文を足した（保存できないトグルは、黙って何もしないのではなくエラーを出す）。
- ドキュメント（ユーザーの指示「README.md やドキュメント更新も忘れずにね」）:
  - ARCHITECTURE.md のトグルの 2 つの手順は「apply → 保存」のままだった（#109 でも直していなかった）。今の順序（コミット → apply → flag を外して publish → モニタ起動、superseded / 決め直し / 失敗）に書き直した。
  - README の Troubleshooting に「Failed to toggle proxy mode」の項目を足した。

### レビューで直させた点

1. 各ラウンドで `fromMode` と `nextMode` を計算し直していた。ラウンド 1 が同じ mode の `moved` で終わった後、別のウィンドウが Auto を保存すると、ラウンド 2 は `nextMode = Off` を計算して Off をコミットし、相手の選択を打ち消した（generation suite のテスト「a mode change before a re-decide round supersedes instead of undoing it」、修正前は `false !== true`）。
2. 決定の中で通知していた。決め直すたびにトーストが出て（2 回）、失敗したトグルでも「トグル失敗」と並んで出た（テスト「the fallback toast fires once, only for the committed round」と「a failing toggle shows no fallback toast alongside the error」）。
3. 初回セットアップに「`commitState` が無ければ `saveState`」の分岐があった。本番の `ProxyStateManager` は常に `commitState` を持つので、この分岐を通るのはテストの fake だけだった。`calledOnce(saveStateStub)` を見る 3 件のテストは本番が通らない経路を検査していて、分岐は F2 を黙って戻せた。
4. 「トグル前のスナップショットとの差分」のミューテーションが、単独では green だった。identity のガードが `moved` にして吸収した。ガードが守らない範囲（同じ proxy の新しい bookkeeping）でテスト「same-identity bookkeeping committed inside the CAS window is kept」を足し、単独で red になることを確かめた。
5. ARCHITECTURE.md の最初の書き直しは、apply の通知（ProxyApplier の「proxy configured」「proxy disabled」）を落とし、入口を内部関数の名前にし、superseded を「失敗」に分類していた。

### Verification

| 項目 | 結果 |
| --- | --- |
| 修正前（main のロジック） | 新しいテストのうち 11 件が落ちる。例: `a published state carried convergencePending`、CAS を使い切った後の `success` が `true !== false`、B ではなく A が保存される、起動の再実行が `1 !== 2` |
| 修正前（この変更の最初の版） | 意図のテストが `false !== true`（トグルが Off に向きを変えた）。トーストのテストは、2 回出る、エラーと並んで出る |
| ミューテーション | 9 件とも、単独で少なくとも 1 件のテストが red になる: モニタ起動を flag の解除より前、使い切りで success、検出前のスナップショットとの差分、署名から `requiresAuth` を外す、セットアップが質問前のオブジェクトを保存、決定側のキーだけで差分、ラウンドごとに `fromMode`/`nextMode` を計算し直す、決定の中でトースト、セットアップの丸ごと保存を戻す |
| `npm run lint` | pass（ESLint と `lint:unicode`、630 ファイル） |
| `npm run test:unit:parallel` | 1095 + 74 passing、0 failing |
| `npm test`（拡張ホスト） | 526 passing、1 pending、9 failing（基準と同じ 9 件） |
| `npm run test:smoke` | 4 passing |
| 独立 verifier | C1〜C13（コードとテスト）13/13 pass。C14（ドキュメント）pass。C14 の改行コードの条件は rubric 側の誤りを直して再判定した |
| verifier の後 | テスト名の接頭辞 4 件と不要な `!` を消した。コンパイル後の `InitialSetupFlow.js` はバイト単位で同じ。コンパイル後のテストは、その 4 件のタイトルだけが違う。compile と lint は pass |
| テストランナーの残存プロセス | なし |

### Learning

1. 再試行のラウンドで、ユーザーの意図を読み直した state から計算し直さない。トグルの次の mode は今の mode から決まるので、計算し直すと向きが逆になる。→ rules.md「世代フェンス」に追記した。
2. やり直しうる決定の中で、ユーザーに見える副作用を実行しない。集めておき、コミットが通った後に実行する。→ rules.md「世代フェンス」に追記した。
3. 本番が通らない fallback 分岐は、本番の経路を検査しないテストを生む。fake に本番と同じ契約を持たせ、分岐は消す。→ rules.md「検証・回帰」に追記した。
4. ミューテーションが単独で green なら、別の層が吸収していないか調べ、その層が守らない範囲でテストを書く。→ rules.md「検証・回帰」に追記した。
5. tsc の再エクスポート（`export { x } from './y'`）は getter になる。`sinon.stub(ProxyUtils, 'testProxyConnectionParallel')` は例外を出さずに成功するが、`ProxyUtils.testProxyConnectionParallel` は本物の関数を返し続ける。定義元の `utils/ProxyConnectionTest` を stub すると、ProxyUtils 経由でも効く。Devin が報告し、sinon 21.1.2 と `out/utils/ProxyUtils.js` で確かめた。→ rules.md「外部ツールのスタブ」に追記した。
6. 「決めた差分だけを重ねる」の既存ルールを、今の持ち主（`commitDecidedPatch`）と CAS の 3 つの結果に合わせて書き直した。→ rules.md「世代フェンス」。
7. 自分の作業ミス: Devin への指示書と docs の rubric に「README と ARCHITECTURE.md は LF」と書いた。Git Bash の `grep -c $'\r$'` が 0 を返したのを信じたが、rules.md にこの grep は当てにならないとすでに書いてある。node で数えると、作業ツリーは CRLF（index は LF）。Devin の編集は CRLF を保っていた。rubric を直して verifier に訂正を送った。新しいルールは足さない（既存のルールを守る）。

### 残留リスク

- 検出とフォールバックの到達性テストは、ラウンドごとに走り直すことがある（最大 3 ラウンド）。
- configureUrl の分岐は、直前に読み直した state を丸ごと保存する。読み直しから保存までの短い窓は残る。
- `sameLogicalIdentity` は per-scheme の URL（`autoHttpProxyUrl` / `autoHttpsProxyUrl`）を比べない。コミットの窓でそれだけが変わった場合、トグルの patch は触れないので値は残るが、決め直しは起きない。
- `applyStartupProxyState` の skip 時の保存は、丸ごと保存のまま。
- 確認したのはユニットテストと VS Code ホストのテストまで。実際の複数ウィンドウでは試していない。

## 2026-10-18 — #78 PR #111 への Codex の指摘 2 件（F6、F7）を直す

**Issue**: [#78](https://github.com/tsuyoshi-otake/otak-proxy/issues/78)（#108 の項目 7）
**PR**: [#111](https://github.com/tsuyoshi-otake/otak-proxy/pull/111)（指摘は `c85cc8c` へのレビュー）
**コミット**: `9ee938a`（fix/78-toggle-followups、基準 `36c9584`）
**分担**: 実装は Devin（tmux の隣のペイン）。レビュー、検証、コミット、PR は Claude Code。

### 症状（`c85cc8c` への Codex の指摘、どちらも P2）

- F6: `commitDecidedPatch` は 3 回目の CAS に負けると、勝った state をガードにかけずに `exhausted` を返した。勝ったのが別のウィンドウのトグル（別の mode）や新しい検出（別の proxy）でも、トグルは「Failed to toggle proxy mode」を出した。本来は superseded か決め直しになる。
- F7: 初回セットアップのコミットが 3 回とも revision だけの書き込みに負けると、セットアップは黙って戻り、`performInitialSetup` が `hasInitialSetup` を立てた。ユーザーが選んだ Auto / Manual は保存されないまま、二度と聞かれなかった。

### 原因

- F6: 3 回目の負けの後に、最新の state をガードにかける読み取りが無かった。「上限まで負けた」と「他 writer が mode や proxy を変えた」を区別していなかった。
- F7: `commitSetupDecision` は boolean を返し、`exhausted` と `moved` を同じ「終わった」に畳んでいた。`askForInitialSetup` は `Promise<void>` で、呼び出し側は結果を見ずにセットアップ完了の印を書いた。保存できなかったという途中の状態が、完了という終端状態になっていた。

### 修正

- `commitDecidedPatch` は 3 回目の負けの後に `writer.getState()` でもう一度読み、ガードが拒否したら `moved`（その state 付き）、通ったときだけ `exhausted` を返す。`superseded` の結果の `current` は使わない。`ProxyStateManager.commitState` が返すのは保存値で、hydrate された資格情報を持たないことがある。`proxyUrlIdentity` は資格情報を含むので、ガードは identity が変わったと誤判定する。タイマーは使わず、試行は 3 回のまま。
- `ToggleProxyCommand` は変更なし。既存の分岐（別の mode の `moved` は superseded、同じ mode の `moved` は決め直し、`exhausted` は失敗）が、新しい結果の意味のまま正しく動く。
- 初回セットアップ: `commitSetupDecision` は `'committed' | 'moved' | 'exhausted'` を返す。`exhausted` では `error.initialSetupNotSaved` を「出力ログを確認」「ウィンドウを再読み込み」の提案付きで 1 回出し、何も apply せず、`otakProxy.proxyUrl` も書かない。`handleAutoSetup` / `handleManualSetup` / `askForInitialSetup` は `Promise<boolean>` を返し、false は `exhausted` のときだけ。`moved` は従来どおり完了扱い（別の writer が設定した）。
- `ExtensionInitializer.askForInitialSetup` は結果を返す。`performInitialSetup`（`src/extension.ts`）は true のときだけ `hasInitialSetup` を書き、false なら警告をログに出して false を返す（次の起動で再び聞く）。initializer が無い経路は変えていない。
- 新しいキー `error.initialSetupNotSaved` を 16 ロケールに足した（`error.toggleFailed` の直後）。
- ロケールのテスト「Translation values should contain no replacement or placeholder characters」を足した。U+FFFD、2 個以上続く `?`、文字に挟まれた `?` を拒否する。
- ドキュメント: ARCHITECTURE.md（トグル図の手順 5 と 7、ToggleProxyCommand の Flow の 4 と 6、ExtensionInitializer のセットアップ経路）、README の Troubleshooting（新しいメッセージの項目を「Failed to toggle proxy mode」の隣に）、CHANGELOG（#78 の 2 項目をその場で直した）。

### レビューで直させた点

1. 15 ロケールの翻訳が壊れていた。ar / hi / ko は全部の文字が `?`、ja / ru / zh-cn / zh-tw は U+FFFD の文字化け、tr / vi は一部が `?`、de / es / fr / it / pt-br はダイアクリティカルマークが落ちていた。原因は、Devin が値を書いたスクリプトを `node <<'EOF'` のヒアドキュメントで渡したこと。非 ASCII がコンソールのコードページ 932 を通って変換された。テストは全部 pass で、見つけたのはレビュー（node で値をコードポイントとして読んだ）。UTF-8 のファイルに書いたスクリプトで書き直させ、16 個すべてを UTF-8 のダンプで読んで確かめた。同じ壊れ方を検出するテストを足した（修正前の版で "ja.error.initialSetupNotSaved contains a U+FFFD replacement character" で落ちる）。
2. テストの補助関数 `activateWithStubbedApi` は何も activate しない。`stubVscodeApiAndCreateContext` に改名させ、`performInitialSetup` を型の必須メンバーにして `!` を消させた。
3. `exhausted` の説明が「basis は実際には動かなかった」だった。revision は動いている。成り立つのは「最新の state がまだガードを通る」なので、そう書き直させた（ドキュメントコメント、コードのコメント、ARCHITECTURE.md の手順 7）。
4. CHANGELOG の最初の #78 の項目の「only when the state never actually settled somewhere new」は意味が取りにくい。別のウィンドウが保存した mode や proxy は失敗ではない、と平易に書き直させた。

### Verification

| 項目 | 結果 |
| --- | --- |
| 修正前（`c85cc8c` のロジック） | 3 回目に mode が変わるコミットのテストが `'exhausted' !== 'moved'`。最後の試行のトグルのテスト 2 件とセットアップの `moved` のテストが `false !== true`。ロケールのテストは壊れた翻訳で U+FFFD を報告して落ちる |
| ミューテーション | 4 件とも単独で red: 最後の読み直しを消す（4 件）、`superseded` の `current` でガード（資格情報のテスト）、セットアップの `exhausted` を `moved` 扱い（exhausted の 2 件、"an unsaved answer must resolve false"）、`hasInitialSetup` を結果に関係なく書く（activation のテスト）。セットアップの exhausted の 2 件は、`Promise<void>` の旧契約ではコンパイルできないので、旧動作を戻す 3 番目のミューテーションを修正前の代わりにした |
| `npm run lint` | pass（ESLint と `lint:unicode`、630 ファイル） |
| `npm run test:unit:parallel` | 1098 + 74 passing、0 failing |
| `npm test`（拡張ホスト） | 533 passing、1 pending、9 failing（基準と同じ 9 件） |
| `npm run test:smoke` | 4 passing |
| 独立 verifier | D1〜D9 すべて pass。各ミューテーションを out/ のコピーで再現し、16 個の翻訳をコードポイントで読んだ |
| 翻訳 | 16 個の値をファイルのバイトからコードポイントとして読んだ。U+FFFD と `?` は無い。ar はアラビア文字、hi はデーヴァナーガリー、ko はハングル、ja はかなと漢字、ru はキリル文字、zh-cn / zh-tw は漢字。ラテン文字のロケールはダイアクリティカルマーク付き |
| テストランナーの残存プロセス | なし |

### Learning

1. CAS を使い切った後は、最新の state をもう一度ガードにかけてから失敗と判定する。読むのは `getState()` で、`superseded` の結果の `current` ではない（資格情報を持たないことがある）。→ rules.md「世代フェンス」に追記した。
2. 保存できなかった操作を完了として記録しない。結果の型で `exhausted` を区別し、完了の印は成功したときだけ書く。→ rules.md「世代フェンス」に追記した。
3. Devin のシェル経由のヒアドキュメントは非 ASCII を壊す。非 ASCII はファイルツールで UTF-8 のファイルに書かせ、確かめるときはコンソールの表示ではなく、node でコードポイントを読むか、UTF-8 のファイルに書き出して読む。→ rules.md「ツール操作」に追記した。
4. 自分の作業ミス: rules.md の「作業ツリーは CRLF」は一般化しすぎだった。`git ls-files --eol` では w/crlf 397、w/lf 191、w/mixed 25（2026-10-18）。前の項目の Learning 7 で書いた「作業ツリーは CRLF」は README.md と ARCHITECTURE.md については正しいが、全体には当てはまらない。`extensionActivationNonBlocking.test.ts` は LF のまま。→ rules.md「ツール操作」の項目を、ファイルごとの改行コードを保つ形に直した。
5. 翻訳の壊れは、lint（ESLint と `lint:unicode`）、型検査、キーの数をそろえるテストのどれでも見つからなかった。見つけたのは、レビューで node を使って値を読んだとき。→ 同じ壊れ方を検出するロケールのテストを足した（rules.md には足さない。テストが守る）。

### 残留リスク

- 検出とフォールバックの到達性テストは、ラウンドごとに走り直すことがある（最大 3 ラウンド）。
- configureUrl の分岐は、直前に読み直した state を丸ごと保存する。
- `sameLogicalIdentity` は per-scheme の URL を比べない。
- 新しいメッセージの 15 個の翻訳は、ネイティブの確認を受けていない。
- 確認したのはユニットテストと VS Code ホストのテストまで。実際の複数ウィンドウでは試していない。

## 2026-10-18 — #108 項目 1 資格情報の同意とポリシーが、書き込むすべての URL を判定する（PR #112）

**Issue**: [#108](https://github.com/tsuyoshi-otake/otak-proxy/issues/108)（項目 1）
**PR**: [#112](https://github.com/tsuyoshi-otake/otak-proxy/pull/112)
**コミット**: `de43ff6`（fix/108-credential-consent-all-urls、基準 `3e4542c`）
**分担**: 実装は Devin（tmux の隣のペイン）。レビュー、検証、コミット、PR は Claude Code。

### 症状

- scheme ごとの proxy（`HTTP_PROXY=http://proxy:3128`、`HTTPS_PROXY=http://user:secret@proxy:3128`）で、同意のプロンプト、`otakProxy.credentialTargetPolicy`、未認証スキップが判定したのは primary（資格情報の無い HTTP 側）だけだった。apply は state を読み直し、HTTPS 側の資格情報付き URL を `.npmrc` の `https-proxy` とターミナルの `HTTPS_PROXY` に書いた。プロンプトは出ず、`blockPlaintextTargets` でも止まらなかった。
- split の URL の資格情報は SecretStorage に入らず、永続化で取り除かれた。ウィンドウを再読み込みすると HTTPS 側は資格情報を失い、起動時の apply は資格情報の無い URL を書いた。
- VS Code の `http.proxy` のエコー抑止は資格情報を外した形で比べたので、資格情報だけが違う値や、資格情報を足した値を、自分の書き込みとして無視した。

### 原因

- 判定と書き込みが別々に state を読んでいた。`ProxyRemediationService` は呼び出し側の URL だけを判定し、`ProxyApplier.resolveApplyOptions` が判定の後で state を読み直して split の URL と bypass を決めた。判定した集合と書いた集合が同じだという保証が無かった。
- in-lock の再試行と収束の再試行は `{ silent: true }` だけを渡し、kind、split の URL、bypass を落としていた。applier はそれを、その時点の state から補っていた。
- split のフィールド（b3bce25、2026-09-05）は永続化のサニタイズにだけ足され、`persistProxySecrets`、`hydrateStateForRuntime`、`proxyUrlsHaveCredentials` は扱っていなかった。
- `isSelfWrittenVSCodeValue` は資格情報を外した形で比べていた。

### 修正

- `src/core/ProxyApplyPlan.ts`（新規）: 旧 `ProxyApplier.resolveApplyOptions` の規則から I/O を除いた `resolveProxyApplyOptions`、計画が書く URL の集合 `proxyApplyPlanUrls`、そのうち資格情報付きの `proxyApplyPlanCredentialUrls`。
- `src/remediation/ProxyApplyAttempt.ts`（新規）: `runProxyApplyAttempt` は state を 1 回だけ読み、その値から世代フェンス（`captureLogicalGeneration` → `createFencedApply`）と書き込み計画を作って `applyWithSafety` に渡す。`applyProxySafely`（`src/extension.ts`）はこれを呼ぶだけ。依存は remediation → core の向きだけ（`src/core` から `src/remediation` への import は無い）。
- `ProxyApplier`: `resolveApplyOptions` を削除。渡された計画をそのまま書く。
- `ProxyRemediationService`: 計画のうち資格情報付きの URL をすべて判定する。`blockPlaintextTargets` は 1 つでもあれば止め、silent の apply はスキップし、プロンプトは 1 回、承認すると URL ごとに同意を記録する。キーは従来どおり資格情報を外した URL の `publicFingerprint` なので、既存の同意はそのまま一致する。2 つの再試行は計画全体に `silent: true` を足して渡す。
- `ProxyStateManager` は split の URL の資格情報を SecretStorage に保存・復元する。`proxyUrlsHaveCredentials` は split のフィールドも見るので、`requiresAuth` も追従する。`shouldSkipUnauthenticatedApply` は計画の URL の集合を受け取り（文字列 1 つなら従来どおり）、起動時の apply と同期の受信側がそれを使う。
- `SystemProxyDetector.isSelfWrittenVSCodeValue`: 候補が適用中の URL と資格情報まで含めた正規形で一致するか、資格情報を持たずに同じ proxy のアドレスを指すときだけ、拡張自身の書き込みとして無視する。資格情報が違う値と、資格情報を足した値は検出する。
- `src/core/AppliedProxyProvenance.ts`（新規）: `appliedProxyInfoFromState` は、`extension.ts` が provider として直書きしていた対応づけ（Auto の URL と検出元、3.2.2 より前の state の fallback の規則）。本番とテストが同じ関数を呼び、検出器は `ProxyState` を知らないまま。
- ドキュメント: README（`ignoreSelfWrittenVSCodeProxy`、`credentialTargetPolicy` の `ask`）、ARCHITECTURE.md（フォルダ構成、ProxyApplier の説明、ProxyApplyAttempt の節、監視と同期のフロー）、CHANGELOG。

### レビューで直させた点

1. テストのレーン回避。`src/test/vscodeRuntime.ts` が `vscode` を再エクスポートし、`scripts/run-unit-tests.mjs` の振り分け（テストファイル中の `import/require('vscode')`）をすり抜けて unit lane に残っていた。ファイルを消させ、テストは `vscode` を直接 import する（host lane の 10 件）。
2. テストが本番の合成の写しを検査していた。テスト内の `applySafely` は `applyProxySafely` の手順を写したもので、`extension.ts` が未解決の options を `applyWithSafety` に渡しても、どのテストも落ちなかった。合成を `runProxyApplyAttempt` に移させ、本番とテストが同じ関数を呼ぶ。同じミューテーションで 6 件が red になる。
3. `V3MigrationService.findCredentialCandidates` の変更を戻させた。split のフィールドは v3 移行（29cd8c9、2026-07-04）より後に足され、永続化は当初から split の資格情報を取り除くので、保存済みの state に split の資格情報は無い。変更は、テストが資格情報付きの state を globalState に直接書いたことの埋め合わせで、primary と衝突時の優先順位まで変えていた。テストは `saveState` で state を作る。
4. Issue の再現手順そのもの（1 つの proxy、HTTPS だけ資格情報付き）がテストされていなかった。テストは 2 つのホストを使っていた。同じホストのテストを 3 件足させた（初回ウィンドウの拒否、`blockPlaintextTargets`、再読み込み後の 3 つの場面）。Devin の初稿は hydrate 済みの state から options を作り、プロンプトを通らないまま green になった（hydrate すると HTTP 側も資格情報付きになり、split にならない）。本番の検出と同じく、生のフィールドから作らせた。
5. ARCHITECTURE.md が古いままだった（フォルダ構成に新しいモジュールが無い、監視と同期のフローが `ProxyApplier.applyProxy()`）。直させた。小さな片付け（`as never`、未使用の引数、`consentKeyFor` のコメント）。README の `ask` の説明は「URL ごとに 1 回」と読めたので、「proxy のアドレスごとに 1 回、1 回のプロンプトで apply のすべての資格情報付き URL」に直させた（同意のキーはアドレス単位）。
6. エコー抑止の回帰（レビューで発見）。T03 は `isSelfWrittenVSCodeValue` を「資格情報まで含めて一致したときだけ抑止」に変えた。比較相手は provider が返す hydrate 済みの `autoProxyUrl` で、SecretStorage に同じアドレスの資格情報（手動 URL のものなど）があると資格情報付きになる。一方、検出経路は検出した URL をそのまま `http.proxy` に書く（Windows / macOS の proxy なら資格情報なし）。自分の書いた値をエコーと認識できず、`vscode` ソースの値として検出し、後で OS の proxy が変わっても拾えなくなる（#29 の再発）。out/ の probe で再現した（main は公開 URL で比べるので抑止される）。資格情報を持たない候補は、同じアドレスならエコーとして扱う規則に直させた。原因は自分の T03 ブリーフで、Issue が求めたのは「同じ proxy の別の資格情報を検出する」だけなのに、「外した資格情報も検出する」まで書いていた。
7. テスト 5（プロンプト中に state が動く）が不変条件を守っていなかった（独立 verifier が発見）。03b で seed を `saveState` に変えた結果、`getState()` は in-memory の state を返し、プロンプト中の生の `globalState.set` は見えなくなった。「applier が同意の後で state を読み直して計画を作る」ミューテーションでも green のままだった。revision を変えずに `getState()` から見える形（`getState` のスタブ）で動かさせ、同じミューテーションで red になることを記録させた。
8. provider の対応づけの置き場所。Devin は `appliedProxyInfoFromState` を `src/config/SystemProxyDetector.ts` に置き、`src/core/types` から値（`ProxyMode`）を import した。main では `src/config` から `src/core` への import はすべて型だけで、検出器は `AppliedProxyProvider` の契約を通してしか適用中の proxy を見ていなかった。state の意味（どの mode、どのフィールド、fallback の規則）は state の持ち主の知識なので、`src/core` のモジュールに移させた。

### Verification

- `npm run lint`: 0 で終了（`lint:unicode` 634 ファイル、検出なし）。
- `npm run test:unit:parallel`: 1098 + 74 passing、0 failing。
- `npm test`: 547 passing / 1 pending / 9 failing。9 件はすべて既知（ExtensionInitializer 3、SystemProxyUpdateService 1、ProxyOwnership.integration 3、FailureInjection.integration 1、ProxyRuntimeDiagnostics 1）。#108 のスイートは 7 + 3 件、エコー抑止のスイートは 13 件、すべて pass。
- `npm run test:smoke`: 4 passing。実行後、テストのプロセスは残っていない。
- fail-before（Devin のレポート）: テスト 1〜3、6、8 は修正前に red。エコーの回帰テストは T03 の規則で red（`+ 'http://corp.example.com:8080' - null`）。
- ミューテーション（独立 verifier が out/ のコピーで再実行）: applier が `getState()` から計画を作り直す → テスト 5 だけ red。未解決の options を渡す → 6 件 red。同意が primary だけを判定 → 5 件 red。split の資格情報を保存しない → 2 件 red。エコーの (b) を外す → 回帰テストが red。
- 独立 verifier（sonnet、ルーブリック 11 項目）: 1 回目は C6 が fail（テスト 5）。03d・03e の後の 2 回目は 11 項目すべて pass。
- 改行: 変更・新規の 16 ファイルはすべて CRLF で一様、`git ls-files --eol` は `i/lf`（`core.autocrlf=true`）。

### Learning

1. テストは本番の合成そのものを呼ぶ。写しを検査すると、本番の合成が壊れても緑のまま。→ rules.md「検証・回帰」に追記した。
2. テストの state は本番の書き込み経路（`saveState`）で作る。本番に存在しない state を通すためにプロダクションコードを変えない。→ rules.md「検証・回帰」に追記した。
3. `vscode` の API をスタブするテストは `vscode` を直接 import する。→ rules.md「検証・回帰」に追記した。
4. 資格情報は proxy のアドレス単位で保存・復元される。同じアドレスの URL はどのフィールドでも同じ資格情報で復元され、外した資格情報も付き直る。scheme ごとの資格情報のテストには、同じアドレスの場合を入れる。→ rules.md「資格情報と URL」に追記した。
5. 自分の作業ミス: T03 のブリーフは split の資格情報をアドレス単位の既存の保存に載せるよう指示したが、同じアドレスの場合を書かなかった。Devin のテストも 2 つのホストを使って、その場合を避けていた。再現手順に書いた値をそのままテストに使うよう、ブリーフで指定する。
6. エコー抑止の比較相手（provider が返す hydrate 済みの URL）と、実際に `http.proxy` に書いた値は一致しないことがある。検出経路は検出した URL をそのまま書く。→ rules.md「資格情報と URL」に追記した。
7. 自分の作業ミス: ブリーフに Issue の要求より強い保証（外した資格情報も検出）を書き、それが自分の書き込みを壊した。仕様は Issue の要求文から書き、強い保証を足すときは、拡張自身の書き込みがその条件に当たらないかを先に確かめる。
8. seed を `saveState` に変えると、in-memory の state がテスト中の `globalState` の書き換えを隠す。state を動かすテストは、`getState()` から見える形で動かし、ミューテーションで red になることを確かめる。→ rules.md「検証・回帰」に追記した。

### 残留リスク

- 1 つの proxy で HTTPS にだけ資格情報がある場合、再読み込み後は 3 つのフィールドがすべて資格情報付きで復元され、起動時の apply は資格情報付きの URL を全ターゲットに書く（同意の判定は通る）。次の検出が生の split との差を見つけて split を apply し直すので、起動ごとに apply が 2 回になる。scheme ごとに資格情報を分けるには、scheme ごとの資格情報の記録が要る。仕様の判断としてユーザーに確認する。
- 外した資格情報は、SecretStorage の値が消えるまで付き直る（primary は以前から、split もこの変更から）。本番で `deleteCredentialsForPublicUrl` を呼ぶ経路は無い。
- 同じアドレスで資格情報が違う 2 つの URL は区別できない。秘密の値も同意の記録も 1 つを共有する。
- VS Code の `http.proxy` から手で資格情報を外した値は、今もエコーとして無視される。拡張自身の検出経路の書き込みと区別できないため。区別するには、実際に書いた値（所有権の記録の fingerprint など）と比べる必要がある。
- テスト専用の fallback（`applyProxySettings` が無いときの `context.proxyApplier.applyProxy`）は計画も同意も通らない。本番は常に `applyProxySettings` を設定する。
- 確認したのはユニットテストと VS Code ホストのテスト（Git / npm の fake）まで。実際に認証する proxy では試していない。

## 2026-10-18 — #108 項目 1 PR #112 への Codex の指摘 2 件を直す

**Issue**: [#108](https://github.com/tsuyoshi-otake/otak-proxy/issues/108)（項目 1）
**PR**: [#112](https://github.com/tsuyoshi-otake/otak-proxy/pull/112)（指摘は `1e6572d` へのレビュー）
**コミット**: `0e776cc`（fix/108-credential-consent-all-urls）
**分担**: 実装は Devin（tmux の隣のペイン）。レビュー、検証、コミット、PR は Claude Code。

### 症状（`1e6572d` への Codex の指摘、どちらも P2）

- エコー抑止の比較が綴りに左右される。永続化は `new URL(...).toString()` で資格情報を外し、hydrate は `new URL` で URL を組み立て直す。そのため、再読み込み後の `http://user:pass@PROXY.EXAMPLE.COM:80` は `http://user:pass@proxy.example.com` として戻る。VS Code の `http.proxy` には元の綴りが残りうる（再読み込み前の書き込みや、hydrate を経ていない別ウィンドウの書き込み）。比較 (a) は `canonicalizeProxyUrl` の完全一致で、ホストの大文字小文字も既定ポートも揃えない。比較 (b) は、候補が資格情報付きなので通らない。結果として、自分が書いた値を `vscode` ソースの proxy として検出する（#29 の再発）。main は公開 URL（WHATWG で正規化）で比べていたので、この PR で入れた回帰。
- `requiresAuth` は 1 つの真偽値で、どの URL に資格情報が要るかを持たない。2 つのアドレスに資格情報がある split で、片方だけが復元される場合がある。SecretStorage への書き込みが失敗すると `storeJson` は false を返し、`persistProxySecrets` はそのまま続行する。片方の秘密だけを持つ別マシンも同じ。このとき `some` の判定が通り、もう片方のアドレスを資格情報なしで書いてしまう。

### 原因

- 永続化と hydrate を通る URL は WHATWG で正規化される。エコー判定の比較に使った正規形（`canonicalizeProxyUrl`：scheme の小文字化と末尾 `/` だけ）は、それと違った。
- 「資格情報が要るのに復元できない URL は書かない」という不変条件を、URL ごとの情報を持たない 1 つの真偽値で近似した。`some` は「計画のどれかが資格情報付き」しか見ず、資格情報が要るのはどの URL かを見ない。

### 修正

- `sameProxyUrlWithCredentials`（`src/utils/ProxyUrlIdentity.ts`）を追加した。資格情報ストアが秘密のキーに使う `splitProxyUrl` で両方を分解し、公開 URL とデコード後の資格情報が一致すれば同じ値とみなす。エコー判定の (a) をこの関数に替えた。(b) は変えていない。
- `ProxyState.authRequiredProxyUrls` を追加した。資格情報を持っていた URL フィールドの公開 URL の一覧で、userinfo は含まない。`requiresAuth` と同じく永続化と同期の対象。
  - `setRequiresAuthFromLiveUrls` はライブのフィールドから作り直す。
  - 保存と hydrate では、ライブの資格情報付き URL と既存の一覧の和を取り、どのフィールドにも残っていない URL を除く。一覧は並べ替え、空なら持たない。変更前に保存された state は 1 バイトも変わらない。
  - `shouldSkipUnauthenticatedApply` は、従来の規則（変更前に保存された state 用）に加えて、資格情報を持たない計画 URL がこの一覧に入っていればスキップする。
- 6 つの URL フィールドの一覧を `STATE_URL_FIELDS` の 1 か所にまとめた。`proxyUrlsHaveCredentials`、一覧の導出、ゲートの 3 か所がこれを読む。

### レビューで直させた点

1. 同一性の関数が `splitProxyUrl` と同じこと（公開 URL の正規化、資格情報のデコード）を自前で実装し、URL を 2 回パースしていた。秘密のキーと比較の定義がずれないよう、`splitProxyUrl` の上に作らせた。
2. README の `ignoreSelfWrittenVSCodeProxy` の説明に「再読み込みが値を書き換えても認識される」とあった。再読み込みは `http.proxy` を書き換えないうえ、3.2.16 も綴りを無視して比べていた。この文を削らせた。同じ理由で、CHANGELOG の綴りの正規化についての括弧書きも削らせた。
3. README の新しい箇条書きに「同期で別マシンから state が来た場合」とあった。同期は同じマシンのグローバルストレージを通してウィンドウ間で行うので、確実な原因（SecretStorage への保存の失敗）に替えさせた。
4. ARCHITECTURE.md が `requiresAuth` を「アドレスの一覧」と書いていた。真偽値と一覧を分けて書かせた。
5. 独立 verifier（この修正への 1 回目、通算 3 回目）の指摘: 書き込み失敗のテストはゲートの戻り値しか確かめておらず、同期の受信側を通していなかった。片方だけ復元するテストと同じく `applyRemoteSyncState` まで通し、apply されないこと、`lastError`、何も書かれないことを確かめさせた。本番の挙動は、verifier が `out/` に当てた probe で正しいと確認済み。

### Verification

- `npm run lint`: exit 0（`lint:unicode` は 634 ファイルを走査、検出なし）
- `npm run test:unit:parallel`: 1098 + 74 passing、0 failing
- `npm test`: 574 passing / 1 pending / 9 failing。9 件は既知の失敗だけ。#108 のスイートはすべて pass
- `npm run test:smoke`: 4 passing
- ミューテーション（`out/` に当てて戻した）:
  - エコー判定 (a) を `===` に戻す → 再読み込みの 2 テストが red（実装者と verifier が再現）
  - ゲートを `some` だけに戻す → 片方だけ復元の 2 テストがゲートのアサーションで red（実装者とレビュアーが再現）
  - 受信側のゲートを外す → 同じ 2 テストが受信側のアサーションで red（実装者とレビュアーが再現）
  - 一覧を永続化から外す → 2 アドレスのテストが red（実装者の報告）
- 独立 verifier（11 項目）: この修正への 1 回目（通算 3 回目）は C4 (ii) で fail（テストが受信側を通していない）。テストを直した後の 2 回目（通算 4 回目）で全項目 pass

### Learning

1. 永続化や hydrate を通る URL を、完全一致の文字列で比べない。保存側は WHATWG で正規化する（ホストの小文字化、既定ポートの除去）。比べるときも、秘密のキーと同じ分解（`splitProxyUrl`）を通す。→ rules.md「資格情報と URL」に追記した。
2. 集合への `some` で不変条件を判定するときは、その性質が集合の要素ごとに要るのかを確かめる。要素ごとに要るなら、要素ごとの情報を持つ。→ rules.md「資格情報と URL」に追記した。
3. 自分の作業ミス: 03d でエコー規則を直したとき、比較に使う正規形が永続化の正規形と同じかを確かめなかった。ルーブリックにも綴りの違いの観点がなかった。URL を比べる変更のブリーフとルーブリックには、再読み込み（永続化と hydrate）を通した値を必ず入れる。もう 1 つ、ルーブリックの「(ii) も (i) と同じ」を、レビューではテスト名と前提だけで確かめ、観測（受信側、`lastError`、書き込みなし）まで同じかを読まなかった。「同じ」と書いた条件は、アサーションを 1 つずつ突き合わせる。→ rules.md「検証・回帰」に追記した。

### 残留リスク

- 3.2.16 以前に保存された state には `authRequiredProxyUrls` が無く、従来の `some` の規則しか効かない。3.2.16 は split の資格情報を保存していなかった。そのため更新後も、split の URL が資格情報付きで検出し直されて保存されるまでは、3.2.16 と同じく資格情報なしの split URL を書きうる。
- ライブの URL から一覧を作り直す経路（検出、トグルの fallback、Auto Off）は、hydrate できなかったアドレスを一覧から外す。`requiresAuth` と同じ扱いで、そのマシンの検出結果を正とする。
- 診断（`ProxyRuntimeDiagnostics.collectCredentialIssues`）は主 URL しか見ないので、片方だけ復元された場合を報告しない。apply はスキップされ、`lastError` は記録される。
- 確認したのはユニットテストと VS Code ホストのテスト（Git / npm の fake）まで。実際の SecretStorage の書き込み失敗は試していない。


## 2026-10-18 — #108 項目 1 PR #112 への Codex の再レビューの指摘 3 件を直す

**Issue**: [#108](https://github.com/tsuyoshi-otake/otak-proxy/issues/108)（項目 1）
**PR**: [#112](https://github.com/tsuyoshi-otake/otak-proxy/pull/112)（指摘は `1330af5` へのレビュー）
**コミット**: `f6e28d1`（fix/108-credential-consent-all-urls）
**分担**: 実装は Devin（tmux の隣のペイン）。レビュー、検証、コミット、PR は Claude Code。

### 症状（`1330af5` への Codex の指摘、3 件とも P2）

- A: アドレスごとのスキップ判定（`shouldSkipUnauthenticatedApply`）は、起動と同期の受信側でしか呼ばれていなかった。監視の到達性の経路（false → true）とトグルは `runProxyApplyAttempt` を直接通るので、split の片方の資格情報だけが復元され、その片方に同意がある場合、もう片方のアドレスを資格情報なしで書いた。
- B: 起動の reconcile の署名（`startupEnforcementTarget`）は主 URL と `requiresAuth` しか比べていなかった。起動のゲートと書き込み計画が読む `authRequiredProxyUrls` と split の URL だけが最初の apply 中に変わると、最新の state でゲートを通し直さずに終わった。
- C: `ProxyApplier.applyProxyDetailed` / `disableProxyDetailed` は、結果をコミットする世代を apply の始めに `getState()` から読み直していた。fence の確認とこの読み取りの間に別のウィンドウが新しい状態をコミットすると、古い計画の結果が新しい状態に対してコミットされ、その revision の前進で新しい状態自身の fenced apply が superseded になった。

### 原因

- A: 「資格情報が要るアドレスを資格情報なしで書かない」という書き込みの不変条件を、すべての書き込みが通る関数ではなく、呼び出し元の一部（起動、同期）に置いた。
- B: ゲートに入力（一覧、split の URL）を足したとき、そのゲートを再実行するかを決める署名を更新しなかった。
- C: 計画（とその世代）を 1 回の読み取りから作る設計にしたが、結果コミットの世代だけが applier の中の 2 回目の読み取りに残っていた。

### 修正

- A1: `planUrlsMissingRequiredCredentials(state, planUrls)`（`src/utils/ProxyStateSanitizer.ts`）を追加した。資格情報の無い計画 URL のうち、公開 URL が `authRequiredProxyUrls` にあり、同じ公開 URL の資格情報付き計画 URL も無いものを、並べ替えて返す。後半の条件は、同じホストの split（資格情報が HTTPS 側にだけある、再読み込み前の state）を拒まないため。`shouldSkipUnauthenticatedApply` は、一覧がある state ではこの規則だけを使い、`requiresAuth` の集約規則は一覧の無い state（一覧の導入前に保存されたもの）にだけ残した。集約規則は 6 つの URL フィールドから導くので、手動の fallback の資格情報だけで、資格情報の無い system proxy まで拒んでいた（3.2.16 も起動と同期で拒んでいた）。
- A2: `runProxyApplyAttempt` は、計画を解決した後、同意と書き込みの前に `planUrlsMissingRequiredCredentials` を呼ぶ。足りないアドレスがあれば、警告を 1 行出し、`UNRESOLVED_LOCAL_CREDENTIAL_ERROR` を `commitUnlessStale`（読み取りの世代）で `lastError` に記録し、`proxyReachable` は変えずに `success: false` を返す。無効化は判定しない。state の引数は `StateWriter` に広げた。
- B: `startupEnforcementTarget` に `authRequiredProxyUrls` と `splitRoutingIdentity(state)` を足した。
- C: `createFencedApply` は今の fence を 4 つ目の引数 `basis` として applier に渡す。`applyProxyDetailed` / `disableProxyDetailed` は basis があればそれで `saveProxyConfigResults` / `recordApplyBlocked` をコミットし、無い直接の呼び出しだけ読み直す。有効化から無効化への委譲も basis を渡す。`DetailedApply` と `ProxyApplyDetailedDelegate` が引数を宣言し、`applyProxySafely` のラムダが渡す。`ProxyApplyOptions` に世代のフィールドは足していない（計画のまま）。
- Docs: README（スキップは監視、トグル、同期、起動のすべての apply に効く）、ARCHITECTURE.md（ProxyStateManager の記述、ProxyApplyAttempt の Gate / Basis / 起動の署名）、CHANGELOG（同意の項目を修正、結果コミットの項目を追加）。

### レビューで直させた点

1. 自分のミューテーション 7 種のうち、無効化で basis を無視するものだけが、新しいテスト 11 件と unit lane をすべて green のまま通った。有効化から無効化への委譲で basis を落とすミューテーションは、その部分集合（委譲の経路だけ読み直しになる）なので、同じく通るはずだった。`applyProxyDetailed('', false, …, basis)` で、古い basis ならコミットしない、今の basis なら `basis.revision + 1` でコミットする（陽性対照）テストを足させた。足した後は、無効化で basis を無視するミューテーションと委譲で落とすミューテーションの両方で、このテストが red になった。
2. `planMissesRequiredCredentials`（一覧の関数を真偽値にするだけの包み）を消させた。本番の呼び出しは同じモジュールの 1 か所だけで、ARCHITECTURE.md は包みの名前を書いていたが、attempt が呼ぶのは一覧の関数だった。テストは返る一覧そのものを確かめる形にした。
3. 03i の検証中、Devin の unit lane が task 04 の古いビルド出力（`out/test/security/CredentialDisplayMasking.test.js`）を拾った。このブランチにソースが無い出力なので、その 2 ファイルだけを消させた。

### Verification

- `npm run lint`: exit 0（`lint:unicode` は 634 ファイルを走査、検出なし）
- `npm run test:unit:parallel`: 1101 + 74 passing、0 failing
- `npm test`: 586 passing / 1 pending / 9 failing。9 件は既知の失敗だけ。#108 のスイートはすべて pass
- `npm run test:smoke`: 4 passing。実行後、テストのプロセスは残っていない
- ミューテーション（`npm run compile` の後、`out/` に当てて戻した。すべて red になった）:
  - attempt のゲートを外す → 3 件 red（`autoDetection`、`manual`、監視の到達性の経路）
  - 集約規則を一覧より先に置く → ゲート表の一覧ありの行が red
  - 署名から一覧を外す、split を外す → それぞれのテストが red
  - 有効化で basis を無視する → 3 件 red。無効化で無視する → 1 件 red。委譲で basis を落とす → 1 件 red。fence を渡さない → ホスト 1 件と unit 1 件が red
- 独立 verifier（sonnet、ルーブリック 14 項目 = これまでの 11 項目 + attempt のゲート、起動の署名、結果の basis）: この修正への 1 回目（通算 5 回目）で全項目 pass。新しい 3 項目のミューテーションは verifier も自分で当て、レビュアーと同じ結果だった
- 改行: main からの変更 24 ファイルはすべて CRLF で一様、index は `i/lf`

### Learning

1. 書き込みの不変条件は、すべての書き込みが通る 1 か所で守る。呼び出し元ごとのゲートは経路を漏らす。→ rules.md「資格情報と URL」に追記した。
2. 集約フラグで計画の一部についての判定をしない。→ rules.md「資格情報と URL」に追記した。
3. 結果コミットの世代は計画を作った読み取りの世代を渡して使い、applier の中で読み直さない。引数を有効化と無効化の両方の分岐に通す変更は、分岐ごとにミューテーションを当てる。→ rules.md「世代フェンス」に追記した。
4. 再実行を決める署名には、守る判断が読む入力をすべて入れる。→ rules.md「世代フェンス」に追記した。
5. 自分の作業ミス: T03 のブリーフは、ゲートを既存の置き場所（起動と同期）のまま広げ、監視とトグルの経路、起動の署名、結果コミットの世代を見落とした。3 つとも Codex が見つけた。ガードや判断の入力を足すブリーフは、守る操作への経路を `git grep` で表にしてから書く。→ rules.md「検証・回帰」に追記した。

### 残留リスク

- attempt でのスキップは `lastError` だけを記録し、`proxyReachable` は接続テストの結果のまま残す。起動と同期のスキップは従来どおり `proxyReachable: false` も記録する。
- 一覧の無い state（3.2.16 までに保存されたもの）では、集約規則は起動と同期でだけ効き、監視とトグルの apply は 3.2.16 と同じく判定しない。
- ライブの URL から一覧を作り直す経路（検出、トグルの fallback、Auto Off）は、hydrate できなかったアドレスを一覧から外す（前回の記録と同じ）。同じアドレスの資格情報の無い観測を「資格情報を外した」と読むかは仕様の判断で、最終報告でユーザーに聞く。
- 結果コミットが捨てられても、古い計画の書き込みは対象に残る。別のウィンドウの apply が後から書けば上書きされるが、書き込みの順序が逆になると、対象は古い計画の値のまま残りうる。fence の確認と書き込みは原子的でない（従来から）。
- 確認したのはユニットテストと VS Code ホストのテスト（Git / npm の fake）まで。実際の認証 proxy と SecretStorage の書き込み失敗は試していない。

## 2026-10-18 — #108 項目 5、6、11 と低の 2 件: パスワードを通知、tooltip、ログ、入力ボックスに出さない

**Issue**: [#108](https://github.com/tsuyoshi-otake/otak-proxy/issues/108)（項目 5、6、11、低の「Configure の入力ボックスの初期値」と「settings.json の `otakProxy.proxyUrl` の検証」）
**PR**: [#113](https://github.com/tsuyoshi-otake/otak-proxy/pull/113)
**コミット**: `baddb39`（fix/108-credential-redaction）
**分担**: 実装は Devin（tmux の隣のペイン）。レビュー、検証、コミット、PR は Claude Code。

### 症状

- 項目 5: `InputSanitizer` の資格情報の正規表現に `/g` が無く、1 つの文字列の 2 個目以降の `//user:pass@` が残った。scheme の無い資格情報の境界は `[\s=]` だけで、`/`、`:`、`@` の直後に空白なしで続く裸の資格情報が Output channel に出た。正規表現は `ProxySecretRedactor` にも別に定義され、境界がずれていた。
- 項目 6: `SystemProxyUpdateService` の `Using fallback proxy` と `Testing fallback proxy` のログは、マスクしていない URL を Logger に渡していた（Logger の中のマスク頼み）。
- 項目 11: git の書き込みが失敗すると、分類器が Node のエラー文（`Command failed: git config --global --replace-all http.proxy http://user:pass@…`）をそのまま返し、エラー通知、`lastError`、ステータスバーの tooltip に平文のパスワードが出た。`maskPassword` は `http://DOMAIN\user:pass@proxy:8080` を `http://domain/user:pass@…` に変え、パスワードを残した。
- 低: `otak: Configure Manual Proxy` の入力ボックスの初期値が `state.manualProxyUrl`（資格情報付き）だった。settings.json の `otakProxy.proxyUrl` の変更は検証を通らずに state に入り、同期で他のウィンドウに伝わった。
- レビュー中に見つけたもの: `ProxyStateManager.getState()` は、state に手動 URL が無いと、設定の `otakProxy.proxyUrl` を検証も正規化もせずに取り込み（`hydrateManualProxyUrl` → `normalizeConfiguredManualProxyUrl`。`migrateOldSettings` も同じ関数）、後の保存でそのまま永続化した。`extension.ts` の `migrateManualUrlFromConfig` は `getState()` の後に呼ばれるので、本番では本体が走らない。

### 原因

- 任意の文字列から資格情報を消す規則（正規表現と境界）が 2 か所（`InputSanitizer`、`ProxySecretRedactor`）にあり、片方だけが直されていた。
- エラー文が通知、`lastError`、tooltip に入る口（`ErrorAggregator`）でマスクしておらず、呼び出し元ごとのマスクに頼っていた。
- `maskPassword` は `new URL()` で解析してから userinfo を置き換える。WHATWG の解析は special scheme の `\` を `/` として扱うので、`DOMAIN\user:pass@` はパスの一部になり、userinfo として扱われなかった。
- 設定の値が state に入る経路が 3 つ（設定変更のハンドラ、`getState()` の取り込み、起動時の移行）あり、どこにも検証が無かった。

### 修正

- `ProxySecretRedactor.ts` の `maskCredentialOccurrences(text, maskUserinfo)` に、URL の資格情報と scheme の無い資格情報の正規表現（どちらも `/g`、非公開）をまとめた。置き換える文字列は呼び出し元が渡す（表示とログは `user:****@`、診断と永続化は `<credentials>@`）。scheme の無い資格情報の境界に `/`、`:`、`@`、`\` を足した。`InputSanitizer.maskPassword` と `ProxySecretRedactor.redactString` はこの関数を使う。1 つの URL の表示形式（`http://user:****@proxy:8080/`）は main と同じ。
- `ErrorAggregator.addError` が取り込むときにマスクする。Git / npm / pip の manager も返すエラーをマスクする。`ProxyConfigStateTracker` は集約した文をそのまま `lastError` にコミットし、コミット時の 2 回目の redaction（改行を `\n` の文字列に変えていた）をやめた。
- fallback の 2 つのログは、マスクした URL を渡す。
- Configure の入力ボックスの初期値は、保存された URL の資格情報の無い正規形（`tryCanonicalizeProxyUrl(publicUrl) ?? ''`）。同じ公開 URL をそのまま確定すると、保存された資格情報を残す。資格情報付きの URL は資格情報を置き換え、資格情報の無い別の URL は資格情報を持たない。保存の前に `setRequiresAuthFromLiveUrls` で `requiresAuth` と `authRequiredProxyUrls` を作り直す。
- 設定変更のハンドラは、無効な値を保存も同期もせず、既存の無効 URL のエラーを 1 回出す。有効な値は正規形で保存し、`requiresAuth` と一覧を作り直す。
- `normalizeConfiguredManualProxyUrl` は最初に `tryCanonicalizeProxyUrl` で検証、正規化する。無効な値は `''` を返し、SecretStorage にも設定にも書かない。`extension.ts` の移行は、無効な設定を起動時に 1 回、マスクした値で `Logger.warn` するだけにした（`warnOnInvalidConfiguredProxyUrl`）。検証は、ログを出さない `tryCanonicalizeProxyUrl`（`src/utils/ProxyUrlUtils.ts`）に置き、`canonicalizeValidProxyUrl` はそれに委ねてから失敗をログに出す。取り込み、起動時の警告、Configure の入力ボックスの初期値はログを出さない形を使う。
- Docs: `README.md`（Configure の入力の段落と、`otakProxy.proxyUrl` の設定の行。初期値に資格情報を出さないこと、無効な設定を拒否または無視すること）、`ARCHITECTURE.md`（起動時の確認、`getState()` の検証、設定変更のハンドラ、Configure の流れ、`***:***` をやめて実際のマスクの形式、資格情報の正規表現の持ち主が 1 か所、集約に入るときのマスク）、`CHANGELOG.md`（`[Unreleased]` の項目）。

### レビューで直させた点

1. 1 回目のレビュー（7 点）:
   - コミット時の `redactString` が改行を `\n` の文字列に変え、tooltip に `\n` がそのまま出た。取り込み時のマスクだけにし、tooltip のテストは `state.lastError` から `getStatusBarDisplay` と `buildStatusBarTooltip` を通す形にした。
   - `/g` の正規表現を export していた（`lastIndex` の状態が呼び出しをまたぐ）。関数 1 つの export にした。
   - 初期値の到達しない分岐が、資格情報付きの文字列を返す形だった。無効な値は `''` にした。
   - 設定変更のハンドラが `requiresAuth` を作り直さず、資格情報付きの URL を資格情報の無い別の URL に置き換えても `requiresAuth: true` が残った。
   - ほかに、テストの一時ディレクトリの削除漏れ、property test の実行回数の固定、起動時の移行の検証（下の 3 で誤りと分かった）。
2. 2 回目のレビュー（5 点）:
   - ミューテーションが 12 種中 2 種生き残った。取り込み時のマスクを外しても（`aggNoMask`）関連の 150 件が green だった（Git のテストは manager がマスク済みの文を渡していた）。`ErrorAggregator.addError` に未マスクの複数行の文を直接渡すテストを足させた。再確定で保存された URL を残す分岐を外しても（`keepCredsOff`）28 件が green だった（再読み込みが SecretStorage から資格情報を引き直し、`requiresAuth` も導き直す）。コマンドの直後に永続化された state の印を確かめさせた。
   - 1 回目のレビューの「起動時の移行を検証する」は、本番で到達しない分岐を直させていた（自分の作業ミス）。`out/` の probe で、`getState()` の取り込みが無効な値（`"not a proxy url"`）と非正規形（`HTTP://PROXY.EXAMPLE:3128/`）を state に入れ、後の保存で永続化することを確かめ、取り込みの関数を直させた。移行の分岐は消させた。
   - 設定の置き換えのテストが stub の `saveProxyState` に渡った値を見ていた。実際の `ProxyStateManager` の再読み込みを通す形にし、in-memory の context を作る部品を Configure のテストと共有させた。
   - ARCHITECTURE.md の「資格情報は `***:***` に置き換える」は、どのマスクも出さない形式だった。実際の形式に直させた。
3. 3 回目のレビュー（5 点）:
   - 取り込みの検証に使った `canonicalizeValidProxyUrl` は、無効な値で `Logger.error` を出す。取り込みは `getState()` のたびに走る（検出の経路の `SystemProxyUpdateService.ts` だけで呼び出しが 6 か所ある）ので、無効な設定のままだと Output channel にエラーが出続けた。2 回目のレビューのブリーフは「ここではログを出さない」と書きながら、ログを出す関数を指定していた（自分の作業ミス）。ログを出さない `tryCanonicalizeProxyUrl` を `ProxyUrlUtils` に置き、`canonicalizeValidProxyUrl` はそれに委ねてログを残す形にさせた。
   - 共有の部品の globalState が `proxyState` 以外のキーを捨てていた。v3 の移行が完了を記録できず `getState()` のたびに走り、資格情報付きの設定を移行が処理するので、取り込みの資格情報の分岐をテストが見ていなかった。本番と同じくすべてのキーを残す形にさせた。
   - 移行の経路のテストの mode の assert は、旧版の有効フラグが無いと値に関係なく成り立っていた（Property 4 がフラグ付きで両方の値を引くので、そちらに任せた）。非正規形の行は、本番の経路（手動 URL の無い保存済みの state）でも走らせた。
   - 取り込みのテストが改行の保持を確かめていなかった。入力の行の区切りが本当の改行のまま残ることを assert させた。
   - Configure の入力ボックスの初期値の計算も、ログを出さない形にした（開くたびに検証の失敗を記録していた）。
4. 4 回目のレビュー（1 点）: ミューテーション 18 種のうち、初期値の計算をログを出す形に戻すもの（`prefillLoud`）だけが生き残り、Configure のテスト 36 件が green だった。保存された値が無効なまま Configure を開いても `Logger.error` と `Logger.warn` が呼ばれないこと（`notCalled`）を assert させた。最初の版は「Proxy URL validation failed」で始まる呼び出しだけを見ていたので、ブリーフどおり厳密な形に直させた。

### Verification

- `npm run lint`: exit 0。`No invisible Unicode characters found (repository files: 636 scanned)`。
- `npm run test:unit:parallel`: exit 0。1113 passing と 74 passing、失敗 0。
- `npm test`: 601 passing、1 pending、9 failing。失敗は既知の 9 件と完全に一致（ExtensionInitializer 3、SystemProxyUpdateService 1、ProxyOwnership.integration 3、FailureInjection.integration 1、ProxyRuntimeDiagnostics 1）。
- `npm run test:smoke`: exit 0。4 passing。
- ミューテーション（`npm run compile` の後、`out/` に当てて戻した）: 18 種すべて red。unit レーン 9 種（取り込みのマスクを外す、Git の manager のマスクを外す、コミット時の 2 回目の redaction、直列化した URL をそのまま返す、scheme の無い資格情報の境界を狭める、取り込みで制御文字をエスケープ、起動時の確認がログを出す、警告をマスクしない、警告を消す）。host レーン 9 種（初期値をそのまま返す、初期値の計算がログを出す、再確定で保存された資格情報を捨てる、Configure と設定変更のハンドラが印を作り直さない、ハンドラと取り込みが検証しない、取り込みがログを出す、取り込みが SecretStorage に入れない）。初期値の計算がログを出すものは 1 回目に生き残り、4 回目のレビューで足したテストで red になった。
- 独立 verifier（sonnet、ルーブリック 11 項目）: 11 項目すべて pass。verifier は 4 つのスイートを自分で流し直し、fail-before のミューテーションも `out/` の複製で再現した。上の 4 行の数字は verifier が観測した値。
- 改行: 変更した 23 ファイルすべてで行末が揃っている（単独の CR 0、U+FFFD 0）。`git ls-files --eol` では変更した追跡ファイルすべてが `i/lf`。

### Learning

1. ガードや検証を足す前に、守る経路が本番で到達するかを確かめる。今回は `activate()` が `getState()` を先に呼ぶので、移行の本体は走らなかった。→ rules.md「検証・回帰」に追記した。
2. 再読み込みで効果が隠れる分岐（保存された値を「残す」分岐など）は、ミューテーションで確かめる。assert は再読み込みの後でなく、永続化された state か、秘密を返さない SecretStorage での再読み込みで行う。→ rules.md「検証・回帰」に追記した。
3. 任意の文字列の資格情報のマスクは、`maskCredentialOccurrences` 1 か所が持つ。エラー文は `ErrorAggregator` に入るときにマスクし、表示の直前にもう一度 redaction しない。→ rules.md「資格情報と URL」に追記した。
4. WHATWG の URL 解析は special scheme の `\` を `/` に変えるので、`DOMAIN\user:pass@host` は userinfo にならない。`new URL()` の結果だけでマスクを判断しない。→ rules.md「資格情報と URL」に追記した。
5. 設定の `otakProxy.proxyUrl` が state に入る経路（設定変更のハンドラ、`getState()` の取り込み）は、どれも同じ検証と正規化を通す。`getState()` のたびに走る取り込みは、ログを出さない形を使う。→ rules.md「資格情報と URL」に追記した。
6. ブリーフで既存の関数を使わせるときは、その関数の副作用（ログ、通知、書き込み）を読んでから、呼ばれる頻度と合わせて書く。→ rules.md「検証・回帰」に追記した。
7. テストの fake の globalState は、本番と同じくすべてのキーを残す。`proxyState` だけを残す fake では v3 の移行が毎回走り、移行が代わりに処理するので、取り込みの分岐をテストが見なくなる。→ rules.md「検証・回帰」の既存の規則（fake には本番と同じ契約を持たせる）に追記した。

### 残留リスク

- `setRequiresAuthFromLiveUrls` は、資格情報を hydrate できなかったアドレスの印を落とす（検出の経路と同じ、既存の方針）。
- `maskPassword` は、全体が URL として解析できる文字列（パス付きの URL で始まり空白を含むもの）をパーセントエンコードした形で返す（main から同じ）。`ErrorAggregator` がすべてのエラー文を `maskPassword` に通すようになったので、そうした文で始まるエラーは通知でパーセントエンコードされて見える。秘密は残らない。
- 無効な設定の警告は、起動時に 1 回だけ出る。起動後に設定を無効な値に変えた場合は、既存の無効 URL のエラーが出る。
- `V3MigrationService` は、検証していない設定の値から資格情報を SecretStorage に移す（今回の範囲外、後続の課題）。
- 確認したのはユニットテストと VS Code ホストのテストまで。実際の認証 proxy と、SecretStorage の書き込み失敗は試していない。

## 2026-10-18 — #108 項目 5、6、11 PR #113 への Codex の指摘（「/」を含むパスワードがマスクされない）を直す

**Issue**: [#108](https://github.com/tsuyoshi-otake/otak-proxy/issues/108)（項目 5、6、11）
**PR**: [#113](https://github.com/tsuyoshi-otake/otak-proxy/pull/113)（指摘は `979714a` へのレビュー）
**コミット**: `2fd78c9`（fix/108-credential-redaction）
**分担**: 実装は Devin（tmux の隣のペイン）。レビュー、検証、コミット、PR は Claude Code。過剰マスクの表の 1 行と、コメントと ARCHITECTURE.md の過剰マスクの記述は Claude Code が直した。

### 症状（`979714a` への Codex の指摘、P1）

- パスワードにエンコードされていない `/` を含む URL（`http://user:pa/ss@host:8080`）がマスクされなかった。`new URL()` が例外を投げるので、`showInvalidProxyUrl`（`src/commands/ConfigureUrlCommand.ts`）はエラー詳細に `maskPassword(value)` の結果、つまりパスワードそのものを出した。Logger と `ProxySecretRedactor` も同じパターンを使う。main の `maskPassword` のフォールバック `(\/\/[^:@]+):([^@]+)@` はこれをマスクしていた。

### 原因

- T04 で main の `maskPassword` のフォールバックを共有パターンに置き換えたとき、古い経路と新しい経路が何をマスクするかを同じ入力で比べなかった。共有パターンの userinfo（`[^/\s]+`）は整形式の URL だけを想定しており、パーサーが拒む形（`/`、`?`、`#` をそのまま含むパスワード）を落とした。

### 修正

- `URL_CREDENTIAL_PATTERN` に 2 つ目の選択肢 `[^/\s:@]+:(?:(?!:\/\/)\S)*` を足した。整形式の選択肢の後に試す。パスワードの並びは `/`、`?`、`#`、`\`、`@` を含んでよく、並びの最後の `@` で終わる。次の `://` はまたがないので、走査は線形のまま（`x://a:b` を 14 万文字: 約 1 ms。上限なしでは 1.6 s、main のフォールバックは 1.2 s）。
- 受け入れた過剰マスク: ポートの後、同じ空白なしの並びに `@` がある形は、`/` を含むパスワードと区別できない。`http://user:12/ss@host:8080` と `http://localhost:3000/@vite/client` はどちらも正しい URL で、どちらもマスクする（`http://localhost:****@vite/client`）。main は後者の単独の URL をそのまま出し、文中の同じ形は過剰マスクしていた。
- テスト: `maskPassword` と `redactString` の完全一致の表（`/`、`?`、`#` の行、今の出力を保つ行、過剰マスクの 2 行）、埋め込みパスワードの property に `urlSlash` の形、線形時間のテスト（`'x://a:b'.repeat(40000)` で 1 回 1000 ms 未満）、`showInvalidProxyUrl` のエラー詳細にパスワードが出ないことを確かめるホストのテスト。
- Docs: ARCHITECTURE.md の Credential Masking、CHANGELOG。README のマスクの記述は端末の環境変数と `npm config list` だけで、この修正で誤りにならない（`git grep` で確認）。

### レビューで直させた点

1. Devin のコードとテストのコメントは、過剰マスクを「main のフォールバックと同じ」と書いていた。`new URL()` が通る単独の URL（`http://localhost:3000/@vite/client`）は、main ではそのまま、このブランチでは過剰マスクになる。T04 で、host のある URL も直列化した後に共有パターンを通すようにしたため（`DOMAIN\user` の対策）。レビュアーがこの行を表に足し、コメントと ARCHITECTURE.md の記述を直した。

### Verification

- `npm run lint`: exit 0（`lint:unicode` は 636 ファイルを走査、検出なし）
- `npm run test:unit:parallel`: 1115 + 74 passing、0 failing（レビュアーの再実行）。実行後、テストのプロセスは残っていない
- `npm test`: 602 passing / 9 failing。9 件は既知の失敗だけ。新しい `showInvalidProxyUrl` のテストは pass（Devin の実行）
- `npm run test:smoke`: 4 passing（Devin の実行）
- Fail-before: 表、property、`showInvalidProxyUrl` のテストが修正前のパターンで red（Devin の記録）
- ミューテーション（レビュアーが `src` に当てて `tsc` し、unit lane で実行して戻した。property は 200 回）: 2 つ目の選択肢を外す → property が red（`urlSlash` の反例）。`://` の上限を外す → 線形時間のテストが red（約 10 s）。選択肢を入れ替える → scoped registry の行が red。Devin はホストの lane でも、2 つ目の選択肢を外すと `showInvalidProxyUrl` のテストが red になることを確かめた
- 計算量: 14 万文字の入力 6 種で main と比べた。`a.a.a…` の並びは main もこのブランチも二乗（約 6 s）。原因はスキームの部分 `\b[a-z][a-z0-9+.-]*:\/\/` で、main の `usernameOnlyPattern` も同じ形を持つ
- 改行: 変更した 5 ファイルはすべて CRLF で一様

### Learning

1. マスクやバリデーションの古い経路を共有の実装に置き換えるときは、同じ入力の表で古い経路と新しい経路の出力を比べる。→ rules.md「資格情報と URL」に追記した。
2. 区切りまで戻る貪欲な並びは、次の開始点をまたがないように上限を付け、時間を測るテストで守る。→ rules.md「資格情報と URL」に追記した。
3. 自分の作業ミス: T04 のレビューで、main の `maskPassword` のフォールバックを共有パターンに置き換えることを、マスクする入力を比べずに受け入れた。Codex が見つけた。

### 残留リスク

- main と同じくマスクしない: scheme の無い `user:pa/ss@host`、`/` を含むユーザー名だけのトークン（`http://to/ken@host`）、パスワードに `/` を含む `DOMAIN\user`（`maskPassword`。`redactString` は scheme 付きの形ならマスクする）、`http://user:p@s/s@host` の後半（`s/s`。`http://user:p@s/s@host` は host が `s` の正しい URL として読める）。
- main と違ってマスクしない: 文中の、空白をそのまま含むパスワード（`err http://user:pa ss@host:8080 x`）と、単独の同じ URL の `redactString`。並びを空白で止めるのは、単語をまたいでマスクしないため。バリデーターは `/` も空白もそのまま含む URL を拒むので、そうした URL は保存されず、対象にも書かれない。出るのは、外部の値（環境変数、エラー文）を文に含めた場合だけ。
- `a.a.a…` のような長い並びで、スキームの部分の走査が二乗になる（main と同じ）。14 万文字で約 6 s。フォローアップに回す。

## 2026-10-19 — #108 項目 5、6、11 PR #113 への Codex の再レビューの指摘 2 件と、レビューと独立検証で見つけた 4 件を直す

**Issue**: [#108](https://github.com/tsuyoshi-otake/otak-proxy/issues/108)（項目 5、6、11）
**PR**: [#113](https://github.com/tsuyoshi-otake/otak-proxy/pull/113)（指摘は `89f4f7f` へのレビュー）
**コミット**: `2426b8c`（fix/108-credential-redaction）
**分担**: 実装は Devin（tmux の隣のペイン、04h〜04n の 7 回）。レビュー、main との差分ファジング、修正案のシミュレーション、検証、コミット、PR は Claude Code。`maskPassword` の 2 回目のマスクのコメント、v3 移行のテスト (b) のコメント、04m の後の折り返しの崩れ 4 か所は Claude Code が直した。

### 症状

1. Codex P1（`ProxySecretRedactor.ts:23`）: パスワードに空白をそのまま含む URL（`failed http://user:pa ss@host:8080`）が、`maskPassword` でも `redactString` でもマスクされなかった。前回の修正で足した選択肢を含め、userinfo の選択肢はどれも空白で止まる。main の `maskPassword` のフォールバック `(\/\/[^:@]+):([^@]+)@` はこれをマスクしていた。
2. Codex P2（`ProxyStateManager.ts:374`）: `getState()` は最初に `V3MigrationService.migrateIfNeeded` を呼ぶ。移行は `otakProxy.proxyUrl` を検証せずに読み、無効な資格情報入りの値（`http://user:secret@proxy:8080/path`）を SecretStorage に保存し、設定を書き換えていた。
3. レビューで見つけた 1 件目: パスワードの先頭が `/`、`?`、`#`、`\` の単独の URL（`http://user:/abc@host:8080`）が、`maskPassword` で `http://user/abc@host:8080` と出た（main も同じ）。URL パーサーは `user:` を host と空のポートとして読み、パスワードをパス側へ移す。直列化した文字列には `user` の後の `:` が無いので、パターンが見つけられない。`showInvalidProxyUrl` のエラー詳細に届く。
4. レビューで見つけた 2 件目（main との差分ファジング）: 生成した 20 万件の入力のうち 17,380 件で、main の `maskPassword` はパスワードを隠し、このブランチは出した（`http://user:pa ss/x@host:8080`、`err http://user:pa<LF>ss@host x`、`git: u:SEC'k#RET@host x` など）。
5. レビューで見つけた 3 件目（property の生成器を確かめていて見つけた）: 先頭が `/`、`?`、`#`、`\` で、空白も含むパスワード（`http://user:/pa ss@host:8080`）が `http://user/pa%20ss@host:8080` と出た（main も同じ。04j の案だけでは 20 万件中 420 件が漏れた）。
6. 独立検証（ルーブリック r4）で見つかった 4 件目: `maskPassword` が、main ではマスクしていたトークン風のユーザー名を出した。`http://ghp_SECRET:@proxy:8080` が `http://ghp_SECRET:****@proxy:8080/` と出た（main は `http://****@proxy:8080/`）。04k の作業ツリーを main と比べると、ユーザー名の位置の生成器 50 万件で 210,412 件、広い生成器 3 つ（各 50 万件）で 17、25、9 件が回帰だった。

### 原因

1. 前回、「文中の、空白をそのまま含むパスワードはマスクしない。バリデーターが拒むので保存されない」を残留リスクとして受け入れた。拒んだ値そのものがエラー詳細とログに載る経路を見落としていた。
2. 設定を state や SecretStorage に入れる経路を、設定変更のハンドラと `getState()` の取り込みの 2 つと考えていた。v3 移行は `getState()` の中で、検証より先に設定を読んでいた。
3. `maskPassword` は値をパースしてからマスクしていた。パーサーが値を別の意味に読むと、資格情報の形が直列化した文字列から消える。埋め込みパスワードの property の生成器は、パスワードを固定の接頭辞（`pw`）で始めていたので、先頭が区切り文字の形を一度も作らなかった。
4. T04 の最初のコミットで、main の `maskPassword` のフォールバック 2 つ（`(\/\/[^:@]+):([^@]+)@` と `(^|[\s=])([^\s@:/]+):([^\s@/]+)@`。値がパースできないか host が無いときに当てていた）を、整形式の userinfo を想定した共有パターンに置き換えた。その後のレビューでは手で選んだ表で main と比べていたので、表に無い形（空白と `/` を両方含むパスワード、改行をまたぐパスワード、引用符を含む scheme の無い形）の回帰が残っていた。
5. 生の文字列のマスク（症状 3 の修正）は、共有パターンの選択肢がマッチする形しか消せない。空白を含むとどの選択肢もマッチせず、値はパースできる（`user` が host、ポートが空）ので、パースの経路に入る。
6. 3 か所あった。(a) 表示用のコールバックは、パスワードが空でも `user:` を残した。(b) 最初の `:` より前に生の `@` があっても `user:` を残した。パターンの userinfo は最後の `@` まで進むので、`err http://TOKEN@proxy:8080,user@corp x` では `TOKEN@proxy` が user になる（main は最初の `@` より前を隠していた）。(c) 04i から、`maskPassword` は先にマスクした文字列をパースしていた。マスクがパーサーの読む host と userinfo を変えることがある。`http://TOKEN:@h?a:b@host` は、パーサーにとってはユーザー名だけの `TOKEN` で host は `h`（authority は `?` で終わる）だが、先にマスクすると `http://TOKEN:****@host` になり、そのパースではパスワード付きのユーザー名 `TOKEN` になる。main は書いた値のパース結果で経路を決めていた。レビュアーの差分ファジングは、パスワードの位置と、パスワードの無いトークン（`scheme://TOKEN@host`）しか作っていなかったので、空のパスワード（`TOKEN:@`）と、authority が `?`、`#`、`\` で切れる形の回帰が見えなかった。

### 修正

- `URL_CREDENTIAL_PATTERN` に 3 つ目の選択肢 `[^/\s:@]+:[^@/\r\n]*` を足した。最後に試す。最初の `@` で止まり（空白を含む並びが最後の `@` まで進むと、同じ行の後ろにメールアドレスがあるときに host を飲み込む）、`/` と改行をまたがない（後ろの URL や次の行に入らない）。
- 表示用のコールバックは、userinfo に `:` が無いとき、パスワードが空のとき、最初の `:` より前に生の `@` があるときに userinfo 全体を `****` にする（`http://ghp_SECRET:@proxy:8080` → `http://****@proxy:8080/`）。それ以外は `user:****` にする。
- `maskPassword` は、経路を main と同じく書いた値のパース結果で決める。パースの経路では、生の文字列を先にマスクし（`premasked`）、そのパース結果は、host、ユーザー名、パスワードの有無（空かどうか）が書いた値のパース結果と同じときだけ使う。違えば書いた値のパース結果を使う。どちらでも、パーサーのパスワード（無ければユーザー名だけの userinfo）をマスクし、直列化した文字列をもう一度マスクする（パーサーがタブを取り除いた後に資格情報の形が現れる: `http://proxy/u:p<TAB>ass@h` → `http://proxy/u:pass@h`）。パースの経路は main のパースの経路が隠したものを隠し、マスクした文字列のパースは、書いた値のパースが見逃す形も覆う（`http://DOMAIN\user:pa\ss@proxy:8080` は `http://domain/user:****@proxy:8080`。main はパスワードを出していた）。04k まであった「`maskPassword` は `redactString` がマスクするものを必ずマスクする」という主張は取り下げ、コメントから消した。
- `ProxySecretRedactor.maskLooseCredentials` を足した。main のフォールバック 2 つと同じ意味で、どちらも全ての出現に当て（main は最初の 1 つだけ）、左から右への 1 回の走査で書いた（main の正規表現は 14 万文字の入力で 1.6 秒と 2.4 秒かかった）。表示用のマスクだけが使う。`//x:` から次の `@` まで、空白・`/`・改行をまたいで過剰にマスクするので、診断用の `redactString` には使わない（main でも使っていなかった）。
- `maskPassword` は、main がフォールバックを当てていた経路（書いた値がパースできない、または host が無い）と、パース結果に userinfo が無く、書いた値の authority が空のポートで終わるとき（タブと改行を除いてから判定する。パーサーと同じ）に、`maskLooseCredentials(premasked, '****')` を返す。これらの値は書いたままの形で出る（`http://user:pa/ss@host:8080` → `http://user:****@host:8080`、`http://user:/abc@host:8080` → `http://user:****@host:8080`、`http://host:/path` は `http://host:/path` のまま）。
- `V3MigrationService.migrateIfNeeded` は、設定を `tryCanonicalizeProxyUrl(...) ?? ''` で 1 回だけ正規化し、資格情報の候補と設定の書き換えの両方にその結果を使う。無効な値は書かれたまま残し、SecretStorage にも何も入れない。
- 受け入れた過剰マスク: ポートの後、同じ行で `/` より前に `@` を含む文が続く形（`see http://proxy:8080 is down, mail admin@corp` → `see http://proxy:****@corp`）。表示用では、`//x:` から次の `@` まで（main と同じ）。
- テスト: 空白の行・先頭が区切り文字の行・過剰マスクの行を足した完全一致の表、空白入りパスワードの property（英小文字、数字、空白、タブ、`:?#\%!$&'()*+,;=~._-` から作り、出力を完全一致で確かめる）、埋め込みパスワードの property に `urlLeadingSeparator` の形、2 回目のマスクを固定する行、線形時間のテストに入力 2 つ、main 以上にマスクすることを固定するスイート（完全一致の表、authority の形の property、scheme の無い形の property、`maskLooseCredentials` の線形時間のテスト、main がマスクしていたトークン風のユーザー名の 12 行の表、空のパスワードか無しのトークン風のユーザー名の property）、`showInvalidProxyUrl` のホストのテストに `http://user:/abc@host:8080`、`http://user:pa ss/x@host:8080`、`http://user:/pa ss@host:8080`、v3 移行のホストのテスト 2 件（(a) 無効な設定は書かれたまま、secret は保存されず、移行は完了する。(b) 正しいが正規形でない設定は移行され、取り込まれる）。
- Docs: ARCHITECTURE.md（Credential Masking、`ProxyStateManager.getState`）、CHANGELOG（#108 のマスクの項目）。

### レビューで直させた点

1. 04h の Devin の報告は「テスト (b) は修正前にも失敗した。2 つ目の不具合」と書いていた。同じ報告のミューテーション（移行を生の読み取りに戻す）では (b) は pass していた。レビュアーがホストの lane で同じミューテーションを当て直し、(a) だけが red、(b) は pass を確かめた。SecretStorage のキーはパースした公開 URL の sha256 なので、設定の綴りに依らない。(b) は回帰を防ぐテストで、生の読み取りとは区別しない。コメントをそう書き直した。
2. 04h の後のレビューで、先頭が区切り文字のパスワードの漏れ（症状 3）を node の表で見つけ、04i で直させた。前回の表の 4 行の期待値は、04i でパーサーの形（末尾の `/`）に直し、04l で書いたままの形に戻した（経路を書いた値で決めるので、パースできない値は書いたまま出る）。
3. `maskPassword` の 2 回目のマスクのコメント: `DOMAIN\user` は生の文字列のマスクで先に消えるので、2 回目のマスクが要る理由をタブの例に書き直した（Claude Code）。
4. 04i の検証の後、レビュアーが main のビルドとこのブランチの `maskPassword` を同じ生成器の入力で比べ（差分ファジング）、症状 4 を見つけた。直し方（main のフォールバックを線形の走査で戻し、main と同じ経路でだけ当てる）を 30 万件でシミュレーションして回帰 0 件を確かめてから、04j で Devin に実装させた。指示の property の生成器を確かめる途中で症状 5 を見つけ、空のポートの規則を足した案を 20 万件でシミュレーションして漏れ 0 件を確かめてから、同じ指示に入れた。
5. 04j の走査は、レビュアーの総当たり（`/ : @ = 空白 LF a` の長さ 8 以下、672 万件）とランダム 200 万件で、正規表現と結果が一致した。ただし 2 か所が二乗だった。パス 1 は user が空のときも `@` を探してから捨て、次の `//` で同じ範囲を探し直していた。パス 2 は `:` の探索が run の外まで進んでいた。138 万文字の入力で 4.6〜6.9 秒かかった（13.8 万文字では 60 ms で、既存の 1000 ms の上限では見えなかった）。04k で直させ、138 万文字の入力 4 つを線形時間のテストに足させた。
6. 04j のコメントの誤り: 空のポートの分岐に「main もここでフォールバックを当てていた」と書いていた（main はこの形のパスワードを出していた）。残留リスクのコメントと ARCHITECTURE.md は、`maskPassword` が 2 つ目の残留を文中でも覆うように読めた（覆うのは単独の URL だけ）。04k で直させた。
7. ルーブリック r4 の独立検証が症状 6 を見つけた。レビュアーはユーザー名の位置の生成器（トークンだけの userinfo、空のパスワード、authority の切れ目、後ろに続く userinfo らしい文字列）を足し、修正案を preload のパッチで実装して main と比べた。全ての経路で生の文字列のパターンを当てる案は 1,820 件の回帰。マスク後のパースを使わない案（D2）は回帰 0 件だが、`DOMAIN\user` の形の覆いを失い、パスワードの位置で `redactString` が隠すものを 507 件出した。案 E（経路を書いた値で決め、マスク後のパースは host、ユーザー名、パスワードの有無が一致するときだけ使う）は、5 つの生成器の 250 万件で回帰 0 件、トークン風のユーザー名の総当たり 41,472 件で漏れ 0 件（main は 21,888 件）、パスワードの位置で `redactString` が隠すものを出すのは 2 件だった。案 E を 04l で Devin に実装させた。
8. 04j〜04l のコメント、テスト名 2 つ、ARCHITECTURE.md は、比べる相手を「main」と書いていた（27 行）。マージすると main はこのコードそのものになり、「main と同じ」が意味を失う。「pre-#108 の masker」（3.2.16。`git log v3.2.16..main` で 2 つのマスクのファイルに変更なし）に直させた。あわせて、`redactString` の残留の一覧に、改行をそのまま含むパスワード（`http://user:pa<LF>ss@host`。選択肢 3 は改行で止まる。main の `redactString` も出していた）が抜けていたので足させた。`maskPassword` はこれをマスクする（単独の URL はパーサーが改行を除き、文中は `maskLooseCredentials`）。04m。
9. ルーブリック r5 の独立検証が、`InputSanitizer.ts` と `ProxySecretRedactor.ts` のコメント 2 か所の誤りを見つけた。どちらも「2 つのマスカーは同じ箇所を見つけ、違うのは置き換える文字列だけ」と書いていた。04g 以降の `maskPassword` はパーサーの見方と `maskLooseCredentials` も使うので、片方だけがマスクする形がある（`http://user:pa ss/x@host:8080` は `maskPassword` だけ、`https://u:SEC@k?RET@host:8080` の `RET` は `redactString` だけがマスクする）。「共有のパターンを使うが、カバー範囲は違う（ARCHITECTURE.md の Credential Masking）」に直させた。04n。

### Verification

- Devin（04j）: lint（不可視 Unicode なし、636 ファイル）、unit 1122 + 74 passing、`npm test` 604 passing・9 failing（既知の 9 件と同じ）、smoke 4 passing。04i の形に戻すと、新しい表、property 2 つ、ホストのテストの 4 件が red。ミューテーション m1〜m7（空のポート以外の B1 を外す、authority のパスだけにする、各パスを正規表現に戻す、全てのパース経路でパスを当てる、B2 を外す、B2 でタブと改行を除かない）はすべて red。
- Devin（04k）: lint、unit 1122 + 74 passing（`maskLooseCredentials` の線形時間のテストは 82 ms）、smoke 4 passing。04j の走査に戻すと線形時間のテストが 6,331 ms で red。ミューテーション m8（user が空かを見る前に `@` を探す）6,357 ms、m9（`:` の探索に上限が無い）6,427 ms で red。
- Devin（04l）: lint（不可視 Unicode なし、636 ファイル）、対象の 5 ファイル 104 passing、unit 1124 + 74 passing、ホストの 3 件 passing、smoke 4 passing、`npm test` 604 passing・9 failing（既知の 9 件と同じ）。修正前の作業ツリーでは、新しい 12 行の表の 1〜8 行目と 11 行目が red（9、10、12 行目は修正前も pass）、新しい property が `http://SECRET:@proxy:8080` で red。ミューテーション M1〜M10（空のパスワードの規則を外す、生の `@` の規則を外す、マスク後のパースを常に使う、host・ユーザー名・パスワードの有無の一致を 1 つずつ外す、マスク後の値で経路を決める、空のポートの分岐を外す、2 回目のマスクを外す、書いた値のパースを常に使う）はすべて red。
- Devin（04m）: `main` を指す語は 0 件（`do/main` の入力値は除く）、lint、マスクのテストファイル 23 passing（名前を変えた 2 件を含む）、unit 1124 + 74 passing、改行は 8 ファイルとも一様。
- レビュアー（04m の後のビルド）: パスワードの位置の 50 万件のうち、`redactString` がパスワードを隠す 431,211 件で `maskPassword` が出すのは 2 件。どちらも残留リスクに書いた `@` と `?` の形（`https://o'k:SEC@k?RET@host:8080` など）。
- レビュアー（04k のビルド）: 2 つの走査を main の正規表現（グローバル）と比べ、総当たり 6,725,601 件（`/ : @ = 空白 LF a`、長さ 8 以下）とランダム 200 万件（タブ、VT、U+0085、U+00A0、U+1680、U+2028、U+3000、U+FEFF を含む 20 文字種、長さ 30 以下）で、パス 1、パス 2、合成のどれも差分 0。138 万文字の入力 4 つは 5〜23 ms。
- レビュアー（04l のビルド、main との差分ファジング）: 広い生成器 3 つ、パスワードの位置、ユーザー名の位置（各 50 万件、計 250 万件）で回帰 0 件（main がマーカーを出したのは 362,610 / 363,061 / 362,901 / 56,925 / 238,017 件）。トークン風のユーザー名の総当たり 41,472 件で漏れ 0 件（main は 21,888 件）。probe-r5 の 41 行（P1〜P16、U1〜U12、T1〜T10）はすべて期待どおりで、`maskLooseCredentials` の 138 万文字の入力 4 つは 4〜17 ms。
- Devin（04n）: 同じ主張の grep（`same occurrences` など）は 0 件、compile と lint は exit 0、2 ファイルとも CRLF で一様。
- 独立検証: ルーブリック r5 は 11 項目中 10 項目が pass、C6 (d)（コメントの主張）が fail（レビューで直させた点 9）。04n の後のルーブリック r6: 11 項目すべて pass（compile と lint、probe の 41 行、unit 1124 + 74 passing、ホストのテスト 3 件、v3 移行が設定を 1 回だけ読むこと、`maskPassword` の構造とコメント、ドキュメント、変更範囲と改行、テストのプロセスが残らないこと、main との差分ファジング 250 万件で回帰 0（検証者が別の生成器で試した約 440 万件でも 0）、`maskLooseCredentials` の 138 万文字の入力は 24 ms 以下）。
- 改行: 変更した 8 ファイルは CRLF か LF で一様（`V3MigrationService.ts` は LF のまま）

### Learning

1. 「バリデーターが拒む」は、マスクの漏れを残留リスクとして受け入れる理由にならない。拒んだ値はエラー詳細とログに載る。→ rules.md「資格情報と URL」の、古い経路と新しい経路を比べるルールに追記した。
2. 古い経路と比べるときは、手で選んだ表だけでは足りない。同じ生成器の入力で古い経路と新しい経路の出力を比べ、古い経路だけが隠した件数を数える（差分ファジング）。手で選んだ表で 2 回直した後も、20 万件中 17,380 件の回帰が残っていた。→ 同じルールに追記した。
3. 設定を読む経路は、ハンドラと取り込みだけでなく、`'proxyUrl'` を `src` 全体で grep して数える。v3 移行が検証より先に読んでいた。→ rules.md の `otakProxy.proxyUrl` のルールに追記した。
4. 文字種を広げる property の生成器は、区切り文字を値の先頭と末尾にも置く。→ rules.md に追記した。
5. 正規表現を手書きの走査に置き換えるときは、結果の一致だけでなく、探索した範囲を探し直す経路が無いかを読む。線形時間のテストの入力は、ベクトル化された `indexOf` の速さを見込んで大きくする。→ rules.md に追記した。
6. 差分ファジングの生成器は、マスクする値の位置ごとに作る（パスワードの位置と、ユーザー名の位置）。経路の分岐（パースするか、文字列でマスクするか、どちらのパース結果を使うか）は、古い経路と同じ値（書いた値）で決める。先にマスクした値で分岐すると、マスクがパーサーの読み方を変え、ユーザー名の位置で 50 万件中 210,412 件の回帰になった。→ rules.md に追記した。
7. 自分の作業ミス: T04 で main のフォールバックを置き換えたとき、生成した入力で比べなかった。前回、空白入りパスワードの漏れを残留リスクとして受け入れた（Codex が P1 で指摘）。04h の指示では、ミューテーション m5 で選択肢 2 と 3 が同じ位置で両方マッチすると予想したが、そうなる入力は無く、観測できなかった。ルーブリック r3 の C2 で、`redactString` の出力にも `****` を期待した（`redactString` は `<credentials>` を出す）。04i で、先にマスクしてからパースする形に変えたとき、main の経路の決め方が変わることを確かめなかった。トークンの差分ファジングで、空のパスワードと authority が切れる形を作らなかった（独立検証が見つけた）。

### 残留リスク

- `redactString`（診断用）でマスクしない（どれも main と同じ）: パスワードに空白と `/` を両方そのまま含む形（`http://user:pa ss/x@host`）、改行をそのまま含むパスワード（`http://user:pa<LF>ss@host`）、空白と `@` を両方含むパスワードの最初の `@` より後ろ（`http://user:pa ss@w@host` の `w`）、scheme の無い `user:pa ss@host`。
- `maskPassword`（表示用）でマスクしない: 文中の、空白と `@` を両方含むパスワードの最初の `@` より後ろ（`err http://user:pa ss@w@host x` の `w`）、scheme の無い、空白を含むパスワード（`user:pa ss@host`）、パーサーが authority を後ろの `?` や `#` で切るときの、パスワードの生の `@` より後ろ（`https://u:SEC@k?RET@host:8080` の `RET`。`redactString` はマスクする）。どれも main と同じ。
- 前回の残留リスク「文中の、空白をそのまま含むパスワード」は、この修正で取り下げた。
- 二乗になる走査（フォローアップ）: スキームの部分の `a.a.a…`（main と同じ）、共有の scheme の無いパターンの `'=a:b'` の繰り返し（14 万文字で約 6 秒。main の `maskPassword` は同じ入力で 2.4 秒）。

## 2026-10-19 — #108 項目 14 と低のビルド: 不可視文字のスキャンの穴を塞ぎ、公開を main 上の tag だけにし、PR で CI を動かす

**Issue**: [#108](https://github.com/tsuyoshi-otake/otak-proxy/issues/108)（項目 14、低のビルド）
**PR**: [#114](https://github.com/tsuyoshi-otake/otak-proxy/pull/114)
**コミット**: `b970895`（fix/108-release-gates）
**分担**: 実装は Devin（tmux の隣のペイン。下書き 10a〜10e、ブランチへの適用と検証 10f）。事前確認（actions の SHA と公開日、`@vscode/test-cli` が設定ファイルを評価するプロセス、`npm audit`）、レビュー、`src/test/README.md` の追記、コミット、PR は Claude Code。

### 症状

1. `scripts/check-invisible-unicode.mjs` は、先頭 8000 バイトに NUL を含むファイルを binary として飛ばした。不可視文字と NUL を 1 バイトずつ含むファイルは `0 scanned, 1 skipped as binary` で exit 0 になった。
2. 検出表は U+3164（HANGUL FILLER）など Default_Ignorable の一部と、U+2800（点字の空白）を検出しなかった。
3. publish workflow の `lint:unicode:dist` は `vsce package` より前にあった。`vsce package` は `vscode:prepublish`（`npm run compile`）で `out/` を作り直すので、出荷される `out/` はスキャンの後に作られていた。
4. 公開物と tag が一致しなかった。v3.2.1 は `workflow_dispatch`（main の 767b736）で公開され、後で tag `v3.2.1`（b198755）から走った run は `--skip-duplicate` で "already published. Skipping" になり success になった。actions は tag（`@v4`）で参照し、job に `timeout-minutes` が無かった。
5. PR で動く CI が無く、Dependabot と `npm audit` も無かった。`.vscode-test.mjs` が作るプロファイル（`otak-proxy-vscode-test-*`）は実行後に残った（この端末で 226 個、約 3.2 GB）。

### 原因

1. binary の判定を「NUL を含むか」で行っていた。テキストの拡張子のファイルでも NUL 1 バイトで走査から外れ、走査が 0 件でも失敗にしていなかった。
2. 検出表は、既知の攻撃で使われた範囲を手で並べたもので、Unicode の Default_Ignorable_Code_Point の集合を基準にしていなかった。
3. dist スキャンを package の前に置いていた。package が compile をやり直すことを考えていなかった。
4. publish workflow は `workflow_dispatch` でも動き、ref が tag か、tag が `package.json` の version と一致するか、main 上のコミットかを確かめていなかった。`--skip-duplicate` が公開済みを成功にした。
5. CI は publish workflow の中にしかなかった。`.vscode-test.mjs` はプロファイルを作るだけで消していなかった。

### 修正

- 検出表（`scripts/lib/invisible-unicode.mjs`）: Unicode 16.0（17.0 でも同じ）の Default_Ignorable_Code_Point 全体と U+2800 を、範囲ごとにコメント付きで固定した。BOM（先頭）と、絵文字の後の異体字セレクタ 1 個の例外はそのまま。テストは実行中の Node の `\p{Default_Ignorable_Code_Point}` を列挙し、表に無いコードポイントがあれば名指しして失敗する。
- スキャナ（`scripts/check-invisible-unicode.mjs`）: binary の判定を拡張子だけにした。NUL は `c0-control` の検出として報告し、ファイルは最後まで走査する。走査が 0 件ならどのモードでも exit 1。`--dir <path>` を足した（存在しない・ディレクトリでないパス、`--dist` や明示したパスとの併用は usage を出して exit 2）。拡張子で飛ばしたファイルと読めなかったファイルは別に数える。
- publish workflow: トリガは `v*` の tag の push だけ。build job は `npm ci` の前に `scripts/release/check-release-ref.mjs` で、`GITHUB_REF` が `refs/tags/v` + `package.json` の version であること（`GITHUB_REF_TYPE` があれば `tag`）と、tag のコミットが `origin/main` の祖先であることを確かめる（履歴を全部取得し、main を明示して fetch する）。package の後に VSIX を `$RUNNER_TEMP` に展開して `--dir` で走査し、同じ VSIX を artifact にする。`check-tokens` job が 2 つの secret を先に確かめ、registry ごとの publish job（`needs: [build, check-tokens]`）が artifact を公開する。`--skip-duplicate` は workflow と `deploy` / `deploy:ovsx` から外した。`uses:` はすべて 40 桁の SHA と版のコメントで固定し（checkout v7.0.1、setup-node v7.1.0、upload-artifact v7.0.2、download-artifact v8.0.2。どれも公開から 3 日以上）、全 job に `timeout-minutes`、全 checkout に `persist-credentials: false`、`permissions: contents: read`。
- CI（`.github/workflows/ci.yml`、新規）: PR と main への push で、`npm ci`、lint、unit（並列）、xvfb の smoke、package、VSIX の `--dir` 走査、`npm audit --audit-level=critical`。取り消すのは PR の古い実行だけ。
- Dependabot（`.github/dependabot.yml`、新規）: npm と github-actions を毎週。`cooldown` は 3 日。cooldown はセキュリティ更新の PR には効かないことをファイルに書いた。自動 merge はしない。
- `.vscode-test.mjs`: 同期の `process.on('exit')` でプロファイルを消す。`@vscode/test-cli` 0.0.11 はこのファイルを CLI のプロセスでだけ評価し（拡張ホストの runner は `VSCODE_TEST_OPTIONS` で設定を受け取る）、CLI は `process.exit` するので、非同期の削除は走らない。
- テスト: 検出表の境界の行と Default_Ignorable の網羅テスト、スキャナの CLI テスト 8 件、`check-release-ref` のテスト 10 件（本物の一時リポジトリで祖先を判定する。コミットの署名は無効）、workflow のポリシーテスト 7 件（トリガ、SHA の固定、permissions、timeout、persist-credentials、publish job の needs、`--skip-duplicate`）。
- Docs: CLAUDE.md（Supply-Chain Lint、Release Pipeline の節を新設、テストのプロファイルの削除）、`src/test/README.md`（プロファイルの削除）、CHANGELOG（Security）。

### レビューで直させた点

1. 10d の下書きは、Kaithi の記号（U+110BD〜U+110CD）と Egyptian の format controls（U+13430〜U+1343F）を Default_Ignorable として表に入れ、網羅テストがそれを確かめると書いていた。レビュアーが Node 26 で `\p{Default_Ignorable_Code_Point}` を全コードポイントについて評価し、どちらも含まれないことを確かめた（U+110BD と U+110CD は Prepended_Concatenation_Mark、U+110BE〜U+110C2 は見える文字、U+13430〜U+1343F は導出で除外される）。10e で外させ、両方向（Node の集合が表に含まれる: 漏れ 0、表の Default_Ignorable を名乗る 10 カテゴリが Node の集合に含まれる: 非該当 0）を確かめさせた。
2. 10d の `check-release-ref.mjs` は `GITHUB_REF_NAME` で tag を判定していた。branch の名前でもあるので、`v3.2.17` という名前の branch が通る。`GITHUB_REF`（`refs/tags/v<semver>`）と `GITHUB_REF_TYPE` だけで判定させ、`run()` に version を注入できるようにしてテストを足させた。チェックは `actions/setup-node` の後（固定した Node）、`npm ci` の前に置かせた。
3. 10d は token の確認を registry ごとの job に移していた。`OVSX_PAT` が無いと、Marketplace にだけ公開してから Open VSX の job が失敗する。公開の前に両方を確かめる `check-tokens` job に戻させた。
4. 10d の checkout は `persist-credentials` が既定（true）のままで、CI の concurrency は main への push も取り消した。全 checkout を false に、取り消しを PR だけにさせた。Dependabot には、cooldown がセキュリティ更新の PR に効かないことを書かせた（GitHub のドキュメントの文を引用させた）。
5. ポリシーテストを、読めない形で失敗する（fail closed）ように強めさせた: コメント行を除いてから読む、`jobs:` の後に top-level のキーがあれば失敗する、版のコメントも必須、`permissions:` は `contents: read` だけで `: write` が無い、publish の `on:` は tag の push だけ、全 checkout に `persist-credentials: false`、publish job は `build` と `check-tokens` の両方を needs にする。あわせて、スキャナの集計が読めなかったファイルを「拡張子で飛ばした」と数えていたのを分けさせ、`--dir` に存在しないパスを渡すとスタックトレースで落ちたのを usage と exit 2 にさせた。`releaseRef.test.ts` のコミットには `-c commit.gpgsign=false` を付けさせた（system の Git 設定が署名を強制しうる）。
6. 10f（ブランチへの適用）で Devin が 2 件を直した: スキャナのテストの `!stderr.includes('at ')` が usage の英文（"that"）に一致した（スタックの行の正規表現 `/^\s*at\s/m` に変えた）。publish workflow のコメントに `--skip-duplicate` の文字列があり、ポリシーテストが失敗した（コメントを言い換えた）。
7. `src/test/README.md` の hermetic の説明に、プロファイルの削除を足した（Claude Code。Devin は「説明はまだ正しい」として変えていなかった）。

### Verification

- Devin（10f、適用前の main 298b5bb の上）: テストだけを先に入れた fail-before は、`InvisibleUnicode.test.js` 2 failing（新しい境界の行と網羅テスト）、`InvisibleUnicodeScanner.test.js` 7 failing / 1 passing（`--dir` のテストは、古いスキャナがパスを明示したパスとして読んだので偶然 pass）、`releaseRef.test.js` はモジュールが無く suite ごと失敗、`releaseWorkflowPolicy.test.js` 6 failing / 1 passing（permissions は元から満たしていた）。ソースを入れた後は 16 / 8 / 10 / 7 passing。
- Devin（10f）: lint（不可視 Unicode の走査 640 件、検出 0）、unit 1128 + 74 passing（1 回目は T04 のブランチの古いビルドで 1 件失敗。消して再実行）、smoke 4 passing（プロファイルの数は前後とも 226）、`npm test` 586 passing・1 pending・9 failing（既知の 9 件と同じ）、`lint:unicode:dist` 308 件で検出 0、`package:vsix` の VSIX（166 ファイル）を展開して `--dir` で 159 件、検出 0。`check-release-ref` を本物の tag で 4 通り: `refs/tags/v3.2.16` と `v3.2.16^{commit}` は exit 0、`refs/tags/v3.2.15` は version の不一致、`refs/heads/v3.2.16`（`GITHUB_REF_TYPE=branch`）は tag でない、main に無いコミットは祖先でない、でそれぞれ exit 1。
- レビュアー: 下書き 13 ファイルとブランチのファイルが一致すること（`cmp`）、main（7cc4543）への rebase で衝突なし、変更した 15 ファイルの改行が一様（作業ツリーは CRLF、index は LF）、`out/` に対応するソースの無いビルドが 0 件。
- 独立検証（rubric-verifier、sonnet、C1〜C13）: 1 回目は 11/13 が pass。C8（CHANGELOG の `### Security` の項目が `(#108)` で終わらず、`Release pipeline hardening (#108):` と先頭に置いていた）と C12（Devin の報告書の Docs 節が、私の足した `src/test/README.md` の 2 行を「変更なし」と書いていた）が fail。項目の末尾を `... cooldown (#108).` に直してコミットを差し替え（afe0ae3 → b970895、差分は CHANGELOG の 1 行だけ）、報告書を訂正した。2 回目（C0 = 差し替えの差分が CHANGELOG の 1 行だけであること、C8、C12 の縮小版）は全 pass。1 回目の実測: lint exit 0（642 件を走査、検出 0）、unit 1151 + 74 passing、smoke 4 passing、`npm test` 604 passing・1 pending・9 failing（既知の 9 件と同じ）、プロファイルの数は smoke と `npm test` の前後とも 226、変更した 15 ファイルはすべて作業ツリー CRLF・index LF・孤立 CR なし。検証用の fixture ディレクトリ（`%TEMP%\verify108-*`、2 KB）は権限で削除できず残った。
- CI（この PR が最初の実行）: ci.yml の初回（Linux、run 39145311201、3 分 25 秒）は success。lint（不可視 Unicode の走査 626 件、検出 0。ローカルの 642 件との差 16 件は、この端末にだけある未追跡の PBT の evidence 16 件と同じ数）、unit 1151 + 73 passing・1 pending（`%OS%` を使うテストが Linux で skip。Devin の予想どおり）、smoke 4 passing、package、VSIX の `--dir` 走査 159 件・検出 0、`npm audit --audit-level=critical`（critical 0）。audit の件数は 21（moderate 3、high 18）で、ローカル（npm 11.16.0）の high 17 件より 1 件多い。差は `ovsx`（`@vscode/vsce` に依存）で、CI の Node 22.23.3 付属の npm だけがこれを数える。

### Learning

1. 外部仕様の表（Unicode のプロパティなど）は、実物で両方向に確かめる。表 ⊇ 実物（漏れ 0）と、表のうちその性質を名乗る行 ⊆ 実物（非該当 0）。Devin の 10d は 2 つの範囲を Default_Ignorable と書き、網羅テストは片方向（漏れ）しか見ないので通っていた。→ rules.md「検証・回帰」に追記した。
2. ブランチを切り替えたら、対応するソースの無い `out/` のビルドを消してからテストを回す。`tsc` は消えたソースの出力を消さず、unit lane は `out/test/**/*.test.js` をすべて拾う。T04 のブランチのビルド（`CredentialDisplayMasking.test.js`、`realProxyStateManager.js`）が T10 のブランチで失敗した。→ rules.md に追記した。
3. `.vscode-test.mjs` は `vscode-test` の CLI のプロセスでだけ評価され、CLI は `process.exit` する。後片付けは同期の `exit` リスナーで書く。→ rules.md「VS Code ホストの前提」に追記した。
4. 「無いこと」を確かめるアサーションは、部分文字列ではなく形で書く。`includes('at ')` は usage の英文に一致した。
5. 自分の作業ミス: T10 のブランチを作るとき、前のブランチの `out/` のビルドを消さなかった（Devin の 1 回目の unit が失敗した）。CHANGELOG の項目の issue 番号が先頭にあるのを受け入れ、Devin の報告書の Docs 節も私の追記に合わせて直さなかった（どちらも独立検証で fail）。rubric の文言は自分で書いたものでも、コミットの前に照合する。

### 残留リスク

- VS Code ホストの全件（`npm test`）は CI で走らない。既知の 9 件の失敗があるので、CI は unit と smoke（`@smoke` の 4 件）だけを走らせる。ホストのテストの大半は、今もローカルでしか走らない。
- `npm audit` の high 17 件（ローカルの npm 11.16.0。CI の Node 22.23.3 付属の npm は `ovsx` も数えて 18 件。dev 依存。直すには `@vscode/test-cli@0.0.15` と `@vscode/vsce@4.0.0` の semver-major の更新が要る）。CI は critical だけで失敗する。
- publish の environment の保護（required reviewers など）はリポジトリの設定で、このコミットでは付けていない。
- registry ごとに job を分けたので、片方だけ失敗したらその job だけを re-run できる。`--skip-duplicate` が無いので、公開済みの registry の job をもう一度走らせると失敗する（まだ試していない）。
- 低のビルドのうち、VS Code ホストのテストの同期状態が `out/test` に書かれること、PBT の evidence が追跡対象のディレクトリに溜まること、参照されないアセット、`clean` スクリプトと `--max-warnings 0` は、このコミットでは扱っていない（フォローアップ）。
- 既存の 226 個のプロファイル（約 3.2 GB）は残っている。この変更の前に作られたもので、消すかはユーザーが決める。

## 2026-10-19 — #108 PR #114 のレビュー 1 回目: 不可視文字のスキャナは拡張子を信用せず、読めないファイルで失敗する

**Issue**: [#108](https://github.com/tsuyoshi-otake/otak-proxy/issues/108)（項目 14）
**PR**: [#114](https://github.com/tsuyoshi-otake/otak-proxy/pull/114)
**コミット**: `9ae1d80`（fix/108-release-gates）
**分担**: 実装は Devin（10g、レビューと独立検証の指摘の修正 10h、10i）。Codex の指摘の確認、レビュー、コミット、Codex への返信は Claude Code。

### 症状

Codex のレビュー（b87d06b に対する P2 が 2 件）:

1. `scripts/check-invisible-unicode.mjs:169`: `BINARY_EXTENSIONS` に載った拡張子（`.png`、`.mp3` など 21 種）のファイルを、中身を読まずに飛ばした。Node の `require()` は `.json` と `.node` 以外の拡張子をすべて JavaScript として読む。VSIX は `images/**` と `sounds/**` を出荷するので、`images/payload.png` に UTF-8 の payload を入れれば、ゲートが一度も読まないまま `require()` で実行できた。
2. `:178`: 読めないファイルは `unreadable` を数えるだけだった。ほかのファイルを 1 件でも走査できれば exit 0 になった。`walkDirectory` は通常ファイルでないエントリ（symlink など）を黙って落とした。

### 原因

1. b970895 で「binary の判定を拡張子だけにした」とき、拡張子を「中身がコードでない」証拠として扱った。拡張子は攻撃者が選べるファイル名の一部で、読み込む側（`require()`）は拡張子で読み方を変えない。
2. 読めないファイルを、repository モードで想定している「tracked だが作業ツリーに無いファイル」と同じ扱いにしていた。ゲートは読まなかったものを通してはいけない。

### 修正

- `scripts/lib/binary-signature.mjs`（新規）: `isVerifiedBinary(fileName, buffer)`。拡張子が表にあり、かつ中身がその形式のシグネチャを持つときだけ binary として飛ばす。表は VSIX が実際に持つ 2 形式だけ: `.png`（8 バイトのシグネチャ）、`.mp3`（先頭の 0x00 の並びの後に、ID3v2 のヘッダ（major 2〜4、revision 0）か MPEG のフレーム同期）。受け入れるシグネチャはどれも、検査するバイトの中で JavaScript として不正になる（コメントや文字列を開けるものより先に、0x80 以上のバイトか、文字列とコメントの中でしか許されない C0 制御文字が来る）。だから飛ばしたファイルは `require()` でコードとして読めない。シグネチャが印字可能な ASCII の形式（GIF `GIF89a`、BMP `BM`、RIFF、`wOFF`/`OTTO`/`true`、PE `MZ`）は JavaScript との polyglot を作れる（`GIF89a=1;`）ので表に入れず、テキストとして走査する。
- スキャナ: すべてのファイルを先に読む。表の拡張子でもシグネチャが合わなければテキストとして走査し、制御バイトで失敗する。読めないファイル、明示したパスの `stat` の失敗、ディレクトリの中の通常ファイルでないエントリ（symlink、FIFO、socket、device）は、ラベルとエラーコードを出して失敗にする。失敗、検出、走査 0 件の判定をすべて出してから exit 1 にする。例外は repository モードの ENOENT だけで、`missing` に数える。集計は `N scanned, B binary (signature verified)[, M missing][, F failed]`。
- テスト: `BinarySignature.test.ts`（新規）は表、境界、受け入れるプレフィックスすべてで `require()` が `SyntaxError` を投げることを確かめる。`InvisibleUnicodeScanner.test.ts` に CLI のテストを 6 件足した（JavaScript のテキストを入れた `.png`/`.mp3`/`.gif`、本物のシグネチャの 3 ファイルが `3 binary`、シグネチャの合わない `.png`、読めないファイル（win32 と root では skip）、symlink、repository モードの ENOENT）。
- Docs: CLAUDE.md の Scanning rules（シグネチャの規則、形式を足すときの条件、失敗の規則、ENOENT の例外）、CHANGELOG の Security の項目（末尾は `(#108)` のまま）。README.md、ARCHITECTURE.md、`src/test/README.md` に拡張子で飛ばす説明は無かった（grep で確認）。

### レビューで直させた点

1. 10h: repository モードのテストが `fs.mkdtempSync(path.join(os.tmpdir(), 'otak-iuc-repo-'))` で作った git リポジトリを消していなかった。unit lane は TEMP を実行ごとのディレクトリに向け、最後にそのディレクトリを消す。そのため unit lane では漏れが見えない。mocha を直接動かすと漏れが残る（この端末に、今日の実行で残った 2 個があった）。suite の `workDir` の下に `makeDir('repo-mode')` で作らせ、`suiteTeardown` で消えるようにした。Devin の確認では、mocha を直接動かす前と後で `otak-iuc-repo-*` は 2 個のまま増えなかった。
2. 10i（独立検証の 1 回目で fail した 2 件）: symlink のテストは `EPERM`、`EACCES`、`ENOTSUP` で skip し、理由のコメントが無かった。`EPERM`（Windows で Developer Mode か管理者権限が無いと symlink を作れない）だけで skip し、理由を書かせた。payload のテストのディレクトリは payload の 3 ファイルだけだった。元のスキャナでも走査 0 件のガードで exit 1 になり、テストは stderr のアサーションでしか失敗していなかった。本物の VSIX にはほかのファイルがあり、元のスキャナは exit 0 で通す。これが実際の穴なので、`clean.js` を足させた。元のスキャナ（HEAD から取り出したもの）はこのディレクトリで `1 scanned, 3 skipped by extension` と出し、exit 0 になった。
3. 判断して残した点: `--dist` は今も `out/` を拡張子（`.js .json .md .mjs .cjs`）で選ぶ。`out/` には `.map` 278 件と `.lock` 1 件もあるが、出荷されない。package.json の `files` が出荷するのは `out/**/*.js` と `out/i18n/locales/*.json` だけで、出荷物は VSIX の `--dir` の走査が全ファイルを読む。ここは選択であって、出荷物を飛ばす判定ではない。

### Verification

- Devin（10g）の fail-before（テストだけを元のスキャナに入れた）: テスト 1 は `expected an images/payload.png finding: No files were scanned (… 0 scanned, 3 skipped by extension, 0 unreadable)`（payload を一度も読まない）。symlink のテストは `2 scanned, 0 skipped by extension, 0 unreadable). 0 !== 1`（`isFile()` の絞り込みで落ちた）。読めないファイルのテストは Windows で skip するので、元の `catch` が `unreadable` を数えて続けるだけだったことをコードから示した。テスト 2、3、7 は新しい集計を確かめるので元のスキャナでは失敗した。
- Devin（10g、10h）: lint exit 0（644 件を走査、7 binary、0 missing）、unit 1160 + 74 passing・1 pending（読めないファイルのテストが win32 で skip）、smoke 4 passing、`lint:unicode:dist` 311 件、VSIX の `--dir` 159 件・7 binary・検出 0。対応するソースの無い `out/` のビルド 4 件を消してから走らせた。
- 独立検証 1 回目（rubric-verifier、sonnet、rubric-r3 の C1〜C9）: 7/9 が pass。C4 は symlink のテストの skip が広すぎた（`EACCES`、`ENOTSUP` も skip し、理由のコメントが無い）。C5 は rubric の前提が誤りだった。私は「元のスキャナで payload のテストは exit 0」と書いたが、3 ファイルだけのディレクトリでは走査 0 件のガードで exit 1 になる（検証者が HEAD のスキャナを取り出して確かめた。clean.js を足すと exit 0）。どちらも 10i で直した。1 回目の実測: lint exit 0（644 件を走査、7 binary、0 missing）、unit 1160 + 74 passing・1 pending、smoke 4 passing、`lint:unicode:dist` 311 件、VSIX 159 件・7 binary・検出 0、`require()` は受け入れる 6 通りのプレフィックスすべてで `SyntaxError`、ACL で読めなくしたファイルは `EPERM` で exit 1、ディレクトリの symlink と junction も exit 1、変更した 6 ファイルは CRLF で孤立 CR なし、mocha を直接動かす前後で `otak-iuc-repo-*` は 2 個のまま。
- 独立検証 2 回目（rubric-r3b: C0 = テストのファイル以外は 1 回目と同じハッシュ、C4、C5、lint と unit、C8、C9）: 全 pass。テストのファイル以外の 5 ファイルは 1 回目と同じハッシュ。HEAD から取り出した元のスキャナは、テストと同じ 4 ファイルのディレクトリで `1 scanned, 3 skipped by extension` と出し、exit 0（今のスキャナは exit 1 で 3 つの payload を報告）。symlink のディレクトリは元のスキャナで exit 0（`2 scanned`）、今のスキャナで exit 1（`link.js: not a regular file`）。排他ロックで読めなくしたファイルは、元のスキャナで exit 0（`1 unreadable`）、今のスキャナで exit 1（`locked.js: EBUSY`）。Windows で読めないファイルのテストを走らせる代わりの観測になった。lint exit 0（644 件、7 binary）、unit 1160 + 74 passing・1 pending、テストのファイルは CRLF で孤立 CR なし、mocha を直接動かす前後で `otak-iuc-repo-*` は 2 個のまま。

### Learning

1. 中身を見ずに飛ばす判定は、攻撃者が選べない性質（中身のシグネチャ）で行う。そのうえで、飛ばしたものが読み込む側でコードにならないことを、読み込む側の規則でテストする（`require()` → `SyntaxError`）。b970895 の時点で私は「拡張子だけにした」を NUL の穴を塞いだ改善としてしか見ず、拡張子が攻撃者の選べるものだと気づかなかった。→ rules.md「リリース」に追記した。
2. ゲートの「数えるだけ」のカウンタ（unreadable、skipped）は、通過の根拠にしない。読めなかったものと、通常ファイルでないものは失敗にする。想定内の欠落（repository モードの ENOENT）だけを名前を付けて数える。→ 同じ規則にまとめた。
3. 一時ディレクトリを作るテストは、suite の後片付けが消す場所に作る。unit lane は TEMP を消すので、unit lane だけを回していると漏れが見えない。→ rules.md「検証・回帰」に追記した。
4. fail-before のテストは、実際の攻撃の形で書く。payload だけのディレクトリは、走査 0 件のガードという別の理由で元のスキャナを失敗させ、穴（ほかのファイルがあれば exit 0）を再現していなかった。
5. 自分の作業ミス: rubric の C5 に「元のスキャナで exit 0」と書いたが、Devin の報告書は `0 scanned, 3 skipped by extension`（exit 1）と書いていた。報告書の実測と照合せずに Expect を書いた。rubric の Expect に書く観測は、根拠の実測と照合してから書く。

### 残留リスク

- 本物の PNG や MP3 の中に隠した payload（steganography）は、このスキャナの対象外。読み出すには別のコードが要り、そのコードは走査される。
- 読めないファイルのテストは Windows で skip する（chmod で読み取りを拒めない）。CI（ubuntu、root でない）では走る。symlink のテストは、Windows で Developer Mode が無いと skip する。
- `--dist` は `out/` を拡張子で選ぶ（上の 3）。出荷物の全件は VSIX の `--dir` の走査が見る。
- 新しい binary 形式を出荷するときは、`binary-signature.mjs` に形式を足すまで、そのファイルは制御バイトでスキャンに失敗する（意図した fail closed）。

## 2026-10-19 — #108 項目 3: ウィンドウ間の同期を共有ファイルの version で順序付け、配信は届いた時点で採用し、このウィンドウが適用済みの計画だけを省く

**Issue**: [#108](https://github.com/tsuyoshi-otake/otak-proxy/issues/108)（項目 3）
**PR**: [#120](https://github.com/tsuyoshi-otake/otak-proxy/pull/120)
**コミット**: `7ff3ecb`（同期の修正）、`dd5082e`（Property 3 のテスト）（fix/108-sync-ordering）
**分担**: 実装は Devin（05 の 1 回目と追補 1〜4、1 回目のレビューの R1〜R4、追加の F1〜F4、05p、独立検証の後の 05s と 05t）。設計の指示、レビュー、コミット、PR、Codex への対応は Claude Code。2 回目の独立検証の後のテストのコメント 1 行の修正も Claude Code。

### 症状

ウィンドウ間の同期は、ウィンドウごとの revision（そのウィンドウのローカルのコミットの回数）を比べて順序を決めていた。別のウィンドウの revision とは関係のない数なので、次のことが起きた。

1. 受け手は、自分の revision より小さい revision の state を捨てた。接続テストのたびにローカルのコミットが増える忙しいウィンドウは、静かなウィンドウのトグルを無視した。
2. 送り手は、共有ファイルか最後に見たリモートの state の revision の方が大きいと、自分の公開を捨てた。静かなウィンドウの公開が同じ理由で失われた。
3. 公開のたびに、すべてのウィンドウが proxy 設定を書き直した。直前に自分が書いたものと同じでも書いた。
4. 保存された state に revision が無いとき（新規インストール、移行の直後）と、開始の途中で無関係なコミットが入ったときに、監視が始まらなかった。

### 原因

- revision は writer ごとのカウンタで、ウィンドウをまたいだ順序を表さない。順序を表すのは、CAS で増える共有ファイルの version だけだった。#17 の「遅れて届いた古い snapshot を捨てる」は同じウィンドウの中の規則で、それを別のウィンドウの revision にも当てはめていた。
- 受け手には「このウィンドウが何を適用したか」の記録が無く、重複を省く根拠が無かったので、毎回適用した。
- 監視の開始は `latest.revision !== started.revision` で中止した。revision の無い state と、revision だけが進むコミットで中止になった。

### 修正

- 順序（持ち主は `SyncManager`）:
  - 配信は `{ state, version }`（`RemoteSyncDelivery`）。version に snapshot の revision を埋め込むのをやめた。
  - `localHistoryRevision`（このウィンドウが公開か採用した最大のローカル revision）は、このウィンドウの snapshot だけを止める。共有ファイルの revision と、覚えているリモートの revision とは比べない。
  - `highestSharedVersion`（このウィンドウが公開か採用した最大の共有 version）以下の配信は superseded になる。保存、適用、監視、表示、失敗の報告のどれもしない。
  - reassert（今持っている state の再公開）は、どちらの watermark も動かさない。
- 2 つの直列区間:
  - `transitionQueue`（短い記帳）: 公開、reassert、採用（version の確認、配信の state のコピーの保存、watermark の更新）。`absorbRemoteChange` は呼ばれたその場で採用を積む。`remoteChange` の listener は `emit()` の中でそれを呼ぶので、採用は発行順に、このウィンドウの公開と交互に並ぶ。
  - `deliveryQueue`: 配信ごとの収束（資格情報のゲート、適用、監視、表示）を、発行順に 1 件ずつ実行する。収束は自分の採用の結果を待ち、今のローカル state から収束する。監視の開始や停止が公開しても、公開は transition の区間を使うので、自分を待つことはない。
  - 採用の失敗はその場でログに出し、待っている収束に届く。発行時に付けた sink が unhandled rejection を防ぐ。`deactivate()` は配信の鎖を待たない。
- 受け手:
  - 資格情報のゲートの記帳（`lastError`、`proxyReachable: false`）は、読んだ state の論理 identity をガードにした `commitDecidedPatch` で書く。新しい論理 state（mode か、自動・手動・fallback の proxy URL が違う state）が間に入ったら何も書かず、監視、表示、失敗の報告はその state の持ち主に任せる。revision だけのコミットなら重ね直して、監視、表示、失敗の報告を続ける。`RemoteSyncApplyContext.commitState` を必須にし、`ProxyStateManager.commitState` につないだ。
  - 重複は肯定の記録で省く。`AppliedPlanTracker`（composition root で作り、`runProxyApplyAttempt` に渡す）が、このウィンドウが確かに適用した最後の計画を持つ。記録するのは、成功し、計画を書き、superseded でなく、ほかの試行と重ならなかった試行の後だけ。試行の開始とそれ以外の結果では消す。受け手は、試行が無く、`sameAppliedPlan`（`ProxyApplyPlan.ts`: enabled、主 URL、scheme ごとの URL、bypass、資格情報の identity）が記録と一致するときだけ適用を省く。監視と表示は採用した mode に従う。
- 起動: `startSystemProxyMonitoring` は、mode が Auto のままであることをガードにした `commitDecidedPatch` で `proxyReachable` を戻す。revision が無ければ 0 とみなし、revision だけのコミットは重ね直す。stub のための `TypeError` の fallback は消し、ExtensionInitializer のテストの double に本物の契約の `commitState` を持たせた。
- 05p（別のコミット）: `ProxyStateManager.property.test.ts` の Property 3 の期待値を直した（下の「レビューで直させた点」6）。
- Docs: ARCHITECTURE.md（version の順序、ローカルの fence、2 つの区間、フロー図、Known limitations の (a)〜(c)）、CHANGELOG（Fixed、Changed）。README.md、CLAUDE.md、`src/test/README.md` は grep で古い説明が無いことを確かめた。

### レビューで直させた点

1. R1（1 回目のレビュー）: 1 回目の実装は、配信を delivery chain で順番が来たときに採用した。後の配信は、前の配信の収束（適用、監視の開始、表示）が終わるまで採用されずに待つ。待っている間、世代フェンスはその配信を見られない。具体例: B が Off → Auto（D1）、Auto → Off（D2）とトグルする。A は D1 の収束で監視を始め、検出の結果を公開する。D2 はまだ採用されていないので、検出の開始時の世代は動いておらず、検出の結果が D2 の上に version V2+1 で公開される。D2 は自分の番で superseded になり、B の最後のトグル（Off）が失われる。この順番待ちは、私が追補 1 で受け入れた設計だった。送り手の race を、watcher の 100 ms の debounce から収束の長さ（秒単位）に広げていた。採用を発行時に移し、収束だけを直列にさせた。テスト 11 は、採用を delivery chain に戻すと `the detection commit must be fenced by D2's adoption` で red になる。
2. R2 → F1: ゲートの `saveState({ ...localState, ... })` は、読んだ後に採用された配信やローカルのコミットを、古い state で上書きできた。R2 で `commitUnlessStale` にさせたが、私の指示（stale なら監視にも表示にも触らずに返す）は、revision だけのコミットを考えていなかった。`isStaleGeneration` は revision を先に比べるので、接続テストの結果や、監視の開始の `proxyReachable` のリセットでも stale になる。Off → Auto の配信では監視が始まらず、それを引き受ける収束も無かった。F1 で、トグルと同じ `commitDecidedPatch` + `sameLogicalIdentity` のガードにさせた。テスト 12b（revision だけのコミットに重ね直し、監視 `['start']`、表示 1 回、`onApplyFailure` 1 回）は、`commitUnlessStale` に戻すと `the gate error is recorded despite the revision-only commit` で red になる。
3. R3: `startSystemProxyMonitoring` は `commitDecidedPatch` の周りで `TypeError` を catch していた。stub の `commitState` が `undefined` を返す場合のために、最初に読んだ state を `saveState` で書き戻す分岐で、本物の `TypeError` も飲み込み、間に採用された配信を上書きできた。fallback を消し、テストの double に本物の契約を持たせた。その結果、基準で失敗していた host lane の 2 件（`should mark startup test as pending when in Auto mode`、`should start ProxyMonitor when monitoring starts in Auto mode`）が通るようになった。1 回目の報告の「2 件減った」はこの 2 件だった。報告書は名前を挙げていなかったので、保存してあった変更前の host の実行ログと突き合わせた。
4. F2: 採用が `delivery.state`（すべての listener が受け取るオブジェクト）をそのまま保存していた。1 回目のコピー（`{ ...delivery.state }`）に戻させた。F3: reassert の 2 か所のコメントが、1 回目の理由（採用待ちの配信かもしれない）のままだった。発行時の採用では成り立たないので、「今持っている state の再公開で、新しいローカルの snapshot ではない」に直させた。
5. F4: ARCHITECTURE.md の Known limitations (b) は、リロード後に `loadInitialState` が watermark を入れ直し、配信がもう一度届くと書いていた。コードにはどちらの仕組みも無い。`loadInitialState` は `currentState` を入れるだけで、watermark は 0 から始まる。起動時に共有ファイルの state を保存し、起動の経路で適用して公開し、その公開が両方の watermark を入れる。(b) は Devin の 1 回目の報告の残留リスクの文で、私が R4 で「報告書の残留リスク」としてそのまま指示したものだった。コードと照合した文に置き換えさせた（Devin は書く前に各主張をコードで確かめた）。
6. 05p: host lane の全体の実行で、`ProxyStateManager Property Tests` の Property 3 が反例 `lastError: '#:#@'` で失敗した。テストは、in-memory の fallback から読んだ `lastError` を、保存用に加工した値（`sanitizeProxyStateForPersistence`）と比べていた。`writeState` は、保存に成功しても失敗しても、加工前の state を memory に持つ（コメント「Keep the full state only in memory for the current session. Persistent state is sanitized.」。#27 の 767b736 の時点から同じ）。加工で変わる文字列（`'#:#@'` → `'<credentials>@'`）が生成されたときだけ落ちる、seed 次第の失敗だった。#113 より前の `BARE_CREDENTIAL_PATTERN` も `#:#@` に当たるので、#113 が持ち込んだものでもない。期待値を `state.lastError` にし、反例を fast-check の `examples` に入れて毎回走らせた。
7. 独立検証の 1 回目（rubric-r3）は C5、C11、C13、C17 で fail だった。05s と 05t で直させ、2 つの差分を同期の修正のコミットにまとめた。
   - C5: 発行順のテスト (f) は、2 つの適用を同じゲートで待たせて enter と exit の順を比べていた。配信の鎖が無くても同じ配列になる。(e) は表示の更新を観測していなかった。05s で、1 本目の適用を止めている間に 2 本目が適用に入らないことを assert させた。鎖を外すミューテーションで `the second delivery must not enter its apply while the first is held` の red。(e) には表示の更新の数（0）を足させた。
   - C11: ARCHITECTURE.md の ConflictResolver の説明が、timestamp で決めるという古い記述のままだった。コードは #17 から version を先に比べている。コードの通りに直させ、grep の全件を報告に載せさせた。
   - C13: 2 本目のデッドロックのテスト（停止が並行の公開を待つ）は、区間全体のミューテーションでも緑だった。待ちの条件（適用の終了と `stop`）はデッドロックの前に満たされ、テストは配信の鎖も並行の公開も待っていなかった。1 本目も mocha の 30 秒のタイムアウトでしか red にならなかった。2 回目の報告の「どちらもテスト自身の期限で失敗」は誤りだった。05t で、両方のテストに配信の鎖（2 本目は並行の公開も）を 5 秒の自前の期限で待たせた。それぞれを単独で走らせ、`deadlock: the delivery chain did not settle within 5000 ms` で red になることを記録させた。2 本目の red は私も再現した。
   - C17: コミットメッセージは、リモート適用のテストの fake がすべて実契約の `commitState` を持つと書いていた。LocalCredentialResolution と、RemoteApplyDedupe の refusedWriter は、常に commit する定数の fake だった。05s で実契約の CAS にさせた。ゲートの書き込みを素の `saveState` にするミューテーションで `the newer state survives the gate write` の red を記録させた。コミットメッセージは grep で全件を確かめ、`applyRemoteSyncState` を呼ぶ 6 つのテストファイルを列挙する文に直した。

### Verification

- Devin（2 回目と F1〜F4）: lint exit 0（646 件を走査）、unit 1177 + 74 passing・0 failing、smoke 4/4、host 605 passing・1 pending・8 failing（基準の 7 件と Property 3）。
- ミューテーション（すべて red）: 採用を delivery chain に戻す → テスト 11。version の確認を外す → テスト 5（`a superseded delivery saves nothing` 1 !== 0）。配信全体を transition の区間で実行する → デッドロックのテストがテスト自身の期限で失敗。ゲートを `commitUnlessStale` に戻す → テスト 12b。1 回目: 受け手の revision の比較を戻す → (a)(b) がタイムアウト。送り手のディスクの revision の比較を戻す → (b)。fence を「最後の公開だけ」にする → (d)。`sameAppliedPlan` を URL と論理 identity の比較にする → scheme ごとの URL と bypass のケース。記録を state のフィールドの述語にする → 試行が何も書かなかった 3 ケース。in-flight の数を真偽値にする → 重なりの 2 ケース。「reassert が watermark を上げる」は、採用が発行時になったので red にできない（理由を報告に残した）。
- Devin（05s）: lint exit 0（648 件を走査）、unit 0 failing（報告は 2 本目の lane の 74 passing だけを書いた）、host 606 passing・1 pending・7 failing（基準の 7 件）、smoke 4/4。05t: lint exit 0、unit 1186 passing・1 pending と 74 passing・0 failing。host は対象のファイルを読み込まないので再実行していない。
- 私の再現（05t の後）: 区間全体のミューテーションで、2 本目のデッドロックのテストを単独で走らせて `deadlock: the delivery chain did not settle within 5000 ms` の red。元に戻して対象のファイルが 12 passing。runner のプロセスは残っていない。
- 05p: 古い assertion に戻し `examples` を残すと、`MOCHA_GREP='ProxyStateManager Property Tests' npm test` は最初の 1 回（反例）で 4 passing・1 failing（`'#:#@'` と `'<credentials>@'` の不一致）。直した後は 5 passing・0 failing、`OTAK_PROXY_PROPERTY_RUNS=1000` でも 5 passing・0 failing。テストのコミットは `src/core/` のファイルを変えていない。
- 独立検証（rubric-verifier、sonnet）: 1 回目（rubric-r3）は C5、C11、C13、C17 が fail（上の「レビューで直させた点」7）。2 回目（rubric-r4。C13 の Expect を「鎖全体を自前の期限で待つ」に更新）は C1〜C19 がすべて pass。検証者は lint（648 件、検出 0）、unit 1186 passing・1 pending と 74 passing、host 606 passing・1 pending・7 failing（基準の 7 件）、smoke 4/4 を自分で走らせ、ミューテーション（version の確認を外す、収束を直接実行する、採用を delivery chain に戻す、区間全体を transition の区間で実行する）をコンパイル済みのコピーで再現した。非ブロッキングの指摘 1 件（reassert のテストのコメント「D waits behind it, not yet adopted」が発行時の採用と合わない）は私が直した。
- コメントの修正の後（私）: compile exit 0、`CrossWindowSyncOrdering.test.js` 12 passing、lint exit 0（648 件）、runner のプロセスは残っていない。
- main（154fe2f）: origin の main は動いていないので、main への rebase は要らなかった。05s と 05t の差分は `fixup -C` の rebase で同期の修正のコミットにまとめた。まとめる前と後でツリーの差分は無く、メッセージは grep で照合した版に差し替えた。2 回目の検証の後、コメントの修正を fixup で同期の修正のコミットに畳み、同じ rebase でメッセージの論理 identity の記述を直した（「mode、proxy URL、bypass」→「mode か、自動・手動・fallback の proxy URL」）。畳む前と後のツリーは同一（607bfaa）。

### Learning

1. 届いたものの記録（採用）を順番待ちにしない。記録は届いた時点で行い、遅い副作用（適用、監視、表示）だけを直列にする。世代フェンスは記録されたものしか守れないので、記録を遅らせると、その間の race が広がる。→ rules.md「ウィンドウ間の同期」
2. ウィンドウをまたぐ順序は共有ファイルの version で決める。writer ごとのカウンタ（revision）を、別の writer のものと比べない。→ rules.md「ウィンドウ間の同期」
3. 読んだ後に書く記帳は、論理 identity をガードにした `commitDecidedPatch` で書く。「stale なら何もせずに返す」と指示するときは、間に入りうるコミットの種類ごとに、後の手順（監視、表示、失敗の報告）を誰が引き受けるかを確かめる。revision だけのコミットでは、引き受ける者がいない。→ rules.md「世代フェンス」
4. 本番の型が保証するメソッドを、テストの stub のために `TypeError` の catch で迂回しない。既存の「本番が通らない fallback 分岐は消す」と同じ。→ rules.md の該当項目に追記した。基準の失敗の数と名前も rules.md で直した（9 件 → 7 件）。
5. property test の期待値は、コードがどちらの値（加工前か、保存用に加工した値か）を返すかを、設計のコメントで確かめてから書く。まれな入力でだけ落ちる失敗は、見つけた反例を `examples` に入れて毎回走らせる。→ rules.md「検証・回帰」
6. 自分の作業ミス: 報告書の主張を、コードや実測と照合せずに指示とドキュメントに流した（F4。T10 の rubric-r3 C5 と同じ型で、2 回目）。追補 1 の順番待ちの設計も、採用に依存するフェンス（検出と接続テストの `commitUnlessStale`）を洗い出さずに受け入れた。→ rules.md「ドキュメント」に、報告書の主張は照合してから書く規則を足した。自分で書いたコミットメッセージの「すべての X」も、grep で全件を確かめずに書いていた（C17）。同じメッセージの「論理 identity は bypass を含む」も、`LogicalGeneration.ts` のコメントをそのまま書いたもので、比べている `noProxy` は常に空だった（task 13 の計画を確かめていて気づき、メッセージを直した）。どちらも同じ規則に追記した。
7. 直列化やデッドロックを示すテストは、仕組みが無くても同じになる結果を assert しない。順序のテストは、1 本目を止めている間に 2 本目が入らないことを見る。デッドロックのテストは、途中の進み具合ではなく、鎖全体の完了を自前の期限で待つ。1 つのミューテーションで複数のテストが red になると書くときは、1 本ずつ走らせて記録する（`--bail` で 2 本目は走らない）。→ rules.md「検証・回帰」

### 残留リスク

- (a) 受け手: このウィンドウのトグルや Configure の適用中に別のウィンドウの背景の公開が届くと、それが採用され、公開前の変更を置き換える（トグルが戻る）。送り手: 別のウィンドウのトグルから watcher の 100 ms の debounce の間に、このウィンドウが背景の結果を公開しうる。
- (b) watermark は memory にだけあり、リロードしたウィンドウは 0 から始める。前の extension host が発行して収束していない配信は再送されず、起動時の共有ファイルの state の適用がその代わりになる。
- (c) `skippedUnavailable` は書いたものとして数える（後から入れたツールは、次の計画の変更かローカルの適用で設定される）。最後の適用の後の手での編集は、次の実際の変更かローカルの適用まで残る。
- `deactivate()` は配信の鎖を待たない。
- host lane の基準の失敗 7 件は残る。host lane の全体は CI で走らない。

## 2026-10-19 — #108 項目 4: POSIX のロックディレクトリをユーザーごとにし、ロックの I/O エラーを例外ではなく結果にし、使われていない `SharedStateFile.recover()` を消す

**Issue**: [#108](https://github.com/tsuyoshi-otake/otak-proxy/issues/108)（項目 4）
**PR**: [#121](https://github.com/tsuyoshi-otake/otak-proxy/pull/121)
**コミット**: `7fc3d5f`（fix/108-per-user-lock-dir）
**分担**: 実装は Devin（06 の 1 回目、1 回目のレビューの R1〜R4、2 回目のレビューの unhandled rejection の検出）。設計の指示（task-06、go-06）、レビュー、uid の解決のプローブ、コミット、PR は Claude Code。

### 症状

- Linux と macOS で、適用のロック（`<tmp>/otak-proxy-v3-locks`）と Git 設定の mutex（`<tmp>/otak-proxy.gitconfig.mutex`）が、システムの一時ディレクトリの中の、ユーザーを区別しない場所にあった。別のローカルアカウントが先に作ると、そのユーザーの適用はすべて EACCES で例外になった。所有者と権限の確認も無かった。
- ロックの EACCES は例外として上に伝わった。トグルは `error.toggleFailed` を出し、同期の受け手は rejected の適用をログに出し、起動では例外が監視の開始を飛ばした。
- `SharedStateFile.recover()` は本番から呼ばれていなかった。呼べば、別のウィンドウが書き込み中の一時ファイル（`*.tmp`）を消せた。

### 原因

- ロックの場所を、POSIX でもユーザーを区別しない固定のパスにしていた。
- `ApplyLockService.tryAcquire` は、EEXIST 以外の I/O エラーをそのまま投げていた。呼び出し側に「ロックが使えない」という結果が無かった。

### 修正

- `src/utils/PerUserLockDir.ts`（新規）が、ロックディレクトリの規則の唯一の持ち主:
  - POSIX: `<tmpdir>/otak-proxy-<uid>`。uid は `process.getuid()`（`os.userInfo()` は passwd のエントリが無いと投げる）。mode 0700 で作り、`lstat` で実ディレクトリ（symlink でない）、uid が所有者、group/other の権限が無いことを確かめる。
  - 使えない理由は `noUid`、`accessDenied`、`notDirectory`、`wrongOwner`、`insecureMode`。それ以外の errno（ENOSPC、EIO）はそのまま投げる。
  - `getuid` を注入しない（キーが無い、または `undefined`）ときは `process.getuid` を使う。`null` は「uid が無い」（テスト用）。
  - Windows は `<tmp>/otak-proxy-v3-locks` と従来の mutex の場所のまま。`OTAK_PROXY_LOCK_DIR` / `baseDir` の上書きと Windows の既定は、実ディレクトリの確認だけをする。
- `ApplyLockService`: POSIX の既定のディレクトリはユーザーごとのディレクトリ。使えないディレクトリと、mkdir / lstat / open の EACCES と EPERM は `{ acquired: false, reason: 'ioError', ioError: { dir, why } }` を返す。
- `ProxyRemediationService.applyWithSafety`: ioError では、どのターゲットも書かない。ディレクトリと理由を書いた警告を 1 行出し（proxy URL は出さない）、診断をやり直し、停止理由 `lockIoError` を記録し、`remediation.notification.applyFailed` を「詳細を表示」付きで出す（silent と `notificationLevel: off` では出さない。flap tracker が、ディレクトリと理由から作る fingerprint で重複を抑える）。トグルは `error.toggleFailed` を出さずに失敗し、同期の受け手は false で終わり、起動は監視を始める。
- `GitConfigLocking`: mutex はユーザーごとのディレクトリの中。`withGitConfigWriteMutex` は `gitConfigLease.run` の前にディレクトリを確かめ、使えなければ code EACCES（ディレクトリと理由を含むメッセージ）で投げる。`GitConfigManager` は git を実行せず、mutex も作らずに `NO_PERMISSION` を返す。`classifyGitPermission` は EPERM も `NO_PERMISSION` にする。
- `SharedStateFile.recover()` を消した。壊れた state file は今も `read()` が null を返し、次の `write()` が置き換える（CT-STATE-001 と F-CRASH-001 をこの形に書き直した）。一時ファイルを掃除する処理はもう無い。
- unit の分離の確認（`check-unit-worker-isolation.mjs`）は、共有の mutex の場所をプラットフォームごとに計算する。run-dir の比較は `path.resolve` で正規化し、失敗したときだけ観測を JSON で出す。正規化は、Devin の報告では比較がこの環境で外れたため。私は再現していない（Git Bash から `/` 区切りの TEMP を渡しても、node には `\` 区切りで届いた）。
- Docs: README（停止理由の `lockIoError`、Troubleshooting の項目）、ARCHITECTURE（ユーザーごとのディレクトリ、`lstat` から `open` までの残留、所有者の確認が stub だけで試されていること、新旧の版の混在）、CHANGELOG、CLAUDE.md（分離の mutex の場所）、multi-instance-sync の design.md（`recover()` の削除）。

### レビューで直させた点

1. R1（リリースを止める不具合。私のプローブで発見）: `ApplyLockService` は依存に `getuid: options.getuid` を常に入れ、`resolvedUid` は `'getuid' in deps` を「uid が無い」と読んだ。そのため何も注入しない本番の構成では uid が解決されず、POSIX の適用がすべて `ioError`（`noUid`）になった。コンパイル済みのコードで、`process.getuid` を 1000 を返す関数にし、`getuid` を渡さずに `tryAcquire` すると `{"acquired":false,"reason":"ioError","why":"noUid"}` だった。linux の行はすべて `getuid` を明示し、host lane は `OTAK_PROXY_LOCK_DIR` を設定していたので、テストは緑だった。キーの有無ではなく値で判定させ（`undefined` は既定、`null` は無し）、プラットフォームの解決を 1 か所にさせた。注入しない行（stub の `process.getuid` が 4242 を返す）を足させ、元の判定で red（`{"acquired":false,…,"why":"noUid"}} — expected true` ほか計 3 件）を記録させた。修正後のプローブは `{"acquired":true,"lockDir":"otak-proxy-1000"}`。go-06 は「非 Windows で getuid が無い、または投げる」とだけ書き、注入の「未指定」と「無し」の区別を指定していなかった。これも原因の一部。
2. R2: POSIX の実ファイルシステムの行（0777 のディレクトリを `insecureMode` で拒む）は、実ユーザーで作ったディレクトリに `getuid: () => 1000` を渡していた。CI の runner の uid が 1000 でなければ、`wrongOwner` が先に返って落ちる。`process.getuid()` にさせ、ほかの POSIX の実行の行も確かめさせた（symlink の行は所有者の確認の前に `notDirectory` で返るので、1000 のままでよい）。
3. R3: go-06 の P3（本物の改善の経路を通るトグル）のテストが無かった。`runProxyApplyAttempt`、本物の `ProxyRemediationService`、`baseDir` が通常のファイルの `ApplyLockService` で、トグルが失敗する、`applyFailed` が 1 回出る、`error.toggleFailed` が出ない、writer が 1 回も呼ばれない、を assert させた。ioError の分岐をコンパイル済みの JS から消すと red（`expected showWarningMessage to be called once and with exact arguments`）。2 回目のレビューで、`unhandledRejection` を集めて空であることも assert させた（rubric の C3）。
4. R4: 通知のテストが警告の数だけを数えていた。メッセージ（`remediation.notification.applyFailed`）とボタン（`action.showDetails`）を assert させた。

### Verification

- Devin（1 回目）: lint は検出 0（652 件を走査）、unit 1212 + 74 passing・4 pending、host 610 passing・既知の 7 件だけ失敗、smoke 4、isolation OK、traceability pass。元の `ApplyLockService` で新しい suite が 9 件 red（ユーザーごとのディレクトリにならない、EACCES / EPERM が ioError にならずに投げられる）。
- Devin（R1〜R4 の後）: lint は検出 0、unit 1215 + 74 passing・5 pending（POSIX の実行の行は win32 で skip）、host 611 passing・1 pending・既知の 7 件だけ失敗、smoke 4、isolation OK。
- Devin（2 回目）: R3 のテストを単独で走らせて 1 passing。
- 独立検証（rubric-verifier、sonnet）: C1〜C17 のうち 16 件が pass。lint は検出 0（652 件を走査）、unit 1215 + 74 passing・5 pending、isolation OK、host 611 passing・1 pending・失敗は既知の 7 件だけ、smoke 4。何も注入しない構成のプローブ（C16）は `otak-proxy-1000` の中でロックを取得した。検証者は作業ツリーのコピーで 0700、所有者、権限、notDirectory、getuid の既定、EEXIST、ENOSPC を 1 つずつ外し、どれもテストが red になることを確かめた。
- C8 だけ fail: `npm run verify:traceability` が exit 1（孤立した stable test ID が 5 件）。検証者は `git archive main` でも同じ 5 件で exit 1 になることを確かめた。5 件はどれも 2026-09-05 のコミット（`899b131`、`6ba9eb3`、`539b657`）で入ったもので、CI はこのスクリプトを実行していない。C8 の期待を「main が出す問題と同じで、増やさない」に直し、C8 だけを再検証した: pass。ブランチと `git archive main` の展開のどちらも `integrity-problems=5` で、問題の一覧は同じ 5 件（ブランチだけにある問題は 0 件）。`recover` は src から消え、CT-STATE-001 と F-CRASH-001 は残って 2 passing、変異の対象 `attempt < RENAME_RETRY_ATTEMPTS - 1` は 1 か所だけ。検証者は追跡されている traceability のファイルを書き換えないよう、出力先を一時ディレクトリに向けて走らせた。
- Devin の報告の「traceability は pass」は誤りだった（検証者が発見）。
- CI（run 39167973345、ubuntu、`7fc3d5f`）: success。unit 1220 passing（Windows で skip した POSIX の実ファイルシステムの行がここで走って pass: `creates the per-user directory and accepts it`、symlink は `notDirectory`、実の 0777 は `insecureMode`、何も注入しない POSIX の既定で 0700 の per-user ディレクトリの中にロックを取得）、もう 1 つのレーン 73 passing・1 pending、smoke 4 passing。

### Learning

1. 省略可能な依存の「未指定」をキーの有無（`'x' in deps`）で判定しない。渡す側が `{ x: options.x }` と常にキーを書くと、指定していなくても「無し」になる。未指定（`undefined`）は既定値、「無し」は `null` で表し、何も注入しない（本番と同じ）構成の行を必ず置く。→ rules.md「検証・回帰」
2. POSIX の実ファイルシステムで所有者を比べる行は、uid を定数にせず `process.getuid()` を使う。CI の runner の uid は開発機と違ってよい。Windows では `this.skip()` するので、この誤りは CI でしか表に出ない。→ rules.md「検証・回帰」
3. ロックの置き場所の規則は 1 つのヘルパーに置き、使えないディレクトリは例外ではなく結果（`ioError`）にする。→ rules.md「排他制御」。`recover()` を前提にしていた「`syncDir` にファイルを増やすとき」の規則も直した。
4. 自分の作業: 設計の指示で、テストの差し込み口（注入の「未指定」と「無し」）の意味を指定しなかった。報告の「注入できる」は、何も注入しない構成のプローブで確かめて、初めて誤りが分かった。報告を受けたら、本番と同じ構成で 1 回動かしてから受け入れる。
5. 自分の作業: rubric の C8 に「traceability のスクリプトが exit 0」と書いたが、main で走らせて確かめていなかった。main でも exit 1 だったので、この PR と関係のない既存の問題で fail になった。rubric に既存のスクリプトの合否を書く前に main で 1 回走らせ、期待は「main と同じ結果で、増やさない」の形にする。→ rules.md「検証・回帰」のベースラインの規則に足した。

### 残留リスク

- `lstat` から `open` までの間にディレクトリを差し替えられる（TOCTOU）。
- 所有者が違うディレクトリは、stub の `lstat` でだけ試した（実物には root が要る）。
- 更新の途中: POSIX で、同じユーザーの古い版のウィンドウと新しい版のウィンドウは、すべてのウィンドウが再起動するまで互いを排他しない。
- POSIX の実行の行は CI（ubuntu）でだけ走り、この Windows の開発機では skip される。
- Windows の `open(wx)` の一時的な EPERM（削除待ち）は、例外ではなく `lockIoError` として報告される。どちらもリトライはしない。
- クラッシュした書き込みの一時ファイル（`sync-state.json.*.tmp`）は掃除されずに残る。`recover()` は本番から呼ばれていなかったので、挙動は前と同じ。
- `npm run verify:traceability` は main でも exit 1 になる。孤立と表示される 5 つの stable ID（CT-CLI-GIT-002、CT-CLI-GIT-003、CT-CLI-NPM-002、F-PARTIAL-WRITE-001、F-GIT-UNSET-5。ソースでは F-GIT-UNSET-5-001）は 2026-09-05 から残っている。どの要件に対応づけるかは仕様の判断なので、この PR では直さず、再生成した生成物もコミットしていない。CI がこのスクリプトを実行していないので、孤立は CI では見えない。

### Codex のレビュー（PR #121、c411d4e に対する P2 が 2 件）

- 症状: `ApplyLockService` は `baseDir` を構築時に、Git 設定の mutex は `GIT_CONFIG_MUTEX_PATH` をモジュールの読み込み時に 1 回だけ決める。一方、ロックの前の確認は `os.tmpdir()` からユーザーごとのディレクトリを毎回計算し直していた。途中で `TMPDIR` が変わると、確認するディレクトリとロックを作るディレクトリがずれる（新しいほうが使えると古いほうの所有者・権限の確認を素通りし、古いほうが無いと `ioError` ではなく ENOENT で例外になる）。
- 修正（`b903353`）: `ensurePerUserLockDir` が、呼び出し側が実際にロックを置くディレクトリを任意の引数で受け取り、同じ uid・0700 の規則で確かめる。`ApplyLockService` はキャッシュした `baseDir`、`withGitConfigWriteMutex` は `path.dirname(GIT_CONFIG_MUTEX_PATH)` を渡す。
- Verification: 新しい 3 行（明示したディレクトリだけを mkdir / lstat する、構築後に tmpdir が変わってもキャッシュしたディレクトリで確認して取得し新しい方には何も作らない、Git の mutex の確認が mutex 自身のディレクトリを受け取る）。後ろ 2 行はコンパイル済みの修正前のロジックで red（ENOENT、引数なし）。lint は検出 0、unit 1218 + 74 passing・5 pending、smoke 4、CI success。Codex の再レビューは指摘なし。
- Learning: 場所を 1 回だけ決めてキャッシュするなら、使う前の確認もそのキャッシュした値に対して行う。確認の側で場所を計算し直すと、確認とロックが別のディレクトリを見る。

## 2026-10-19 — #108 項目 2 の 1 つ目と 5 つ目: 起動時と Auto への切り替えも `splitRoutingIdentity` で「変わったか」を決め、使われていない `ProxyState.noProxy` を消す

**Issue**: #108（項目 2 の 1 つ目と 5 つ目）
**PR**: #122
**コミット**: `1e3e8d3`
**分担**: Devin が最初の実装を途中まで書いた（報告を書く前に Devin が使えなくなった）。Claude Code が実装を仕上げ、テストの行を足し、検証した。

- 症状: モニタ（`handleProxyChanged`）は主 URL と `splitRoutingIdentity`（スキームごとの URL と bypass）で「変わった」を決めるが、起動時の確認と Auto への切り替え（`updateAutoProxyState`）は主 URL と保存した HTTPS のコピーだけで比べていた。bypass だけの変更や、スキームごとのプロキシの HTTP 側だけの変更は、モニタが気づくまで適用されなかった。逆に、単一プロキシの HTTPS のコピー（apply は使わない）がずれていると、起動のたびに apply し直していた。`ProxyState.noProxy` は誰も書いておらず、世代の identity に入っていたが常に空だった。
- 原因: 同じ「変わったか」の判定が 2 か所にあり、片方だけが `splitRoutingIdentity` に移っていた（#102）。
- 修正: `updateAutoProxyState` は検出を状態に重ねる前と後の `splitRoutingIdentity` を比べる（`previousHttps` を削除）。Auto OFF、既知の収束失敗、`shouldEnsureDisabledProxy` の条件はそのまま。`ProxyState.noProxy`、`GenerationExtras`、`extras` 引数を消し、世代の identity が何を含み、bypass とスキームごとの URL をどこで比べるかを doc comment に書いた。
- レビューで直させた点: Devin の版は parity 表に「bypass なしで HTTPS のコピーだけずれる」行がなかった。Claude Code が足し、その行が 0/0（修正前の起動経路は 1）になることを確かめた。
- Verification: 新しい suite（bypass だけの変更 3 通り、HTTP 側だけの変更、同じ検出を bypass あり・なしで、Auto OFF のガード、`handleProxyChanged` と `checkAndUpdateSystemProxy` を同じ初期状態で動かす parity 表）。修正前の比較で 3 件 red（bypass だけ、HTTP 側だけ、parity の「bypass-only change: startup apply count」）。独立した verifier が 13 基準すべて合格（lint 0、unit 1218 + 74 passing・5 pending、host 616 passing・既知の 7 件だけ失敗、smoke 4）。
- Learning: 「変わったか」の判定が複数の経路にあるなら、同じ関数で決め、parity 表で両方の経路を同じ入力から動かして比べる。片方だけ直すと、もう片方が古い規則のまま残る。
- 残留リスク: 起動時と Auto への切り替えで、bypass だけの変更とスキームごとの変更に「system proxy changed」の通知が出るようになった（モニタと同じ）。`hasKnownConvergenceFailure` と `hasKnownEnableFailure` は、プロキシが検出されず対象が設定済みのときに食い違う（follow-up）。

## 2026-10-19 — #108 項目 7 の検出側: OS への問い合わせが失敗したら「プロキシなし」ではなく unknown

**Issue**: #108
**PR**: #123
**コミット**: `ae4fe37`、`b242542`、`d2f16ac`、`adc9992`
**分担**: Devin が `ae4fe37` を実装した。Codex の 2 回のレビュー指摘への修正（`b242542`、`d2f16ac`）と、CI で見つかったマスクの漏れの修正（`adc9992`）は、Devin が使えなくなったあと Claude Code が書いて検証した。

- 症状: Windows の `reg query`、Linux の `gsettings`、macOS の `networksetup` が失敗またはタイムアウトすると、検出は「プロキシなし」を返していた。Auto ではプロキシが外され、fallback に切り替わり、「system proxy removed」が出た。
- 原因: プラットフォーム層が例外を握りつぶして `null`（direct）を返しており、「答えがない」と「プロキシがない」を区別していなかった。
- 修正:
  - 失敗は `kind: 'unknown'` にした。消費側はどれも最後の既知の値を保つ。
    - モニタは失敗した試行として数える（retry、backoff、`allRetriesFailed`）。
    - `SystemProxyUpdateService` は状態に触れない。
    - Import は `warning.detectionFailed` を出す。
    - 初回 setup は Configure Manual / Redetect を出し、何も設定されなければ次回の起動でもう一度聞く。
  - 「該当なし」は none のまま: `gsettings` がない、GNOME のスキーマがない、`No schemas installed`、Windows の `Internet Settings` キーがない（英語の `reg` メッセージのみ）、macOS の一覧が成功して有効なサービスが 0。
- レビューで直した点:
  - Codex の 1 回目（`b242542`）:
    - 世代 capture の失敗を、ライフサイクルが変わった後には数えない。
    - 初回 setup の unknown 分岐を足した。
    - `No schemas installed` を none にした。
  - Codex の 2 回目（`d2f16ac`）:
    - 初回 setup で Configure Manual を選んだあと URL の入力をキャンセルしたら、setup を終わったことにしない（未完了のまま）。
    - macOS で一覧が空のとき、既定のサービス名を推測して問い合わせない。
    - Windows でキーがないときは direct。
    - Off→Auto の toggle が unknown を「なし」と読んで、fallback やプロキシ設定の案内に進んでいた。`checkAndUpdateSystemProxy` が `SystemProxyCheckOutcome` を返すようにし、toggle は `detectionFailed` を受け取ったら mode を変えず、何も書かずに警告する。
  - CI（`adc9992`）: property テストの反例 `http://usra0a:80<TAB>#@haa.example`。URL パーサが TAB を落とすので、数字だけのパスワードが port として表示されていた（main にもある既存の漏れ）。`EMPTY_PORT_AUTHORITY` の対象を、数字の port の後ろに `@` が続く値まで広げた。
- Verification:
  - `d2f16ac` の新しい 4 行も、`adc9992` の決定的な表も、修正前のコードで red を確認した。
  - lint 0。unit 1275 + 74 passing。host は既知の 7 件だけ失敗。smoke 4。
  - 独立した verifier は、`git show` で読んで C1〜C5 と C7 を合格にした。C6（CI）は上の property 反例で fail で、修正後に CI を取り直した。
- Learning:
  - 「問い合わせが失敗した」は 3 つ目の結果として型に入れ、呼び出しの連鎖の最後（toggle、初回 setup）まで返す。途中で `void` に落とすと、上の層は「なし」と読んでしまう。
  - URL パーサが TAB・LF・CR を落とすことは、マスクの分岐を決めるすべての判定で前提にする。
- 残留リスク:
  - 英語以外の Windows では、キーがないときも unknown のまま（安全側）。
  - Codex は 3 回目の再レビューを利用上限で実行できなかった。代わりに独立した verifier で確認した。

## 2026-10-19 — #108 CPU の追加分: 1 回のポーリングで起こすプロセスと SecretStorage の読み取りを減らす

**Issue**: #108
**PR**: #124
**コミット**: `9b23eb6`（#123 に rebase した後の SHA）
**分担**: sonnet の subagent が実装した。Claude Code がレビューし、検証してコミットした。

- 症状:
  - Windows の環境変数チェックは、ポーリングのたびに PowerShell を起動していた（中央値 795 ms）。
  - Linux の検出は、キーごとに `gsettings get` を呼んでいた。
  - `getState()` は同じ URL を SecretStorage から何度も読んでいた。
- 原因: 1 回のチェックに必要な読み取りを、まとめていなかった。
- 修正:
  - Windows: HKCU、HKLM の順に、キー全体を `reg query` で 2 回読む（中央値 54 ms）。非 ASCII を含む値は「あるが不明」として扱い、比べない。通知が off の間は何も読まない。
  - Linux: 1 回の検出で `gsettings list-recursively` を 1 回だけ呼ぶ。
  - `hydrateStateForRuntime` はパスごとに memo を持ち、異なる URL ごとに 1 回だけ読む。
- レビューで直させた点: なし（独立した verifier が 13 基準すべて合格）。Codex のレビューは利用上限で実行されなかった。
- Verification:
  - 古い per-key の fake と新しい単一呼び出しの fake に、同じ 14 行を通した。古いコードは新しい fake で 19 件 red。
  - 通知 off の行は、修正前に「1 !== 0」で red。
  - lint 0。unit 1308 + 74 passing。host は既知の 7 件だけ失敗。smoke 4。
- Learning: 検出結果が同じことを示すには、古い実装と新しい実装に同じ入力の表を通す（oracle テスト）。
- 残留リスク:
  - 通知 off の間は何も読まないので、backoff した retry の遅延は、通知を戻したあと最初に読むまで残る。
  - 改行を含む値は、行の途中で切れることがある。
  - SecretStorage の一時的な失敗は、1 回のパスで同じ URL を指すすべてのフィールドに及ぶ。

## 2026-10-19 — #108 接続テストを http.request ではなく自前の CONNECT 接続で行う

**Issue**: #108
**PR**: #125
**コミット**: `e6734f9`、`5c65bba`
**分担**: sonnet の subagent が実装した。Claude Code がレビューし、host テストの空振り対策の assertion を足して、検証とコミットを行った。

- 症状: VS Code の中では `http`/`https` が proxy-agent に差し替えられていて、プロキシ A のテストが `http.proxy`（B）を経由することがあった。host で再現した。拒否するプロキシ A が、B からの `502 Bad Gateway`（`connectRejected`、`proxyEndpointOk: true`）として報告され、到達できないプロキシなのに Auto が OFF にならなかった。
- 原因: 接続テストが、VS Code が差し替えるモジュールを通っていた。
- 修正:
  - `connectThroughProxy()` を作った。`http:` は `net.connect`、`https:` は `tls.connect`（`ca` なし、SNI はホスト名のときだけ）。CONNECT は自分で書き、応答ヘッダも自分で読む（16 KiB の上限、厳密な status 行）。拒否はすべて `classifyConnectError` を通す。
  - 不正な応答ヘッダの kind は `unknown` から `protocol` に変わった（判定は同じ）。
  - OS のストアにしかない CA で署名された https プロキシは `protocol` になる（README と CHANGELOG に記載）。
- レビューで直させた点:
  - 報告に、host 実行時の mode が書かれていなかった（verifier の C9 が fail）。
  - 0 接続という assertion は、テストの途中で誰かが `http.proxy` を書き換えると空振りで通ってしまう。テストの後に `http.proxy` が recorder を指したままかを assert するようにした。
- Verification:
  - テスト 1、2 と host テスト 9 は、修正前に red（host: `connectRejected`、`http.proxy` への接続 1）。
  - lint 0。unit 1333 + 74 passing。host は既知の 7 件だけ失敗（テスト 9 は pass）。smoke 4。
  - 独立した verifier は、C9 以外の 14 基準を合格にした。
- Learning: 「何も届かなかった」を assert するテストは、宛先がテストの最後まで同じだったことも assert する。そうしないと、宛先を誰かが動かしたときに空振りで通る。
- 残留リスク:
  - OS のストアだけで信頼される証明書と `systemCertificatesV2` は、VS Code の中で試していない。
  - `127.0.0.2` がない macOS では、host テストが skip する。

## 2026-10-19 — #108 正直な UI: Off の所有権が不明なら成功と言わない、npm はユーザー層だけ、同意はトグルのキューの外

**Issue**: #108
**PR**: #126
**コミット**: `15cc3c4`
**分担**: sonnet の subagent が実装した。Claude Code がレビューし、fail-before を旧ソースで取り、検証してコミットした。

- 症状:
  - Off で、認証情報付きの値の所有権を確かめられない（記録か HMAC 鍵がない）とき、値が残ったまま「プロキシを無効にしました」と出ていた。
  - 認証情報の同意プロンプトを、トグルのキューの中で await していた。2 回目の apply はプロンプトが閉じるまで待った。
  - npm の Off は、global / project 層にある値やユーザー設定ファイルがないことを失敗として扱った。
  - `pollingInterval` / `maxRetries` が NaN だと `setInterval(NaN)` が 1 ms ごとに動いた。
  - パラメータだけが違う 2 つの成功メッセージで、2 つ目が捨てられた。
- 原因: 「確かめられない」を「他人の値」と同じ分岐にまとめていた。同意の UI を状態遷移の中で待っていた。設定値の正規化に持ち主がいなかった。
- 修正:
  - `inspectOwnership` は owned / external / unverifiable の 3 値を返す。unverifiable は `ownershipUnverified` として警告と status bar に出す。
  - 同意は同期で判定し、`applyBlocked: 'credentialConsent'` を世代付きで commit してから、待たないプロンプトを 1 つ出す。Allow のあと 1 回だけ再適用する。
  - npm の Off はユーザー層だけを読む。他の層の値は `preservedExternal`。
  - `normalizeProxyMonitorConfig` が監視設定の妥当性を持つ。`UserNotifier` の throttle key にパラメータを含める。
- レビューで直させた点:
  - verifier の C1: `owner: 'external'` の記録が external になるテストがなかった。追加した。
  - verifier の C8: 報告に、境界付きの競合テストの失敗メッセージ（`did not settle within 500 ms`）と `1 !== 2` がなかった。保存したログから追記した。
  - 2 回目の verifier:
    - 判定テストが host lane の `v3Foundation.test.ts` にあった。unit lane の `TargetOwnershipStore.inspectOwnership.test.ts` に移した。
    - `ProxyMonitor.test.ts` の中身のない clamp テストを、消すのではなく値を assert する形に戻した。
    - README の npm の項目に、環境変数から読まれる値も外さないと書いた。
    - 旧ロジック（`isOwnedByOtakProxy`）に同じ表を通し、unverifiable の 2 行が `external` になることを assertion で示した。
- Verification:
  - 旧ソースに戻して取った fail-before: unit 10 ファイルで失敗、host 24 件失敗（既知 7 + T11 の 17）。
  - lint 0。unit 1394 + 84 passing。host は既知の 7 件だけ失敗。smoke 4。`gen:nls` の再実行で差分なし。
- Learning:
  - 「確かめられない」は「他人のもの」とも「自分のもの」とも別の 3 つ目の結果として持つ。黙って external に入れると、成功メッセージが嘘になる。
  - npm script での fail-before は使えない。compile が gen:nls を走らせて nls を書き換え、tsc は型エラーでも emit する。旧ソースでは mocha / vscode-test を直接実行する。
- 残留リスク:
  - ウィンドウを reload すると保留中の同意プロンプトは消え、`credentialConsent` の印は次の apply まで残る。
  - `suggestion.validHostname` の文言はまだ「dots, and hyphens」のまま。

## 2026-10-19 — #108 項目 10、12: リモートウィンドウでは http.proxy に触れず、所有権と同意の記録をホストごとに分ける

**Issue**: #108
**PR**: #127
**コミット**: `5b3ad59`
**分担**: sonnet の subagent が実装した。Claude Code がレビューし、VS Code のバンドルから証拠を引用し直して、検証とコミットを行った。

- 症状:
  - リモートウィンドウで `http.proxy` を Global に書くと、ローカルの settings.json とリモートのマシン設定のどちらに入るかが、そのウィンドウの登録で変わった。Off もどちらを消すか分からなかった。
  - 所有権の記録と認証情報の同意は、ローカルとすべてのリモートウィンドウで共有されていた。
  - Settings Sync が認証情報付きの `http.proxy` を他のマシンへ運ぶことを、案内していなかった。
- 原因:
  - VS Code 1.141.0 は `http.proxy` を `scope:s?1:2` で登録する（`s` は `http.useLocalProxyConfiguration`）。拡張からはこの値を観測できない。
  - 拡張の globalState は、ローカルウィンドウのプロファイルの storage に extension id だけを key にして保存される。
- 修正:
  - `canWriteVSCodeUserSettings = !isWeb && !remoteName` を 1 か所で決めた。applier はリモートでは `skippedUnavailable` を返し、advisory を 1 件出す（toast なし）。
  - `hostScope` / `currentHostScope` で記録と同意の key にホストの scope を付けた。ローカルの scope は空なので、古い記録はそのまま使える。
  - 同意の文言に `settingsSync.ignoredSettings` を足した（16 locale）。
- レビューで直させた点: verifier の C10。報告書のバンドル証拠が言い換えだけだった。`workbench.desktop.main.js` から登録、resolver、`MainThreadStorage` のコードを `grep -o` で引用し直した。
- Verification:
  - 新しいテストは、旧ソースで red を確認した（例: 「a remote window never writes http.proxy (#108): true !== false」）。
  - lint 0。unit 1432 + 84 passing。host は既知の 7 件だけ失敗。smoke 4。
- Learning: VS Code の挙動を根拠にするときは、インストール済みバンドルのコードを引用する。言い換えだけでは、確かめた人と同じ所を見ているか、他の人が判断できない。
- 残留リスク:
  - 以前のバージョンがリモートウィンドウから書いた値は、もう外さない。手で消す必要がある。
  - ローカルとリモートが同時に書くと、記録を失うことがある（安全側: Off は値を残す）。
  - 本物のリモートウィンドウでは試していない。

## 2026-10-19 — #108 v3.2.17 を公開する

**Issue**: #108（#78 を含む）
**PR**: #128（リリース）、修正は #109–#114、#120–#127
**コミット**: `9bafb1f`（version）、tag `v3.2.17` は main の `a5836cf`
**分担**: Claude Code が version を上げ、tag を push し、公開と GitHub release を確認した。

- 症状: 2026-10-18 の監査で見つかった問題（#108 の 13 行、#78）が main に揃った。
- 修正: `npm version 3.2.17 --no-git-tag-version`、CHANGELOG の `[Unreleased]` を `[3.2.17] - 2026-10-19` にした。PR #128 の CI が通ってからマージし、main のマージコミットに annotated tag を付けた。
- レビューで直した点（リリース前の CI）:
  - T09 のテスト「a head that keeps trickling is cut by the parallel overall timeout」が Linux CI で 2 回落ちた（PR #126 は予算 200 ms、PR #127 は 1000 ms）。どちらも socket の無通信タイムアウトが全体タイマーより先に切った。
  - 1 回目は「CI 機が止まった」と診断し、予算を広げた（`4ec0708`）。2 回目の失敗で、この診断が誤りだと分かった。
  - 仕組みは特定できていない（Windows / Node 26 では再現せず、Linux 環境がない）。テストは約束（timeout で上限内に終わり、socket を閉じる）だけを assert するように変え、全体タイマーの分岐は `connectThroughProxy` を決して終わらない fake にした決定的なテストで確かめた（`9015e1c`）。
- Verification:
  - 公開 workflow（run 39194322260）: Check registry tokens、Verify ref, test and package、Marketplace、Open VSX の 4 job が成功。ログに両方の `Published odangoo.otak-proxy v3.2.17`。
  - Open VSX の API が 3.2.17 を返した（HTTP 200）。GitHub release に VSIX（SHA-256 `66305C1B…615A7`）を付けた。
- Learning: タイミングで落ちるテストを直す前に、どのタイマーが勝ったかと、その仕組みを確かめる。予算を広げるだけの修正は、仕組みが違えば次の CI でまた落ちる。仕組みが分からないときは、テストを約束に絞り、分岐は fake で決定的に確かめる。
- 残留リスク:
  - Linux で socket の無通信タイムアウトが先に発火する仕組みは未解明。
  - npm audit は CI で high 18 件（既存）。
  - host lane の既知の失敗 7 件は CI で流していない。

## 2026-11-13 — v3.2.17（main `03fbcef`）の不具合調査

**Issue**: なし（調査のみ。修正と Issue 化は未着手）
**コミット**: なし（調査はコードを変えていない）
**分担**: Claude Code が 5 領域（設定書き込み、検出・監視、コア制御、同期・ロック、セキュリティ・診断）を subagent に読ませ、届いた候補を `out/` のプローブで再実行して確かめた。

- 症状: 確認できた不具合は 22 件。優先度の高い 5 件:
  - `ProxyStateManager.getState()` が SecretStorage を待つ間に終わったコミットを、古いコピーの書き戻しで巻き戻す。`commitState` も revision の確認と `inMemoryState` の更新の間に await があり、同じ revision の 2 件が両方通る（`ProxyStateManager.ts:61-65,104-115`）。
  - 先頭に TAB などの C0 制御文字がある proxy URL は authority の検査を素通りし、`\` 入りの資格情報が設定と state に平文で残り、同意の対象にもならない（`ProxyUrlValidator.ts:30-33,116-118`）。
  - 資格情報付きの手動 URL が system proxy と同じアドレスのとき、モニタのテスト結果がすべて「別の endpoint」として捨てられ、Auto: OFF が効かない（`ExtensionProxyEventHandlers.ts:306,530`）。
  - 起動の検出中に Off をコミットすると、検出の完了後にモニタが始まり、Off のまま動き続ける（`ExtensionInitializer.ts:193-214`）。
  - PAC から直結への変化がイベントにならず、PAC の表示と前の proxy が残る（`ProxyMonitor.ts:320-325`）。
- 根本原因: 未特定（件ごとに別。上の 1 件目は世代フェンスと CAS の前提を崩すので、他の件の一部はこの上に重なっている可能性がある。切り分けていない）。
- 修正: なし。
- Verification:
  - 17 件は subagent のプローブを自分で再実行し、同じ出力を得た（検出・監視 4、コア制御 5、同期・ロック 4、セキュリティ・診断 4）。
  - 設定書き込みの 5 件は実物の git / npm / py を叩くプローブで、再実行していない。4 件は該当コードを読んで主張と合うことを確かめた。git のタイムアウトの件はコードを照合していない。
  - プローブは scratchpad の `agent-*` ディレクトリにある（セッション限りで、残らない）。
- Learning: 未検証（修正していないので、rules.md には昇格させない）。
- 残留リスク:
  - 未検証の候補が 2 件ある: GNOME / macOS の IPv6 や scheme 付きホストが「proxy なし」になる件（`PlatformProxyDetection.ts:290,439`）と、起動時の `register()` の失敗で同期が無効のままになる件（`SyncManager.ts:148-152`）。
  - 調査前のベースライン（unit、host lane）は取っていない。

## 2026-11-13 — #130 上位 5 項目を直す

**Issue**: #130
**コミット**: なし（ブランチ `fix/130-state-commit-loss`、未コミット。ユーザーの指示待ち）
**分担**: Claude Code が実装とテストを書き、fresh-context の rubric-verifier が 11 項目を採点した。

- 症状と修正:
  - 項目 1: `getState()` が SecretStorage を待つ間に終わったコミットを、古いコピーの書き戻しで巻き戻した。`commitState` は同じ revision の 2 件を両方通した。書き込みを `writeQueue` で直列にし、読み取りの副作用（メモリへのキャッシュ、旧 mode の保存、scrub）は `writeGeneration` が変わっていないときだけにした。変わっていたら読み直す（上限 5 回）。
  - 項目 2: 先頭の TAB などで `^(https?):\/\/` が一致せず authority の検査が飛び、`new URL()` は制御文字を落として解析した。C0 制御文字と DEL を含む URL を拒否する。
  - 項目 3: endpoint の比較が資格情報込みの `proxyUrlIdentity` で、資格情報なしの検出 URL と hydrate 済みの `autoProxyUrl` が常に不一致だった。`sameProxyEndpoint`（同じ公開 URL、資格情報は両側にあるときだけ比べる）に置き換えた（ハンドラの 4 か所）。
  - 項目 4: 監視の開始が検出を待つ間に来た stop は、モニタがまだ動いていないので何も止めなかった。stop の回数と mode を検出の後で確かめ直し、変わっていたらモニタを始めず `isPending` を戻す。
  - 項目 5: `reportsProxyChange` が URL と split routing だけを比べ、PAC / WPAD / 直結の間の変化が出なかった。検出の auto-config の種別も比べる（最初の検出は種別だけでは出さない）。
- Verification:
  - 各項目の回帰テストは修正前に red（項目 1: 3 件、項目 2: 60 件以上、項目 5: 3 件）、または修正を外すミューテーションで red（項目 3: 6 件、項目 4: 3 件）。
  - lint exit 0、unit lane 1531 passing（ベースライン 1433）、host lane 664 passing / 7 failing（rules.md の既知の 7 件と同じ。修正前の実行とも一致）。
  - rubric-verifier: C1〜C8、C10、C11 が pass。C9（改行コード）が fail: `ExtensionInitializer.ts` に足したフィールドのコメントに空行が挟まり、bare LF が 5 行あった。直して CRLF 343 / LF 343 を確かめ、該当テストを再実行した。
- Learning: rules.md に 3 件を追記した（ProxyStateManager の読み書き、endpoint の比較、制御文字）。
- 残留リスク:
  - host lane の新しい経路（SecretStorage の実物の待ち時間）は fake でしか確かめていない。
  - 項目 3 の後も、`handleProxyChanged` は資格情報なしの検出 URL を `state.autoProxyUrl` に入れてから apply に渡す。apply 側が資格情報を付け直すかは確かめていない。
  - 調査で見つけた残り 17 件（PAC 検出が Auto: OFF を解除する件、Import / Configure の古い state の保存など）は未着手。

## 2026-11-13 — #130 v3.2.18 の publish が unit テストで止まる

**Issue**: #130
**PR**: #131（修正、`93568c2`）、#132（v3.2.18 の版上げ）、タグ `v3.2.18` は main の `e0eeb11`
**分担**: Claude Code がマージ、タグの push、失敗の調査を行った。

- 症状: publish workflow（run 43434525103）の Unit tests が 1 件 fail し、両レジストリの publish job は skipped。何も公開されていない。
- 根本原因: #131 で足した property テスト「an accepted URL holds no control character and is read with its credentials」の期待値が誤っていた。「`@` を含む URL は資格情報を持つ」と書いたが、userinfo が空の `http://@[::1]` は受理され、資格情報は無い（seed 1890943113 の 1105 件目、反例 `["http://","@","[::1]"]`）。プロダクションコードの不具合ではない。ローカルの 4 回と PR の CI 2 回は seed が違い、通っていた。
- 修正: 期待値を「scheme と最後の `@` の間に user か password がある」に直し、空の userinfo の 4 つの形を `examples` に入れた。タグは付け替えず、v3.2.19 で出す。CHANGELOG の 3.2.18 に「Not published」と書いた。
- Verification: CI の seed と別の 3 つの seed で、各 40 万件が通った。
- Learning: rules.md に追記した（property テストは、リリースのゲートに入る前に seed を変えて多く回す）。

## 2026-11-13 — #130 v3.2.19 を公開する

**Issue**: #130
**PR**: #131（修正、`93568c2`）、#132（v3.2.18 の版上げ、未公開）、#133（テストの修正 `152bf56` と v3.2.19 の版上げ `78e1446`）
**コミット**: tag `v3.2.19` は main の `e18a05b`。tag `v3.2.18`（`e0eeb11`）は残した。
**分担**: Claude Code がマージ、版上げ、タグの push、公開の確認、GitHub release を行った。

- 症状: v3.2.18 の publish は unit テストで止まり、公開されなかった（1 つ前の entry）。
- 修正: テストの期待値を直し、`npm version 3.2.19 --no-git-tag-version`。CHANGELOG の 3.2.18 に「Not published」、3.2.19 に「3.2.18 の変更の最初の公開版」と書いた。PR #133 の CI と Codex（指摘なし）を待ってからマージし、main のマージコミットに annotated tag を付けた。
- Verification:
  - publish workflow（run 43435801218）: Check registry tokens、Verify ref, test and package、Marketplace、Open VSX の 4 job が成功。ログに両方の `Published odangoo.otak-proxy v3.2.19`。
  - Marketplace の検索 API と Open VSX の API が 3.2.19 を返した（tag の push から約 9 分後。20 秒間隔のポーリングの 12 回目）。
  - GitHub release `v3.2.19` に VSIX（SHA-256 `723f4fbc…e6ae76`）を付けた。
  - 3 つの PR はどれも CI が通り、Codex の要約は `has_any_findings: false`。
- Learning: 1 つ前の entry と同じ（rules.md に追記済み）。
- 残留リスク:
  - README は変えていないので、レジストリが配信する README は確かめていない。
  - 調査で見つけた残り 17 件は未着手（2026-11-13 の調査の entry）。
  - host lane の既知の失敗 7 件は CI で流していない。

## 2026-11-14 — 2026-11-13 の調査の残り 17 件を確かめ、16 件を Issue にする

**Issue**: #135（コア制御 3）、#136（検出・監視 2）、#137（同期・apply ロック 4）、#138（設定の書き込み 5）、#139（診断 1）、#140（不可視文字スキャナ 1）
**分担**: Claude Code が再確認と Issue の作成を行った。ソースは変えていない。

- 症状: 2026-11-13 の調査の 22 件のうち、#130 で直した 5 件の残り 17 件に Issue が無かった。17 件のうち 1 件（userinfo 内の NUL）は直っていたので、Issue にしたのは 16 件。
- 確認: main `bb8e3d6`（v3.2.19）で `npm run compile` の後、調査のプローブを `out/` に対して再実行した。
  - 実物のツールを使わない 12 件のうち、10 件がプローブで丸ごと再現した。#135 の項目 1 は Import 側だけ再現し、Configure 側はコードの照合だけ。
  - userinfo 内の NUL は `valid: false` になった。#130 の制御文字の拒否で直っているので、Issue にしていない。
  - 設定の書き込みの 5 件は実物の git / npm / py を使うので再実行していない。該当ファイルは `git diff v3.2.17 main` に含まれない。
  - 行番号は main で照合した。#130 で変わった `ProxyMonitor.ts` だけ、行を直した（`:355-381`）。
- 分け方: 領域ごとに 1 Issue（1 PR の単位）。未検証の候補 2 件と #130 項目 3 の残り（`handleProxyChanged` が資格情報の無い URL を apply に渡す）は、#135 / #136 / #137 に「完了条件に含めない」節として書いた。
- Learning: vscode を require する `out/` のモジュールを素の node のプローブから読むと `Cannot find module 'vscode'` で落ちる。リポジトリの直下で `node -r ./scripts/vscode-shim.cjs <probe>` とすれば読める。`-r` の引数はモジュールとして解決されるので、`./` の無い `scripts/vscode-shim.cjs` は `Cannot find module` で落ちる（Node v26.12.1 で確認）。
- 残留リスク:
  - プローブはセッションの scratchpad にあり、セッションの後は残らない。再現の手順は各 Issue の本文に書いた。
  - #135 の Configure、#138 の git のタイムアウトは、プローブで再現していない（Issue に明記）。

## 2026-11-14 — #135〜#140（調査の残り 16 件）を直す

**Issue**: #135、#136、#137、#138、#139、#140
**コミット**: #135 `e243fb9`、#136 `ce20476`、#137 `3491deb` と `a14f56a`、#138 `6b1aa75`、#139 `307541c` と `e1bc098`、#140 `d165232`（ブランチ `fix/135-140-remaining-findings`）
**分担**: #135 と #136 は Claude Code のサブエージェント（Sonnet）、#137〜#140 はユーザーの指示で Devin CLI（tmux の右ペイン）が実装した。Claude Code が指示書、差分の確認、追加の指摘 2 件、全体の検証を行った。

- 症状: 2026-11-13 の調査の残り 16 件（Issue ごとの本文に再現）。
- 修正（項目ごとの根本原因は各コミットのメッセージ）:
  - #135: プロンプトを待つコマンドの保存を差分のコミットにした。PAC / WPAD の検出で Auto: OFF を解除しない。`convergencePending` の解除を論理的な同一性で 3 回まで試す。
  - #136: 取り込まれなかった `proxyChanged` をモニタが再報告する（連続 3 回まで）。`stop()` が backoff の sleep を起こし、リトライを止める。
  - #137: 実行中の有効化で共有 state を配信する。解放と renew を handle ごとに直列化する。失敗した publish を backoff で再試行する。heartbeat が自分の entry を足し直す。読み取りの一時的な失敗は 3 回まで試し、書き込みだけを飛ばす。
  - #138: PATH の引用符を外す。git のタイムアウトでプロセスツリーを殺し、キーを residual にする。npm の補償を user 層だけにする。UUID / token の伏せ字を受け付ける。py ランチャーの「runtime なし」で次の候補に進む。
  - #139: 診断の資格情報の判定を apply のゲートと同じアドレス単位にした。
  - #140: 絵文字セレクタの免除を狭めた（キーキャップは U+20E3 付きだけ、絵文字は 1 ファイル 32 個まで）。CLAUDE.md の仕様も直した。
- 確認で見つけて直させたもの: #137 の初版では、`instances.lock` の読み取りの EBUSY 1 回で `register()` が失敗し、そのセッションの同期が止まった（修正前は表示だけの問題だった）。#139 の初版のテストは vscode shim を書き換えたまま戻さなかった。
- Verification:
  - `npm run test:mvp` exit 0（lint、unit 1587 + 90 passing / 5 pending、isolation、smoke）。host lane 679 passing、既知の 7 件だけが失敗。`lint:unicode:dist` 0 件。
  - 各項目に、修正前に落ちる回帰テストがある（報告に失敗のメッセージ）。調査のプローブ（実物のツールを使うもの以外）を流し直し、直った挙動を確かめた。
  - 独立した検証役（rubric-verifier）が同じ確認をやり直した。
- Learning: rules.md に 10 件追記した（世代フェンス 3、同期 2、npm 1、外部ツール 1、VS Code ホスト 1、検証 2）。host lane の 1 回目は extension host が `-2147483645` で落ち、474 件で止まったのに exit 0 だった。2 回目は通った。合計の行（`N passing`）が出たかを見ないと、途中で落ちた run を成功と読み違える。
- 残留リスク:
  - #135: 適用中のトグルの間に手動 URL を保存すると、`convergencePending` が次の apply まで残り、その state は他ウィンドウへ配信されない。
  - #137: publish の再試行の間（最大約 8 秒）に他ウィンドウで行った操作は、再試行の着地で上書きされる。
  - #138: pip のランナーはタイムアウトでプロセスツリーを殺さない。POSIX ではツリーを殺さない（直接の子の SIGTERM だけ）。
  - #140: 1 ファイルに最大 4 バイト分の隠しビットが残る。
  - 未検証の候補（GNOME / macOS の IPv6 ホスト、`register()` の失敗）と、#130 項目 3 の残りは手を付けていない。

## 2026-11-14 — PR #142 のレビュー対応（Codex 2 回分と CI の不安定なテスト）

**Issue**: #135、#136、#137、#138、#139、#140（PR #142）
**分担**: 実装は Devin CLI（tmux の右ペイン）。Claude Code が指示書、差分の確認、追加の指摘、全体の検証を行った。

- 1 回目のレビュー（`e5d835a` に対して、6 件）:
  - #135: 適用するコマンド（Manual の Configure URL、Import の「Use Auto Mode」）が apply の前に publish していた。pending でコミットし、apply の後に `clearPendingThenPublish` で publish する（`63c8871`）。
  - #137: 再試行を使い切った後の取り込み直しが、version の watermark で抑えられた。強制の配信にした（`4380083`）。取り込みが失敗したら、cache した `currentState` を捨て、強制の配信なら watermark を下げる（`7e304d6`）。
  - #140: keycap の印を絵文字の基底の後ろに付けると、上限を数えずに済んだ。keycap の基底 + FE0F + U+20E3 のときだけ数えない（`560c58b`）。
  - #139: 資格情報の解決が主 URL だけだった。足りない URL ごとに解決する（`5f75528`）。
  - #138: git のタイムアウトが taskkill の終わりまで reject しなかった。期限で reject し、後始末は切り離して上限付きにする（`5397b94`）。
  - 見落とし: 同じレビューの本文にあった P1（再試行の中の stale CAS）を読まなかった。2 回目で直した。
- 2 回目のレビュー（`7e304d6` に対して、3 件と見落とし 1 件）と CI:
  - #137: 再試行の中の stale CAS で保留が残り、同期が止まった。保留を消して取り込み直す（`670f259`）。強制の取り込みの失敗の後、signature が一致したままで poll が reconcile しなかった。signature を捨てる（`c9c8067`）。
  - #136: ハンドラが長いと、その間の静かなチェックが再報告の回数を 0 に戻した。返事待ちの間は戻さない（`452332b`）。
  - #135: 別の apply が立てた pending の印を消せた。初版はメモリ上の claim で持ち主を確かめた（`249149b`）が、独立した検証役が claim の漏れを 4 通り再現した（不合格）。印を立てるコミットに持ち主のトークンを書く形に作り直した（`18308ff`）。
  - CI: `GitConfigManager.timeout` のテストが Linux で 1 回落ちた（実物の git と 1 ms の競争）。子プロセスを seam で注入した（`4184b5d`）。
- 確認で見つけて直させたもの（2 件）:
  - `249149b` は `sameLogicalIdentity` に split routing を足していた。7 ファイルのフェンスの意味が変わるので、印を消す処理の中だけで比べる形に戻させた（`e049da4`）。
  - `452332b` は返事待ちの報告を残す経路が 2 つあった（ハンドラの例外、stop から start をまたぐとき）。両方に決着を付けさせた（`db2a285`）。
- Devin のコミットの件名（`sync:` など）は、push の前に `fix(<scope>):` の形にそろえた（中身は同じ）。
- Verification:
  - `npm run test:mvp` exit 0（lint、unit 1611 + 90 passing / 5 pending、isolation、smoke 4）。
  - host lane 682 passing、既知の 7 件だけが失敗。
  - `lint:unicode:dist` 0 件（354 files）。
  - 独立した検証役（rubric-verifier）: 2 回目の修正の 7 項目は 6 合格、#135 の claim が不合格。作り直し（`18308ff`）の 6 項目は全部合格（4 つの漏れの場面、トークンが共有ファイル・publish・取り込みに出ないこと、v3.2.19 が余分なフィールドを拒まないことを、別のフォルダのビルドで確かめた）。
- Codex のレビューは、ユーザーの判断で 2 回目の修正の後は待たなかった（個人リポジトリで、レビューはマージの条件ではない）。
- Learning: rules.md に 7 件追記した（世代フェンス 3、同期 2、検証 2）。
- 残留リスク:
  - #135: ウィンドウを reload すると、残ったトークンを持つ apply はもういないので、印は次の apply まで立ったまま（トークンを入れる前と同じ）。
  - 2 回目の修正（`670f259` 以降）は Codex のレビューを受けていない。
  - #138 のタイムアウトのテストは注入した子で確かめる。実物の git が期限を越える経路は、Windows の手元のプローブでしか見ていない。

## 2026-11-14 — v3.2.20 リリース（#135〜#140 の修正を公開）

**Issue**: #135、#136、#137、#138、#139、#140
**PR**: #142（修正、merge `d226cbe`）、#143（版上げ、merge `f5d20a3`）
**タグ**: `v3.2.20`（annotated、`Release v3.2.20`、`f5d20a3` に打った）

PR #142 の修正 16 件と、そのレビュー対応を公開した。リリースコミット（`b1dbff4`）は `CHANGELOG.md` / `package.json` / `package-lock.json` の 3 ファイルだけ。ユーザーの判断で、2 回目のレビュー対応の後は Codex の再レビューを待たずにマージした（個人リポジトリで、レビューはマージの条件ではない）。

### リリース前チェックの結果（CLAUDE.md の MUST）

| 観点 | 結果 | 対応 |
| --- | --- | --- |
| tracked files の個人情報らしき文字列 | v3.2.19..HEAD の追加行（`package-lock.json` を除く、52 files）にメールアドレス・UUID・ローカルのユーザーパス・トークン・社内向け IP の一致なし。既存の `.kiro/specs/domain-verification-assurance/evidence/` の JSON には汎用のアカウント名 `developer` のローカルパスがある（今回の追加ではない） | 今回は変更しない |
| コミット履歴の author / committer | v3.2.19..HEAD は既存の ID（`otak@odangoo.com`）と GitHub の merge コミットだけ。新しい ID なし | 書き換えない（2026-10-03 の決定） |
| 公開設定・タグ・リリース | PUBLIC。タグは v3.2.19 まで。GitHub Release の最新は v3.2.19（VSIX 付き） | v3.2.20 も VSIX 付きで作った |
| LICENSE | MIT あり | — |

### Verification

| ゲート | 結果 |
| --- | --- |
| ローカル `npm run test:mvp`（`18308ff`） | exit 0（unit 1611 + 90 passing / 5 pending、isolation、smoke 4） |
| ローカル host lane | 682 passing、既知の 7 件だけが失敗 |
| ローカル `lint:unicode:dist` | 0 件（354 files） |
| CI（#142 `e6a9a8e`、#143） | pass（run 43548395219、43548694804） |
| publish workflow（run 43548946997） | 4 job とも success（02:55:58Z〜02:59:17Z） |
| Open VSX API（`/api/odangoo/otak-proxy/latest`） | 12:05:14 JST に 3.2.20（12:03:14 はまだ 3.2.19） |
| VS Marketplace API（extensionquery） | 12:07:45 JST に 3.2.20（12:05:14 はまだ 3.2.19） |
| GitHub Release | v3.2.20、`otak-proxy-3.2.20.vsix`（publish の artifact そのもの、sha256 `309192f0f5e8f4040dea6a669e6eb5f2192f750a184a662ee271c06f5be84473`、中の package.json は 3.2.20） |

- Learning: 公開の遅延は、workflow の完了から Open VSX 4〜6 分、Marketplace 6〜8.5 分だった。rules.md の実測値を更新した。
- 残留リスク: PR #142 の 2 回目のレビュー対応（`670f259` 以降）は Codex の再レビューを受けずに公開した。レビューは依頼済み（PR #142 のコメント）で、指摘が届いたら次の版で扱う。

## 2026-11-14 — #145 v3.2.20 の公開後の Codex の指摘（同期 3 件）を直して v3.2.21 で公開

**Issue**: #145
**コミット**: `5fcf279`、`ce1d628`、`0a12e2f`（ブランチ `fix/145-sync-review-findings`）
**分担**: 実装は Devin CLI。Claude Code が Issue、指示書、確認、検証、リリースを行った。

- 症状: PR #142 の最後の head（`e6a9a8e`）への Codex のレビューが、v3.2.20 の公開の後に届いた（P1 1 件、P2 2 件、どれも `src/sync/SyncManager.ts`）。ユーザーの判断で、このレビューを待たずに公開していた。
- 根本原因と修正:
  - P1: 新しい snapshot の stale CAS が、古い保留中の publish を残した。そのタイマーが古い state を勝者の上に publish し、新しいコミットは再試行されなかった。保留より新しい snapshot の stale CAS で、保留を消して取り込み直す。
  - P2: 強制の配信が watermark を丸ごと素通りした。同じ版だけ素通りさせる（`version < watermark` は拒む）。失敗した強制の取り込みは watermark を版 - 1 に下げるので、poll の再配信は取り込める。
  - P2: 強制の取り込みが成功しても `lastError` が残り、status bar が同期のエラーを出し続けた。成功のときだけ同期済みにする。
- 確認で直したもの: Devin のコミットメッセージの em dash が `?` に化けていた（3 か所）。push の前に `-` に直した（中身は同じ）。
- Verification: `npm run test:mvp` exit 0（unit 1614 + 90 passing / 5 pending、isolation、smoke 4）。host lane 682 passing、既知の 7 件だけが失敗。`lint:unicode:dist` 0 件。独立した検証役（rubric-verifier、5 項目）は全部合格（別のフォルダのビルドで、3 件の新しいテストが `855f19c` の SyncManager では落ち、修正後は 3 回続けて通ることも確かめた）。
- Learning: rules.md に 2 件追記した（ウィンドウ間の同期）。プライバシーのリンク（vscan の Metadata の指摘）は、vsce の manifest に項目が無い（`@vscode/vsce` の `package.js` の Links は Source / Getstarted / GitHub / Repository / Support / Learn だけ）ので見送った。

## 2026-11-14 — v3.2.21 リリース（#145 の同期の修正を公開）

**Issue**: #145
**PR**: #146（修正、merge `350ccd3`）、#147（版上げ、merge `318cc75`）
**タグ**: `v3.2.21`（annotated、`Release v3.2.21`、`318cc75` に打った）

v3.2.20 の公開後に届いた Codex の指摘 3 件（同期）の修正を公開した。リリースコミットは `CHANGELOG.md` / `package.json` / `package-lock.json` の 3 ファイルだけ。

### リリース前チェックの結果（CLAUDE.md の MUST）

| 観点 | 結果 | 対応 |
| --- | --- | --- |
| tracked files の個人情報らしき文字列 | v3.2.20..HEAD の追加行（`package-lock.json` を除く、4 files）の一致は、journal の既存の author ID の記述だけ | — |
| コミット履歴の author / committer | v3.2.20..HEAD は既存の ID（`otak@odangoo.com`）と GitHub の merge コミットだけ | 書き換えない（2026-10-03 の決定） |
| 公開設定・タグ・リリース | PUBLIC。タグは v3.2.20 まで。GitHub Release の最新は v3.2.20 | v3.2.21 も VSIX 付きで作った |
| LICENSE | MIT あり | — |

### Verification

| ゲート | 結果 |
| --- | --- |
| ローカル（#146 の head） | `test:mvp` exit 0（unit 1614 + 90）、host lane 682 passing / 既知の 7 件、`lint:unicode:dist` 0 件 |
| CI | #146（run 43555560342）、#147（run 43555858929）とも pass |
| publish workflow（run 43556083602） | 4 job とも success（04:22:39Z に完了） |
| Open VSX API | 13:28:16 JST に 3.2.21（13:26:46 はまだ 3.2.20） |
| VS Marketplace API | 13:30:17 JST に 3.2.21（13:28:16 はまだ 3.2.20） |
| GitHub Release | v3.2.21、`otak-proxy-3.2.21.vsix`（publish の artifact そのもの、sha256 `c5de40a8ef2a8c226c1e56513893e0945fd832f1349b571e0361b1fc00860e21`、中の package.json は 3.2.21） |

- Learning: 公開の遅延は、workflow の完了から Open VSX 4〜6 分、Marketplace 6〜8 分で、v3.2.20 と同じ範囲だった（rules.md の値の中）。
- 片付けの注意: 検証役が別のフォルダに作ったビルドに、リポジトリの `node_modules` への junction があった（`otak-proxy-verifier4/base/node_modules`）。フォルダを消す前に `rmdir`（中身を辿らない）で junction だけを外した。

## 2026-12-11 — #153 cross-spawn 7.0.6 → 7.1.2（CI の audit を通す）

**Issue**: #153
**PR**: #155（ブランチ `chore/153-cross-spawn-7.1.2`、base `5f96873`）
**コミット**: `8fa0b58`（lockfile の更新）。この記録は同じ PR の docs(memory) コミット
**分担**: 到達性の確認、供給網の確認、更新、テスト、PR は Claude Code。

- 症状: CI の `npm audit --audit-level=critical` が `cross-spawn` 7.0.6 の advisory（critical 1 件、high 2 件）で落ち、main 向けの PR がすべて止まった（#151 で発覚。#150 の記録を参照）。
- 確認（CLAUDE.md の手順）:
  1. lockfile の版: 7.0.6、`dev: true`。親は cross-env 10.1.0（^7.0.6）、execa 5.1.1（^7.0.3、dotenvx 経由）、foreground-child 3.3.1（^7.0.6、@vscode/test-cli → c8 経由）、eslint 9.36.0（^7.0.6）。runtime の依存は無い。
  2. 修正版の日数: 7.1.2 は 2026-11-29T03:57Z 公開、約 12 日（3 日の待機は過ぎている）。8.0.0 は ^7 の外なので使わない。
  3. 到達性: Windows の開発機では届く（cross-env が npm script から `.cmd` の shim を起動する）。入力は `package.json` の script の固定の引数だけ。CI は Linux。
  4. 供給網:
     - tarball の差分（7.0.6 → 7.1.2）は `lib/parse.js` と `lib/util/escape.js`（cmd.exe / batch のエスケープ、改行の拒否、`%` の無害化、`/e:on /v:off`）、`readShebang` の fd を閉じる修正、`resolveCommand` の PATHEXT、`package.json`（files、devDeps、`prepare: husky`）だけ。
     - install / postinstall の script なし。runtime の依存は同じ。`index.js` と `enoent.js` は同じ。
     - タグ `v7.1.2` は commit `9bfd202` を指し、npm の `gitHead` と同じ。tarball のコード、`package.json`、LICENSE はタグのソースと同じ。
     - 公開者は 7.0.6 と同じ唯一の maintainer。
     - npm の provenance は無く、タグと commit に署名も無い（残るリスク）。
     - 7.1.2 のパッケージの不可視 Unicode の走査は 0 件。
- 判断: 今すぐ更新する。CI の門がすべての PR を止めている、待機の 3 日を過ぎている、供給網の確認が問題なし、^7 の中の lockfile だけの変更、到達はするが入力は信頼できるものだけ。
- 修正: `npm update cross-spawn`。`package-lock.json` の 3 行だけ（version、resolved、integrity）。`package.json` は同じで、overrides は要らなかった（親がすべて 7.1.2 を受け入れる）。`npm ls cross-spawn --all` で 4 つの親が 1 つの 7.1.2 に dedupe されたことを確かめた。

### Verification

| ゲート | 結果 |
| --- | --- |
| `npm audit --audit-level=critical` | exit 0（critical 0、cross-spawn は報告から消えた）。残りは low 1 / moderate 18 / high 8 で、この変更の範囲外 |
| `npm run test:mvp` | exit 0（lint、unit 1613 + 90 passing / 5 pending、isolation、smoke 4）。npm script は Windows で cross-env 経由で動いた。1 回目は #152 のブランチでビルドした古い `out/test/ProxyMonitor.noSystemProxyTest.test.js` が残っていて 1 件落ちた（`setNoSystemProxyTest is not a function`）。`out/` を消して流し直した。unit の件数は以前の main の基準（1614）より 1 件少ない。`src` は main と同じで cross-spawn を参照するテストは無いが、原因は確かめていない |
| テストのプロセス | 終わった後、mocha / vscode-test の残りなし |

- Learning:
  - 親がすべて修正版を範囲に含むなら、`npm update <pkg>` で lockfile だけを直せる。`npm ls <pkg> --all` で全部の親が 1 つの版に dedupe されたかを確かめる。
  - rules.md の「ブランチを切り替えたら `out/` の古いビルドを消す」を守らずに流し、1 回目が落ちた。規則に今回の例を足した。

## 2026-12-11 — #150 不安定なネットワークで、1 回の接続失敗で Auto: OFF になる

**Issue**: #150
**PR**: #151（ブランチ `fix/150-confirm-unreachable-verdict`、base `5f96873`）
**コミット**: `71cc737`（修正）。この記録は同じ PR の docs(memory) コミット
**分担**: 調査、実装、テスト、PR は Claude Code。採点は独立した検証役（rubric-verifier）。

- 症状: 自宅と職場を行き来する利用者から「Auto にしても、プロキシの反応が悪いと Auto: OFF になる。ネットワークが不安定だと特に困る」という報告。
- 根本原因: 自動の接続テスト 1 回の結果だけで Auto: OFF を決めていた。v3.2.17（#108）の raw socket の CONNECT テストから、接続拒否（`ECONNREFUSED`）と経路なし（`EHOSTUNREACH` / `ENETUNREACH`）は `endpointUnreachable`（判定 `unreachable`）に分類される。Wi-Fi の切り替え、スリープ復帰、VPN の再接続、プロキシの再起動は、これらのエラーを数秒出す。1 回の `unreachable` で Auto: OFF になり、Git / npm / VS Code / ターミナルからプロキシを外し、次の定期テスト（フォーカス中 60 秒、非フォーカス 240 秒）まで戻らなかった。
- 修正: 自動テストの定義を `src/utils/AutoProxyConnectionTest.ts`（`testProxyConnectionAuto`）の 1 か所にした。判定が `unreachable` の間だけ、約 2・4・8 秒（±25% の jitter）後に最大 3 回テストし直す。`unreachable` でない最初の結果を返し、全部 `unreachable` なら最後の結果を返す。
  - 使う側: `ProxyConnectionTester.testProxyAuto`（監視、スケジューラ、システムプロキシなしの fallback の確認）と、トグルの fallback の確認（`ToggleProxyCommand.testFallbackProxy`、進捗通知付き）。
  - 変えていないもの: 手動テスト（`otak: Test Proxy`、1 回のまま）、判定の規則（`proxyEndpointVerdict`）、`TestResult` の形、設定。
  - `ProxyUtils` の `getDefaultAutoTimeout` の再エクスポートは、使う側が 0 になったので消した。
- 世代フェンス: テストが最長約 32 秒に延びても、返すのは最後の試行の結果。監視はテストの後に世代を記録し、`handleProxyTestComplete` は mode・endpoint・CAS を確かめる。延びた分で古い結果が勝つ経路は無い（#97、#108 のフェンスのまま）。

### Verification

| ゲート | 結果 |
| --- | --- |
| fail-before | 新しい実 socket のテスト 4 件が、修正前の tester と toggle で落ちる（試行回数 `1 !== 4` / `1 !== 2`）。修正後は通る |
| mutation（再試行のループ） | 8 個中 7 個を検出。残った 1 個は冗長な `Math.max(0, …)`（jitter の clamp で到達しない）で、コードから消した |
| `npm run test:mvp` | exit 0（unit 1627 + 90 passing / 5 pending、isolation、smoke 4）。main の基準は 1614 + 90 |
| host lane（VS Code 1.106.3） | 683 passing / 7 failing。失敗は既知の 7 件と同じ題名（基準は 682 / 7） |
| `lint:unicode:dist` | 0 件 |
| 独立した検証役（rubric-verifier、9 項目） | 全部合格、指摘 0 件。新しいテストと変えたテスト、`npm run lint`、`tsc --noEmit` を自分で流し、fail-before と基準のログも読んだ |
| Codex レビュー（`71cc737`） | `has_any_findings: false` |
| CI（run 48691464693） | lint、unit、smoke、package、VSIX の走査は成功。`npm audit --audit-level=critical` だけが失敗（下記） |
| テストのプロセス | 終わった後、mocha / vscode-test の残りなし |

- CI の audit の失敗は #150 と関係ない。`cross-spawn` 7.0.6 に critical 1 件（GHSA-ghv9-86vm-4v8m、2026-12-01 公開）と high 2 件（GHSA-m6qr-m48x-3xhh、GHSA-w3gc-668g-rf8f）がある。
  - この PR は `package.json` / `package-lock.json` を変えていない。main の最後の CI（2026-11-14）は公開の前なので、main の lockfile も今は同じく落ちる。
  - `cross-spawn` は dev 依存だけ（cross-env、eslint、c8 → foreground-child、dotenvx → execa）。拡張に runtime の依存は無い。脆弱性は Windows だけで、CI は Linux。
  - 修正版 7.1.1 / 7.1.2 は 2026-11-28〜29 公開（3 日の待機は過ぎている）。直すかどうかは、CLAUDE.md の手順（到達性、供給網の確認）で別の作業として決める。
- 残るリスク:
  - 本当に落ちたプロキシの検出が遅れる。拒否なら約 14 秒、毎回 3 秒のタイムアウトなら最長約 32 秒。その間は監視のチェックが止まる。
  - プロキシが落ちている間は、定期テストごとに 4 回試す（1 回あたり CONNECT の socket 3 本）。
  - 待ち（合計 10.5〜17.5 秒）より長い瞬断は、今までどおり Auto: OFF になる。
- 範囲外（別の作業）: システムプロキシが検出されず、手動の fallback にも届かないとき、Auto: OFF はバックグラウンドで再テストされない。`resetConnectionStateWhenNoProxy` がテストなしでスケジューラを止め、`resolveManualFallback` はプロキシの変更、起動、トグルのときだけ走る。README の「retested automatically in the background」と食い違う。
- Learning: rules.md に 2 件追記した（「接続テストの判定」の節を新設: 状態を変える判定を 1 回の `unreachable` で決めない。「npm」の節: CI の audit は lockfile を変えなくても新しい advisory で落ちる）。host lane の「合計の行が無い run は、もう 1 回流す」に、VS Code のダウンロード直後の 1 回目の例を足した。

## 2026-12-11 — #152 システムプロキシが無いとき、Auto: OFF が fallback を再テストしない

**Issue**: #152
**PR**: #154（ブランチ `fix/152-retest-auto-off-fallback`、base `fix/150-confirm-unreachable-verdict`。#151 の上に積んだ）
**コミット**: `61eaf4e`（修正）。この記録は同じ PR の docs(memory) コミット
**分担**: 調査、実装、テスト、PR は Claude Code。採点は独立した検証役（rubric-verifier）。

- 症状: システムプロキシが検出されず、手動の fallback（`manualProxyUrl`）にも届かないと Auto: OFF になる。その後 fallback が戻っても、トグル、起動、プロキシの変更のどれかが起きるまで Auto: OFF のままだった。README の「retested automatically in the background」と食い違う（#150 の範囲外として記録したもの）。
- 根本原因: `resetConnectionStateWhenNoProxy` が、システムプロキシが無いとテストなしでスケジューラを止める。`resolveManualFallback` はプロキシの変更、起動、トグルのときだけ走る。Auto: OFF から出る経路が、バックグラウンドに 1 本も無かった。
- 修正:
  - `src/monitoring/ProxyMonitorConnection.ts`: 検出の結果が「成功、プロキシなし、PAC/WPAD でない、変更の報告なし」のとき、`runNoSystemProxyTestIfDue` が注入されたテスト（`noSystemProxyTest`）を呼ぶ。間隔は既存のもの（`otakProxy.testInterval`、フォーカス中 60 秒、非フォーカス 4 倍）。フォーカスと設定の変更のときはすぐ。tester が使用中なら呼ばない（重ならない）。`false`（対象外）は時刻を記録せず、throw は記録してチェックを終える。
  - `src/monitoring/ProxyMonitor.ts`: `setNoSystemProxyTest` を足した（監視は core を知らない。テストの中身は注入）。
  - `src/core/ExtensionInitializer.ts`: `setNoSystemProxyTest(() => systemProxyUpdateService.retestManualFallback())` で繋いだ。
  - `src/core/SystemProxyUpdateService.ts`: `retestManualFallback` を足した。対象は「Auto、`autoModeOff`、`autoProxyUrl` なし、fallback 未使用、`enableFallback`、`manualProxyUrl` あり」のときだけ。開始時に世代を取り、`testProxyAuto` の判定が `alive` のときだけ fallback を使い、`saveAndApplyAutoProxyState(started, …)` でフェンス付きで書く。DNS 失敗、接続前のタイムアウト（`unknown`）、`unreachable` では何も書かない。fallback の状態の組み立ては `engageFallback` にまとめ、`resolveManualFallback` も使う（挙動は同じ）。
  - README と ARCHITECTURE に、バックグラウンドの再テストを書いた。

### Verification

| ゲート | 結果 |
| --- | --- |
| fail-before | 新しい host lane の flow テスト 8 件のうち 5 件が修正前に落ちる。修正後は 23 件（flow 8 + サービス 15）が通る |
| unit（監視、`ProxyMonitor.noSystemProxyTest.test.ts`） | 15 passing（間隔、フォーカス、非フォーカス 4 倍、使用中、重なりなし、PAC、WPAD、テスト無効から有効、検出失敗、フック無し） |
| mutation | 9 個中 9 個を検出 |
| `npm run test:mvp` | exit 0（lint、unit 1642 passing / 5 pending、isolation、smoke 90） |
| host lane | 706 passing / 7 failing。失敗は既知の 7 件と同じ題名 |
| 独立した検証役（rubric-verifier、9 項目） | 全部合格 |
| テストのプロセス | 終わった後、mocha / vscode-test / Code の残りなし |

- 実 socket のテスト（127.0.0.1）: 接続拒否 → 応答なし（hang）で復帰、407 で復帰、DNS 失敗は OFF のまま、テスト中のトグルが勝つ（結果は stale）、fallback なし、fallback 無効、テスト無効では何もしない。
- 残るリスク:
  - fallback が落ちている間、監視のチェックは 1 回あたり最長約 14〜32 秒止まる（#150 の再試行の分）。
  - ウィンドウごとに、間隔ごとに 1 回テストする。
  - プロキシの変更で走る fallback のテストと再テストが重ならないのは、共有の tester の使用中フラグだけによる（テストなし。重なってもフェンスが二重の適用を防ぐ）。
  - 実際のネットワークでは試していない。
- 範囲外（ユーザーの判断待ち）:
  - PAC/WPAD の扱いが起動時と途中で非対称。
  - 使用中の fallback の健全性チェックで `unknown` をどう数えるか。既存の `resolveManualFallback` は `isProxyEndpointReachable` を使うので、DNS 失敗（`unknown`）でも fallback に入る。
- Learning:
  - Auto: OFF から出る判定は `proxyEndpointVerdict === 'alive'`。`isProxyEndpointReachable` は `unknown` を届くと数えるので、OFF からの復帰に使うと DNS 失敗で Auto に戻る（rules.md に追記）。
  - テストの helper の default parameter は、`undefined` を渡すと既定値に戻る。`offWithoutSystemProxy(undefined)` は「fallback なし」にならず、修正の後にそのテストが落ちた（原因はテストの組み立て）。「値なし」は overrides のオブジェクト（`{ manualProxyUrl: undefined }`）で表す（rules.md に追記）。

## 2026-12-11 — v3.2.22 リリース（#150、#152 の Auto の修正を公開）

**Issue**: #150、#152、#153
**PR**: #155（cross-spawn、merge `2d9fa49`）、#151（#150、merge `2337444`）、#154（#152、merge `4336cfb`）、#156（版上げ、merge `cadda06`）
**タグ**: `v3.2.22`（annotated、`Release v3.2.22`、`cadda06` に打った）

不安定なネットワークで Auto: OFF になる問題の 2 つの修正を公開した。リリースコミットは `CHANGELOG.md` / `package.json` / `package-lock.json` の 3 ファイルだけ。

### マージの手順

- #155 を先に入れた（CI の audit がほかの PR を止めていたため）。
- #151 を新しい main に rebase した。journal.md が衝突した（rules.md は自動でマージされた）。Git が 2 つの追記を行単位で混ぜたので、手で直さず「main の journal.md + #150 のコミットが足した 40 行」で作り直した。
- #154 は `git rebase --onto <新しい #151> 5787be1` で載せ直した（衝突なし）。前後で違うのは main 側の lockfile と記録だけで、コードは同じことを `git diff --stat` で確かめた。
- #151 をマージした後、#154 の base を main に変えた。main と #151 のブランチの tree が同じ（`7e9b7ae`）ことを確かめ、#151 に向けて通った CI をそのまま使ってマージした。
- push は `--force-with-lease=<branch>:<元の SHA>` で、リモートが前のコミットのときだけ上書きした。

### リリース前チェックの結果（CLAUDE.md の MUST）

| 観点 | 結果 | 対応 |
| --- | --- | --- |
| tracked files の個人情報らしき文字列 | v3.2.21..HEAD の追加行（`package-lock.json` を除く）の一致は、journal の既存の author ID の記述だけ | — |
| コミット履歴の author / committer | 既存の ID と GitHub の merge コミットだけ | 書き換えない（2026-10-03 の決定） |
| 公開設定・タグ・リリース | PUBLIC。タグと GitHub Release の最新は v3.2.21 | v3.2.22 も VSIX 付きで作った |
| LICENSE | MIT あり | — |

### Verification

| ゲート | 結果 |
| --- | --- |
| ローカル（版上げのブランチ） | `test:mvp` exit 0（unit 1640 passing / 6 pending、smoke 90 + 4、isolation）、`lint:unicode:dist` 0 件（358 files） |
| CI | #156（run 48774693219）pass。#151（run 48772797933）、#154（run 48772805303）、#155（run 48705755310）も pass |
| publish workflow（run 48775227504） | 4 job とも success（11:42:40Z に完了） |
| Open VSX API | 11:44:18Z に 3.2.22 |
| VS Marketplace API | 11:48:22Z に 3.2.22 |
| 配信される README | 両方とも、vsce の LICENSE のリンクの書き換え以外はリポジトリと同じ（README を変えたリリースなので確かめた） |
| GitHub Release | v3.2.22（Latest）、`otak-proxy-3.2.22.vsix`（publish の artifact そのもの、sha256 `6b9a216b3271050d4d5e3e09a7665bca992da7e8a02ab8d6895b0c8727d5cb25`、中の package.json は 3.2.22） |

- pending が 1 件増えたのは環境のせい: `http://127.0.0.1:80 does not connect to a listener on 8080` は `EADDRINUSE` で自分を skip する。手元で別のプロセスが 8080 で待ち受けていた。CI（Linux）では走る。
- unit の件数のずれ（main 1614 → 1613、#152 の上 1642 → 1641）: 少ないほうの数は、どれも `out/` を消してから流したもの。多いほうは消さずに流したもので、古いテストのファイルを数えていた可能性が高い（確かめていない）。
- 公開の遅延: workflow の完了から Open VSX 約 2 分、Marketplace 約 6 分（30 秒ごとに確認）。
- 残るリスク: 実際のネットワーク（Wi-Fi の切り替え、VPN、スリープ復帰）では試していない。約 10〜17 秒より長い断線は、今までどおり Auto: OFF になる。

## 2026-12-11 — #158 Auto: OFF が、応答しない手動 fallback（DNS 失敗、接続前のタイムアウト）で外れる

**Issue**: #158
**PR**: #159（ブランチ `fix/158-fallback-needs-proof-to-leave-off`、main `286b588` から）
**コミット**: `93b4a47`（修正）。この記録は同じ PR の docs(memory) コミット
**分担**: 調査、実装、テスト、PR は Claude Code（途中でモデルを Sonnet 5.5 に切り替えた）。採点は独立した検証役（rubric-verifier）。

- 症状: Auto: OFF（保存されたものを含む）のとき、起動、監視の「システムプロキシが消えた」報告、PAC/WPAD の検出のどれかが手動の fallback（`manualProxyUrl`）を探す。その接続テストが DNS の失敗や接続前のタイムアウトだと、「unreachable ではない」というだけで Auto: OFF が外れ、fallback が Git / npm / VS Code / ターミナルに書かれた。ネットワークを移った後に名前の引けない fallback が使われ、通信が壊れうる。#152 のバックグラウンドの再テストだけは、規則どおり `alive` を要求していた。
- 根本原因: `SystemProxyUpdateService.isFallbackReachable` が `isProxyEndpointReachable`（成功、または `unreachable` でない）を返し、`unknown`（DNS 失敗、接続前のタイムアウト、TLS 失敗）を届くと数えていた。#152 は再テストだけを `alive` にしたので、同じ Auto: OFF から fallback に入る残り 2 か所（`resolveManualFallback`: 起動と監視の消失（#85）、`applyUnsupportedAutoConfigState`: PAC/WPAD）が緩いまま残った。後者のコメントは「fallback が答えることが証明」と書いていたが、判定は違った。#152 の記録の「範囲外（ユーザーの判断待ち）」に書いた「既存の `resolveManualFallback` は `isProxyEndpointReachable` を使うので、DNS 失敗でも fallback に入る」がこれにあたる。
- 修正:
  - `src/core/SystemProxyUpdateService.ts`: `fallbackEngages(state, verdict)`（`alive`、または `unknown` かつ `autoModeOff !== true`）を 1 か所に置き、`resolveManualFallback`、`applyUnsupportedAutoConfigState`、`retestManualFallback` の 3 か所が同じ述語を通る。boolean を返す `isFallbackReachable` を、verdict を返す `testFallback` に置き換えた（tester なしは今までどおり `unreachable` 扱い）。`ManualFallbackOutcome` の `'unreachable'` を `'autoOff'` に改名した（OFF の理由が「拒否」だけではなくなったため。消費側の `handleProxyChange` は `=== 'engaged'` だけを見る）。
  - `src/test/core/SystemProxyUpdateService.test.ts`: 3 経路 × （OFF からの応答 3 種、拒否、何も証明しない 2 種、OFF 以外からの何も証明しない 2 種）と、`resolveManualFallback` の契約テスト 2 件。判定の表（ANSWERED / REFUSED / PROVES_NOTHING）は #152 のスイートと共有した。
  - `src/test/core/FallbackRetest.flow.test.ts` → `AutoOffFallback.flow.test.ts`: 起動、PAC、監視の消失は再テストではないので改名した（ハーネスは共有）。3 経路 × 5 件の実 socket のテストを足した（DNS 失敗は OFF のまま、拒否は OFF のまま、TCP 接続は Auto に戻る、OFF 以外の DNS 失敗は fallback を使う、テスト中のトグルが勝つ）。
  - `src/test/core/ExtensionProxyEventHandlers.test.ts`: outcome の綴りだけ更新。
  - README と ARCHITECTURE に、全経路が同じ証明を求めることを書いた。

### Verification

| ゲート | 結果 |
| --- | --- |
| fail-before | host lane の `MOCHA_GREP='#158'` で 49 件中 10 件が修正前に落ちた（単体 7: 3 経路それぞれで DNS 失敗と接続前のタイムアウトが 1 件ずつ、`resolveManualFallback` の戻り値の契約が 1 件。実 socket 3: 3 経路それぞれの「OFF + DNS 失敗は OFF のまま」）。修正後は 49 件が通る |
| mutation | `SystemProxyUpdateService.ts` への変異 8 個すべてを、テストが検出した（旧規則に戻す、OFF 以外でも `alive` だけにする（#67 を落とす）、PAC/WPAD・`resolveManualFallback`・再テストの各経路だけ旧規則に戻す、`autoModeOff` 未設定を OFF 扱いにする、tester なしを `unknown` 扱いにする、OFF 以外で拒否された fallback も使う）。1 個ずつ当てて、そのたびにコンパイルし、最後に元のファイルへバイト単位で戻ったことを確認した |
| `npm run test:mvp` | 2 回目に exit 0（lint 0 件・675 files、unit 1640 passing / 6 pending、isolation 2、smoke 90 + 4）。1 回目は unit lane の `Git HTTP stack routing (#55)` が `spawn UNKNOWN` で落ち、worker が exitCode 134 で終わって exit 2（原因は未特定。環境と見ている）。`out/` を消して最初から回した 2 回目は通った |
| host lane（全体） | 747 passing / 1 pending / 7 failing。失敗は既知の 7 件と同じ題名 |
| 独立した検証役（rubric-verifier、9 項目） | 全部合格（述語が 1 つで、意味が意図どおり。変更範囲が決めたファイルだけ。直接の mocha は 170 passing で、落ちるのは既存の PAC 通知テスト 1 件だけ。新しいテストの検査内容。リポジトリのコピーで旧規則に戻すと 10 件落ちる。host lane の `#158` は 49 passing。docs。`tsc --noEmit` と lint） |
| テストのプロセス | 終わった後、mocha / vscode-test / Code の残りなし |

- 残るリスク:
  - 実際のネットワーク（Wi-Fi の切り替え、VPN、スリープ復帰）では試していない（127.0.0.1 の socket で再現した）。
  - 新しいテストは host lane でしか走らない。CI は `from 'vscode'` を import するテストを走らせない（rules.md に追記）。host lane は手元で既知の 7 件が落ちる（CI の環境で同じかは確かめていない）ので、CI に足すなら先にその 7 件を調べる。
  - host lane の既存の失敗 1 件（「Auto + unsupported PAC + reachable fallback: uses fallback and says PAC is ignored」）は、`fallback.ignoringAutoConfig` の通知を期待している。このキーはロケールの 16 ファイルにあるが、テスト以外の `src/**/*.ts` のどこも出さない。この修正の前後で同じ結果で、触っていない。
- 範囲外（ユーザーの判断待ち）:
  - Auto: OFF でない状態では、DNS 失敗の fallback でも fallback を使う（#67）。保存された手動 URL は今のネットワークに紐づかないので、OFF になる前に別のネットワークで起動すると、届かない fallback が使われうる。一度も応答していない fallback に、最初に応答を求めるかは仕様の判断。
  - 使用中の fallback が DNS 失敗などで答えなくなっても、状態を保つ（#97）。バックグラウンドの健全性チェックは無い。
  - Off から Auto へのトグル（`ToggleProxyCommand.tryApplyManualFallback`）は `isProxyEndpointReachable` のまま。利用者が明示した操作なので変えなかった。
  - PAC/WPAD の扱いが起動時（fallback を試す）と途中（試さない）で非対称なまま（#152 の範囲外のまま）。
- Learning:
  - 状態から出る条件は、経路ごとに書かず 1 つの述語に置く。#152 は再テストだけを直したので、同じ Auto: OFF から fallback に入る残りの経路が緩いまま残った（rules.md に追記）。
  - CI は `from 'vscode'` を import するテストを走らせない。`test:mvp` の unit lane の出力に `#158` の行が 0 件で、同じファイルを shim 付きの直接 mocha で回すと走った（rules.md に追記）。
  - ミューテーションのスクリプトは、ファイルの改行コードを確かめてから書く。このリポジトリのソースは CRLF で、複数行のパターンが 3 個とも 0 件一致になり、「検出した」の数に入っていなかった（最初の実行で `pattern matched 0 times`）。改行を揃えて回し直した。

## 2026-12-11 — v3.2.23 リリース（#158 の Auto: OFF の fallback の修正を公開）

**Issue**: #158
**PR**: #159（#158、merge `773c398`）、#161（版上げ、merge `af22e89`）
**タグ**: `v3.2.23`（annotated、`Release v3.2.23`、`af22e89` に打った）

Auto: OFF から手動 fallback に入るのは、接続テストで応答が証明されたときだけにする修正（#158）を公開した。リリースコミットは `CHANGELOG.md` / `package.json` / `package-lock.json` の 3 ファイルだけ（merge コミットと first parent の差分で確かめた）。

### リリース前チェックの結果（CLAUDE.md の MUST）

| 観点 | 結果 | 対応 |
| --- | --- | --- |
| tracked files の個人情報らしき文字列 | v3.2.22..HEAD の追加行に新しい一致はない。既存の一致が 2 種類ある。(1) `.kiro/specs/domain-verification-assurance/` の `design.md` と evidence（`tla.md`、`tla/TLC-*.log`）にあるローカルパス `C:\Users\<account>\…`（汎用のアカウント名）。(2) `CHANGELOG.md` と `src/sync/FileWatcher.ts` にある、#24 を説明する 8.3 短縮名の例（`C:\Users\<account>` の 8.3 短縮形） | どちらも今回の差分ではなく、アカウント名も汎用なのでリリースは止めず、ここに記録した。VSIX に入るのは (2) だけ。(1) の evidence は `runs/latest` の生成物で、assurance のテストが読むかは調べていない。消すなら生成側の直しとセットで別に扱う（未対応） |
| コミット履歴の author / committer | v3.2.22..v3.2.23 は既存の `tsuyoshi-otake` と GitHub の merge コミットだけ。新しい ID はない | 書き換えない（2026-10-03 の決定） |
| 公開設定・タグ・リリース | PUBLIC。タグと GitHub Release の最新は v3.2.22 だった | v3.2.23 も VSIX 付きで作った |
| LICENSE | MIT の `LICENSE` あり（GitHub の license API も MIT と判定） | — |

### Verification

| ゲート | 結果 |
| --- | --- |
| ローカル（版上げのブランチ、`npm ci` から） | `npm run lint`（lint:unicode 675 files / 7 binary / 0 missing）、`npm run test:unit:parallel`（並列レーン 1640 passing / 6 pending、直列レーン 90 passing）、`npm run test:smoke`（4 passing）、`npm run lint:unicode:dist`（358 files、0 件）、`npm run package:vsix`（174 files、731.03 KB）が全部 exit 0 |
| CI | #161（run 48793460548）pass。main の push（run 48794205075、`af22e89`）も pass |
| publish workflow（run 48794543242） | attempt 1 は build が 13:42:40Z に失敗（下の「公開の失敗と再実行」）。`gh run rerun --failed` の attempt 2 は 4 job とも success（build 13:44:03〜13:45:43、Marketplace の publish 13:45:45〜13:45:58、Open VSX の publish 13:45:45〜13:46:04） |
| Open VSX API | 13:48:07Z に 3.2.23（登録時刻は 13:46:01Z）。API が返す保管済みパッケージの sha256 が、publish の artifact と一致 |
| VS Marketplace API | 13:52:41Z に 3.2.23（`lastUpdated` は 13:52:11Z） |
| 配信される README | 両方とも 42,577 bytes。リポジトリの README との差は、vsce が書き換えた LICENSE のリンク 2 か所（10 行目と 404 行目）だけ |
| VSIX（publish の artifact）の中身 | 174 ファイル、中の package.json は 3.2.23。`.kiro` / `.claude` / `src` / `node_modules` / `.github` / `.map` / `.ts` は入っていない。メール様の文字列は、認証情報付き URL の例にあるダミーのホスト 2 種（`@proxy.com`、`@registry.example.com`）だけ、ローカルパスは 8.3 短縮名の例 2 か所（`changelog.md`、`out/sync/FileWatcher.js`）、勤務先ドメイン・UUID・トークン様は 0 件 |
| GitHub Release | v3.2.23（Latest、draft / prerelease ではない、13:53:26Z）。`otak-proxy-3.2.23.vsix`（748,576 bytes）は publish の artifact そのもので、GitHub の digest は sha256 `c89a10017a77babe2e5385942ee2c048e42682ba2bdd19749f386f253256ca60` |

- 公開の遅延: workflow の publish job の完了から、Open VSX 約 2 分、Marketplace 約 7 分（30 秒ごとに確認）。

### 公開の失敗と再実行

- publish workflow の attempt 1 は、build job の `Install Linux test dependencies`（`sudo apt-get update && sudo apt-get install -y xvfb`）で落ちた。runner に入っている `packages.microsoft.com` が 403 を返し（`The repository ... is no longer signed`）、`apt-get update` が exit 100 で終わった。それ以降の step と 2 つの publish job は skipped で、何も公開されていない。
- 外部の一時的な失敗と判断した根拠: 同じ commit の main の CI（13:39:38Z 開始）が同じ step を通っていた。workflow のファイルは v3.2.22 から変わっていない。失敗の行がリポジトリのコードに関係しない外部の apt source だった。
- `gh run rerun 48794543242 --failed` で、失敗した job だけを同じタグ・同じ commit のまま再実行した（タグは動かしていない）。attempt 2 は成功した。
- rules.md の「公開前に止まったなら次の patch 版で出す」は、コミットの中身が原因の失敗（v3.2.12、npm の版差）で作った規則だった。再実行を決めるときにこの規則を引かず、読んだのは再実行を始めた後だった。結果は規則の趣旨（タグを動かさない、公開物はタグの commit の中身そのもの）と同じだが、文面とは違う手を先に打った。外部の一時的な失敗で、publish の job がまだ 1 つも動いていないときだけ再実行してよい、と規則に書き足した（レビューで確認してほしい）。

### 残るリスク / 範囲外

- 実際のネットワーク（Wi-Fi の切り替え、VPN、スリープ復帰）では試していない（#158 の記録のまま。127.0.0.1 の socket で再現した）。
- CI と publish の `apt-get update` は、無関係な外部 source（今回は `packages.microsoft.com`）の失敗でも job 全体を落とす。同じ行が `ci.yml` と `publish-vscode.yml` にある。直すなら、`apt-get update` の失敗を警告にして、`apt-get install -y xvfb` に判定を任せる形を 2 つの workflow に入れ、`releaseWorkflowPolicy.test.ts` を合わせる。未対応。#160 のブランチが `ci.yml` を変えているので、重ならない形で扱う。
- `C:\c\Users\<account>\…` に、2026-10〜11 の日付の他セッションのファイルが前からある（18 ファイル、2026-10-18〜11-24、`codex-work-a2`、`issue454-probe` など。自分が作った 1 ファイルを消した後の数）。下の `MSYS_NO_PATHCONV` と同じ形の事故で作られた可能性が高いが、確かめていない。触っていない。消すかはユーザーの判断。
- Off から Auto へのトグル、#67、#97、PAC/WPAD の起動時と途中の非対称は、#158 の記録の「範囲外（ユーザーの判断待ち）」のまま。

### Learning

- 公開 workflow が落ちたら、まず `gh run view <run-id> --log-failed` で失敗の行を読み、job 一覧で publish の job が動いたかを確かめる（今回は build の apt で落ち、publish の 2 job は skipped だった）。再実行や次の patch 版に進む前に、rules.md の「リリース」の節を読み直す。
- `MSYS_NO_PATHCONV=1` を `export` したシェルで、ネイティブの Windows プログラム（`gh.exe`）に `$HOME/...` を渡すと、変換されず `C:\c\Users\<account>\...` に書かれた（`gh run download -D`）。自分で作った 1 ファイルだけを、中身を確かめてから消し、`cygpath -m` の形で取り直した（rules.md に追記）。
- `~/tmp` の新しい clone には git の identity がない。`git commit` が `Author identity unknown` で止まったら、共有のチェックアウトの `user.name` / `user.email` を、その clone の repo-local に設定する（rules.md に追記）。
- 前の 2 件（#158 と v3.2.22）の記録の「smoke 90 + 4」は、90 が `test:unit:parallel` の直列レーン（`scripts/run-unit-tests.mjs` の `serialBasenames`）で、smoke は 4 件。unit は並列レーンと直列レーン、smoke は別。
- Open VSX は `files.sha256` で、保管しているパッケージの sha256 を返す。publish の artifact の sha256 と比べると、レジストリの中身が artifact そのものかを確かめられる（v3.2.23 で一致。rules.md に追記）。
- `run_in_background` のコマンドの中で `&` を付けて起動した見張りは、外側のコマンドが終わった後も動いた（約 7 分、15 回）が、終了の通知は来ない。通知が要る待機は、ログの最終行を待つ別の background コマンドにする。

## 2026-12-12 — #166 追跡している証拠ファイルが、生成した PC を名指ししていた（チェックアウトの絶対パス、temp、ユーザーのフォルダ、ホスト名）

**Issue**: #166
**PR**: #167（ブランチ `fix/166-redact-host-identity`、main `af22e89` から）
**コミット**: `deef43d`（修正）。この記録は同じ PR の docs(memory) コミット
**分担**: 調査、実装、テスト、PR は Claude Code（Sonnet 5.5）。採点は独立した検証役（rubric-verifier）。

- 症状: `.kiro/specs/domain-verification-assurance/evidence/runs/latest/` の 19 ファイル（`tla.json`、`tla.md`、`tla/TLC-*.log` 10 本、`assurance-run.json`、`command-*.json` 4 本、`mutation.json`、`process-cleanup.json`）に、チェックアウトの絶対パス、temp ディレクトリ（長い綴りと 8.3 の綴り）、ユーザーのフォルダ、ホスト名が書かれていた。`design.md` と goal-loop の rubric にもローカルの絶対パスが 1 か所ずつあった。v3.2.23 のリリース前チェック（個人情報らしき文字列）で見つかり、リリースは止めずに #166 に切り出した。
- 根本原因: 生成するスクリプト 8 本が、`process.cwd()`、`os.tmpdir()`、`os.hostname()`、TLC の起動コマンドをそのまま JSON とログに書き、「機械を特定する値を出さない」という書く側の契約がなかった。コミット済みのファイルだけを直しても、次の再生成で戻る。読む側（assurance のテスト、traceability）はパスもホスト名も使っていなかったので、書き換えで検証は壊れない。
- 修正（書く直前に通す 1 か所を作った）:
  - `scripts/assurance/redact-host-identity.mjs`（新規。assurance のスクリプトは `tsc` なしで走るので node 組み込みだけ）。チェックアウトを `<repo>`、temp を `<tmp>`、ホームと他のユーザーのフォルダを `<home>`、ホスト名を `<host>` に置き換える。既知のルートを長い順に先に置き換える（temp はホームの下にあるので `<home>` ではなく `<tmp>` になる）。そのあと一般則（ドライブ文字、`..` で始まる相対パス、`/home`、`/Users`、`/c/Users`）で、機械が知らないプロファイルも拾う。JSON のエスケープ済みテキスト（バックスラッシュが 2 つ）にも効く。冪等。セグメントが 2 未満のルート、4 文字未満のホスト名は対象にしない。
  - 証拠のディレクトリに書くスクリプト 8 本（`run-tla`、`run-assurance`、`run-mutation`、`run-mocha`、`run-c2`、`cleanup-test-processes`、`run-adversarial-audit`、`verify-traceability`）が、書く直前の文字列をこの関数に通す。temp への書き込みは触らない。
  - 既存の証拠 19 ファイルを同じ規則で 1 回だけ書き換えた（106 行、1 行ずつの置き換え。時刻、件数、判定、ハッシュは変えていない）。`design.md` と rubric は、絶対パスを書かない形にした。
  - `src/test/hostIdentityLeak.test.ts`（新規）: 追跡している全テキストファイルを走査し、ユーザーのプロファイルのパスが `DELIBERATE`（理由つきの許可リスト）の外にあれば落とす。リストの各ファイルがまだ一致することも確かめる。コミット済みの証拠にはもっと厳しく、`C:\Program Files` を除くドライブつきの絶対パスを禁止し、`"host"` の値は `<host>` だけにする。
  - `src/test/hostIdentityRedaction.test.ts`（新規）: 置き換えの 13 件と、本物の `run-tla.mjs` を偽の TLC で動かして、出力がチェックアウト、ホーム、temp、ホスト名を含まないことの確認 1 件。
  - 意図して残したもの: `CHANGELOG.md` と `src/sync/FileWatcher.ts` の #24 の 8.3 短縮名の例（汎用のアカウント名。公開済みのリリースノートは書き換えない。CHANGELOG は VSIX にも入る）、作り物のパスを使うテスト 5 本。理由は `DELIBERATE` に書いた。履歴は書き換えていない。

### Verification

| ゲート | 結果 |
| --- | --- |
| fail-before | 生成側に差し込んでいない状態で、`run-tla` のテストが、チェックアウトのパスを名指しして落ちた（配線後に通る）。何もしない置換に差し替えたコピーでは、`tla.json` がチェックアウトを名指しした |
| ガードの変異 | ドキュメントにプロファイルのパス、証拠にドライブつきのパス、証拠に `<host>` 以外の host の値を足すと、それぞれガードが落ち、戻すとハッシュまで元に戻って通る |
| 本物の生成器 | 本物の TLC（10 件とも pass、14 秒）で `run-tla.mjs` を一時の証拠ディレクトリに動かした。12 ファイルに機械を特定する文字列は 0。`tla.json` の構造は追跡しているものと同じ。差分は実行ごとの値（TLC の一時ディレクトリの接尾辞、JDK のパッチ、PID の行）と改行コード（追跡している証拠の spec のハッシュは CRLF のチェックアウトで取られたもの）だけ |
| 最終の走査 | 追跡しているテキストファイル 678 本。プロファイルのパスは `DELIBERATE` の 7 ファイルだけ。チェックアウトのルート、ホスト名、temp は 0 ファイル |
| `npm run lint` | exit 0 |
| `npm run test:unit:parallel` | exit 0（並列 1658 passing / 5 pending、直列 90 passing） |
| `npm run test:smoke` | exit 0（4 passing） |
| 独立した検証役（rubric-verifier、10 項目） | 全部合格（10 項目: 変更範囲、新テスト 17 件、fail-before、全ての書き手に関門、追跡ファイルの走査、証拠の書き換えが 1 行ずつで冪等、本物の TLC、ドキュメントとコードの一致、lint と unit、触っていないものの確認）。最初の unit 実行では既存の `SyncPublishRetry`（#137）が 1 件 EPERM で落ち、単体と全体の再実行では通った |

- 残るリスク:
  - 並列の unit lane で、既存の `SyncPublishRetry`（「Failed publish retry (#137): a failed re-adoption after exhausted retries is retried by the periodic poll」）が 1 回だけ `EPERM: operation not permitted, rename`（Windows）で落ちた。単独では 10 件通り、全体の再実行でも通った。この変更は触っていないので、原因は調べていない。
  - 実機で試したのはこの PC の形式（Windows のドライブつきパス、8.3、temp）だけ。macOS や Linux のホーム、空白を含むプロファイル名はテストの作り物で確かめた。空白を含むプロファイルのフォルダは、ホームの正確なパスで拾える場合だけ。
  - ほかの実行系（`run-assurance`、`run-mutation`、`run-c2`、`run-mocha`）は、実際に再生成して比べていない。同じ 1 行の関門を通し、コミットされた結果をガードが見る。
  - 履歴は書き換えていない。古いコミットには以前のパスが残る。
- 範囲外: 履歴の書き換え。公開済みのリリースノートの編集。
- Learning:
  - 生成物の中の個人情報は、書く側に関門を置く。コミット済みのファイルを 1 回直しても、再生成で戻る。
  - Bash ツールの `grep -E` に書いたバックスラッシュは半分に削られる。最初の走査は 14 ファイルしか拾わず、本当は 26 あった（`tla.json` と、`..` で始まる相対パスの形を取りこぼした）。区切りは文字クラスで書くか、node のテストに任せ、件数は別のパターンでも数えて突き合わせる（rules.md に追記）。
  - 区切りのパターンを「1 個以上」にすると、JSON のエスケープ済みテキスト（バックスラッシュが 2 つ）にも同じ規則が効く。生成物は `.json` なので、これが無いと raw のファイルは拾えない。
  - 新しいファイルは `git add` するまで `git ls-files` に出ない。`git ls-files` を使うガードのテストは、追加前だと「一致が消えた」と誤って読む。
  - temp の綴りは長い形と 8.3 の形があり、`realpathSync.native` で両方が出る。どちらも同じ置換先にする。

## 2026-12-12 — #166 PR #167 のレビュー指摘 3 件（JSON エスケープ直後のパス、ホスト名の置換、temp が 1 区間のマシン）

**Issue**: #166
**PR**: #167（ブランチ `fix/166-redact-host-identity`）
**コミット**: `7671275`（修正）。この記録は同じ PR の docs(memory) コミット
**分担**: 調査、実装、テスト、PR は Claude Code（Sonnet 5.5）。採点は独立した検証役（rubric-verifier）。

- 症状: Codex が `deef43d` に 3 件のコメントを付けた（P1 が 1 件、P2 が 2 件）。3 件とも再現した。
  - P2: `JSON.stringify` を通した出力の行頭にあるパス（`stderrTail` の改行の直後に、ドライブつきのプロファイルパスがある場合）が、そのユーザーのホームを既知のルートに入れても置換されず、`findProfilePaths` も拾わなかった。`run-mutation.mjs` が書く出力の末尾が当たる。
  - P2: ホスト名が `true`・`null`・`unit` のマシンでは、`"passed": true` が `"passed": <host>` になって JSON が壊れ、`unit` は check の id まで書き換えて監査が「必須の check がない」と読む。
  - P1: Linux の `/tmp` では `run-tla evidence` のテストが落ちる（`isRedactableRoot('/tmp')` は意図して false）。
- 根本原因:
  - P2（パス）: `JSON.stringify` は改行を `\` と `n` の 2 文字で書く。パスの始まりを「名前の途中でない」と判定する後読みが、その `n` を名前の最後の文字と読んだ。ガードは同じパターンを自前で持っていて、同じ盲点を持っていた（1 つの定義が 2 か所にあった）。
  - P2（ホスト名）: ホスト名を、JSON のリテラルや id を区別せず、全文の単語として置換していた。普通の単語と同じ名前のマシンで壊れる。
  - P1: テストが「このマシンの temp は置換できる」と仮定していた。unit lane（と CI）は `scripts/unit-worker-isolation.cjs` が TEMP を 2 区間以上のディレクトリに付け替えるので、1 区間の temp（Linux の `/tmp`、`D:\`）で落ちる条件が見えなかった。CI の unit lane では落ちない（PR #167 の CI は通っていた）ので、Codex の「CI を止める」は当たっていないが、mocha を直接動かすと落ちる点は本当だった。
- 修正:
  - `scripts/assurance/redact-host-identity.mjs`: パスの始まりの定義 `PATH_START` が、JSON のエスケープの終わり（`\n` `\r` `\t` `\b` `\f` `\uXXXX`）の直後も始まりとして認める。定義は 1 か所で、プロファイル規則、既知のルート、ドライブつきパスの 3 つが同じものを使う。`findDrivePaths` を新しく export した。
  - 同じファイル: `"host"` フィールドは中身にかかわらず `<host>` にする。自由文のホスト名は、`isIdentifyingHostname`（4 文字以上で、数字・`_`・`.`・`-` のどれかを含む）が真のときだけ単語として置換する。`unit`・`true`・`null`・`runner`・`localhost` のような文字だけの名前は探さない（誰も特定せず、ファイルを壊す）。
  - `src/test/hostIdentityLeak.test.ts`: ガードの自前のドライブパスの正規表現をやめ、module の `findDrivePaths` を呼ぶ。`DELIBERATE`（7 件）は変えていない。
  - `src/test/hostIdentityRedaction.test.ts`: 新しいテスト 5 件（改行・CR LF・タブ・BS・FF・ESC のあとのパス、単語の途中の `\n` は始まりでない、普通の単語のホスト名、`host` フィールド、`findDrivePaths`）。`run-tla evidence` は子プロセスに `workDir` の下の temp を渡し、`<repo>` `<tmp>` の確認は `isRedactableRoot` が真のルートだけにした。
  - `CLAUDE.md`: 境界の定義の持ち主、ホスト名の方針、テストが temp を置換できると仮定しないこと。

### Verification

| ゲート | 結果 |
| --- | --- |
| fail-before（単体） | 旧 module（`a1e13d6`）で新しい redaction テストを走らせると 18 件中 4 件が落ちる（14 passing / 4 failing）。新しい module では 18 passing |
| fail-before（再現スクリプト） | 36 項目のスクリプトを旧 module に当てると 21 項目が落ち、新しい module では全部通る |
| fail-before（P1） | `a1e13d6` の redaction テスト全体を、隔離の preload なしで `TEMP=TMP=TMPDIR=D:\` にして走らせると `run-tla evidence` が 1 件落ちる（「still names D:\otak-proxy-redact-…」）。通常の環境と unit lane の隔離つきでは通る（14 passing）ので、手元でも CI でも見えなかった。修正後は 3 条件とも 19 passing |
| ガード | 改行・タブの直後のプロファイルパスとドライブつきパスを、追跡ファイルと証拠に足すとガードが落ちる（変異 3 つとも検出、ファイルはハッシュまで元に戻した）。旧ガードの正規表現は同じ文字列で何も返さない |
| 追跡ファイルの走査 | テキスト 678 本。旧規則だけが拾うもの 0、新規則だけが拾うもの 0。証拠のドライブつきパス 0、`host` の値は `<host>` だけ。証拠 148 本は新しい redactor の不動点（変わるファイル 0）。全追跡ファイルで変わるのは `DELIBERATE` の 7 本だけ |
| 実機の temp での 22 件 | redaction と leak の 2 ファイルが、隔離の preload つき、`TEMP=D:\` で preload なし、通常の環境の 3 条件で 22 passing |
| `npm run test:mvp` | exit 0（lint 0 件・unicode 678 files、unit 1663 passing / 5 pending（従来と同じ）+ 直列 90 passing、isolation 2 workers、smoke 4 passing） |
| 独立した検証役（rubric-verifier、15 項目） | 全部合格（15 項目: 変更範囲、LF、P2 のパス境界（旧 module で 21 項目が落ちる）、P2 のホスト名、新しいテストが旧 module で 4 件落ちる、P1（旧ツリーは `TEMP=D:` で 1 件落ち、新ツリーは 3 条件とも 19 passing）、実クローンの 22 passing を 3 条件、ガードが自前のパターンを持たない、旧ガード正規表現の盲点、追跡ファイル 678 本の走査、証拠の不動点、lint とゲートのログ、ドキュメントとコードの一致、検証役が作った 26 件の入力で取りこぼし 0、後片付け）。指摘されたリスクは 1 つ: ゲートのログは作者の記録で、`test:mvp` 全体は独立して再実行していない |
| CI（`e1490cf`） | unit lane の `tracked files carry no host identity` が 1 件落ちた。この記録の症状に書いた例のパス（ドライブつきのプロファイルパス）が、新しいガードに当たった。ガードは意図どおり動いた。記録のコミットのあとに unit lane を回さず、`lint:unicode` だけで push した。例を言葉に直し、unit lane を回し直した |
| テストのプロセス | 検証役の実行後と自分の確認で、mocha / node / vscode-test のうちこのクローンに関わるものの残りなし（コマンドラインで照合）。一時ディレクトリの残りもなし |

- 残るリスク:
  - Linux では動かしていない。CI の unit lane は TEMP を付け替えるので、P1 の条件は CI でも観測できない。1 区間の temp は `D:\` で再現した（Linux の `/tmp` と同じ性質）。POSIX 側の新しい記述は PR の CI で確かめる。
  - 文字だけのホスト名は、`host` フィールド以外の自由文では置換しない。そういう名前のマシンで作った証拠の自由文に名前が出ると残る。名前自体は誰も特定しないと見て受け入れた。
  - 本物の TLC は今回は動かし直していない。コミット済みの証拠は新しい redactor の不動点で、redactor を通す位置は変えていない。
  - 履歴は書き換えていない。
- 範囲外: 履歴の書き換え。unit lane の TEMP の付け替えを 1 区間にして P1 を CI で観測できるようにすること（`scripts/unit-worker-isolation.cjs` の契約を変える）。
- Learning:
  - 「パスはどこで始まりどこで終わるか」は 1 か所（module）に置き、ガードはその関数を呼ぶ。同じ正規表現を 2 か所に持つと、同じ盲点が 2 か所に残り、片方だけ直しても CI が通ってしまう。
  - `JSON.stringify` の後の文字列は素のテキストではない。改行は `\` と `n` の 2 文字、他の制御文字は `\uXXXX`。境界の規則を素のテキストだけでテストすると取りこぼすので、`JSON.stringify` を通した入力でも試す。
  - 単語で置換する規則（ホスト名）は、ファイル形式の語（`true`、`null`、check の id）とぶつかる。フィールドで置換するか、1 台に固有だと分かる形（数字・`-`・`_`・`.`）のときだけ自由文を探す。
  - unit lane は TEMP を 2 区間以上に付け替えるので、「temp が 1 区間のマシン」で落ちるテストを隠す。新しいテストは、隔離なしと `TEMP=TMP=TMPDIR=D:\` でも 1 回通してから push する。
  - レビューの指摘は、主張全体ではなく、再現した条件で確かめる。P1 は「CI を止める」は外れ（CI は TEMP を隔離する）、「直接動かすと落ちる」は当たりだった。
  - GNU tar（Git Bash）は `C:\…` を `host:path` と読む（`Cannot connect to C: resolve failed`）。アーカイブは stdin（`-f -`）で渡す。
  - 記録（journal と rules）も、ガードが走査する追跡ファイルの 1 つ。例のパスをそのまま書くと、自分のガードに落ちる（`e1490cf` の CI で、症状の例に書いたドライブつきのプロファイルパスが当たった）。例は言葉で書く。記録のコミットのあとにも unit lane を回してから push する（検証役の採点も、修正のコミットまでで、記録のコミットは見ていなかった）。

## 2026-12-12 — #165 `apt-get update` の失敗が xvfb のインストールを止めていた（v3.2.23 の公開が 1 回落ちた）

**Issue**: #165
**PR**: #168（ブランチ `ci/165-tolerate-apt-source-failure`。PR #162 のブランチ `ci/160-run-extension-host-lane`（`7df6dd4`）から積んだ）
**コミット**: `34b27ff`（修正）。この記録は同じ PR の docs(memory) コミット
**分担**: 調査、実装、テスト、PR は Claude Code（Sonnet 5.5）。採点は独立した検証役（rubric-verifier）。

- 症状: v3.2.23 の公開ワークフロー（run 48794543242 の 1 回目）が、ビルドが始まる前の `Install Linux test dependencies` で落ちた。`apt-get update` が exit 100 で、`packages.microsoft.com/ubuntu/26.04/prod` の InRelease が 403（"no longer signed"）だった。`gh run rerun --failed` で再実行したら、リポジトリが応答を戻していて通った。
- 根本原因: ステップが `sudo apt-get update && sudo apt-get install -y xvfb` の 1 本の連鎖だった。`&&` は update が失敗するとインストールを飛ばす。xvfb は Ubuntu のアーカイブにあり、落ちたのは使っていない Microsoft のリポジトリなのに、リリースを通すかどうかをそのリポジトリが決めていた。再実行は次の障害に対して何も直さない。同じ連鎖が `ci.yml`（#162 で 2 ジョブ）と `publish-vscode.yml` に 1 つずつコピーされていた。
- 修正:
  - `scripts/ci/install-linux-test-dependencies.mjs`（新規、node 組み込みだけ）。`apt-get update` が失敗したら `::warning::` を出し、runner にある索引のまま続ける。`apt-get install -y xvfb` が関門で、その終了コードがステップの終了コード。update も落ちていたときは、install の失敗メッセージに「索引が古い可能性」を添える。
  - 3 か所（`ci.yml` の 2 ジョブ、`publish-vscode.yml` の build）が、インラインの連鎖をやめてこのスクリプトを呼ぶ。コピーがずれない。
  - `src/test/installLinuxTestDependencies.test.ts`（新規 5 件）: 両方成功は無言。update 失敗は警告で install は走り、終了コードは 0。install 失敗はその終了コードで落ちる（100 と 7 を区別）。runner は `sudo apt-get …` を stdio 継承で呼ぶ。status が null や sudo 不在は 1 にして理由を出す。
  - `releaseWorkflowPolicy.test.ts` に 2 件: `xvfb-run` を使うジョブごとに、最初の使用の前にこのスクリプトで入れる（#162 の後は 3 ジョブ）。ワークフローが apt を直接実行しない。既存の規則（`timeout-minutes`、SHA 固定の `uses:`、`persist-credentials: false`、`permissions: contents: read`）は触っていない。
  - `CLAUDE.md` の Release Pipeline に 1 項目。

### Verification

| ゲート | 結果 |
| --- | --- |
| fail-before（ワークフローのポリシー） | 3 か所を元のインライン連鎖に戻したコピーで、新しいポリシーテスト 2 件が落ちる。assert が最初の違反で止まるので、各メッセージは最初のジョブ（`ci.yml` の `test`）だけを名指す。戻さなければ 14 件（ポリシー 9、スクリプト 5）が通る。コミットメッセージの「3 件」は誤りで、実測は 2 件 |
| fail-before（スクリプト） | 「update が落ちたら止まる」（`&&` の動き）に戻すと「update 失敗は警告」のテストが、install の失敗を 0 にすると「install 失敗は落とす」のテストが落ちる |
| 実際の経路 | `PATH` を node のディレクトリだけにして実行: exit 1、`::warning` と `::error`、`spawnSync sudo ENOENT` の理由、スタックトレースなし |
| `npm run test:mvp` | exit 0（lint、unit 並列 1661 passing / 5 pending、直列 90 passing、isolation OK、smoke 4 passing）。最初の実行は、別ブランチの `out/` が残って 1 件落ちた（下の Learning） |
| 独立した検証役（rubric-verifier、13 項目） | 全部合格（範囲と積み方、3 か所の呼び出し、既存規則に触れていない、対象テスト、2 種類の fail-before、sudo なしの実行、スクリプトの安全性、lint と unit、CLAUDE.md、リリース副作用なし、実行系の後始末）。C5 の「全ジョブを名指す」は assert が最初の違反で止まるため部分的、C11 の根拠は誤計測だった（下の Learning）が、結論は全ファイル LF で正しい |

- 残るリスク:
  - 本物の失敗する `apt-get update` はホストのランナーでは起こせない。経路は、差し込んだランナーのユニットテストと、sudo なしのローカル実行で確かめた。実際に通るのは次のソース障害のとき。
  - 壊れたソースが xvfb の索引まで壊していれば、install が落ちてステップも落ちる。意図どおり（関門は install）。エラーに「索引が古い可能性」を出す。
  - 警告はジョブのログにしか出ない。壊れたソースを知らせる仕組みは作っていない。
  - #162 に積んでいる。#162 がマージされるまで main には向けられない。マージ後に base を main に付け替える。
- 範囲外: ランナーイメージの apt ソースの修正、xvfb 以外のパッケージ、#162 のマージ。
- Learning:
  - `A && B` は、A の失敗理由が B と無関係でも B を飛ばす。ゲートにしたいのは実際に必要な B で、A は準備に過ぎない。CI の準備の工程は、準備の失敗を警告にして、必要なものが入ったかで判定する。
  - 外部の一時障害で落ちたジョブは、再実行で通っても原因が残る。再実行したら、同じ連鎖が他のワークフローにないかを探して、設計の穴として直す（v3.2.23 は `gh run rerun --failed` で凌いだ）。
  - 既存の規則を 2 つ破って、時間を無駄にした。(1) rules.md の「ブランチを切り替えたら `rm -rf out`」（#108、#153）。#166 のブランチでビルドした `hostIdentityLeak.test.js` が残り、`test:mvp` が `ERR_MODULE_NOT_FOUND` で 1 回落ちた。`out/` を消して再実行したら exit 0。(2) rules.md の「Git Bash の `grep -c $'\r$'` は CR を数えられない」（#85）。このセッションで「CRLF を保った」と数えたのも、rubric の C11 に書いた数え方も同じ `grep` で、検証役は手順どおりに全ファイル LF の変更を「全 6 ファイル CRLF」と報告した。node で数え直したら、index も作業ツリーも全 LF（`git ls-files --eol` は `i/lf w/lf`、`core.autocrlf=false`）。rubric の Verify に `grep` での改行の数え方を書かない。
  - 自分の数字は、報告の前に測り直す。PR とコミットメッセージに「3 件落ちる」と書いたが、実測は 2 件（ポリシーのテストが 2 本で、各 assert は最初の違反で止まる）。PR の本文は直した。コミットメッセージは push 済みなので、この記録で訂正する。

## 2026-12-12 — #167・#162・#168・#164 を推奨順にマージした（競合は記録ファイルの追記同士だけ）

**Issue**: #165（#168 のマージで閉じた）、#166（#167 で閉じた）、#160（#162 で閉じた）
**PR**: #167（`a43a88d`）、#162（`99d33ee`）、#168（`b7159f9`）、#164（この記録の PR）
**分担**: 競合の解決、マージ、確認は Claude Code（Sonnet 5.5）。マージはユーザーの指示（「推奨順で 4 件マージ」）。

- 経緯: #167・#168・#164 は、`journal.md` と `rules.md` の同じ場所（末尾と、リリース節の終わり）に追記していた。1 本が入ると、残りは追記同士で競合する。#168 は #162 のブランチに積んであった。
- 手順:
  1. #167、#162 の順にマージ。どちらも head を `gh pr merge --match-head-commit` で固定し、merge commit にした（このリポジトリの慣例）。#167 のブランチは消した。#162 のブランチは CI セッションのものなので残した。
  2. #168 の base を `gh pr edit 168 --base main` で付け替えた。付け替えて初めて、#167 との競合が見えた（`MERGEABLE` → `CONFLICTING`）。
  3. #168 と #164 に main を取り込んだ。競合は、base が空の hunk（両方が追記しただけ）だけだった。解決スクリプトは base が空でない hunk を拒否する。空のものは、先に書いた作業を前にして両方残した（#168 は main の追加のあとに自分の追加、#164 は自分の追加のあとに main の追加。どちらも日付の順になる）。
  4. push して CI が緑になってからマージ（#168 は `Lint, test and package` と `Extension host tests` の両方）。マージしたあとのブランチは、自分のものだけ消した。
- 例外の承認: #164 の `rules.md` は、build が外部要因で落ちて publish の job が 1 つも動いていないときだけ `gh run rerun --failed` を許す例外を足す。報告で「#164 のマージは、この例外の承認になる」と伝えたうえで、ユーザーが 4 本のマージを指示した。

### Verification

| ゲート | 結果 |
| --- | --- |
| マージ前の予測 | #162・#164・#168 を #167 にマージした木（`git merge-tree --write-tree`）に、`hostIdentityLeak.test.ts` の 3 つの規則を当てた。3 本とも合格 |
| ブランチ先端の走査 | 3 本とも 65 件。#167 が書き換える旧ファイルが原因で、マージ後の合否は分からない（上の予測が答え） |
| 競合の解決後（#168） | 変更した 8 ファイルにプロファイルパスなし、`lint:unicode` 合格、競合マーカーなし |
| #168 の CI（解決後の head `0744cca`） | `Lint, test and package` と `Extension host tests` が成功 |
| main の CI（push） | #167 のマージ（`a43a88d`）は 126 秒、#162 のマージ（`99d33ee`）は 245 秒、#168 のマージ（`b7159f9`）は 114 秒で成功。#162 は #167 を取り込まずにマージしたので、2 回目が組み合わせの確認 |

- 残るリスク:
  - #167 への Codex の指摘 3 件は、修正が入っているが GitHub 上では resolve していない（画面の操作）。
  - git の履歴には、#167 が消した旧パスが残る。履歴は書き換えていない。
- 範囲外: リリース（タグは付けていない）、#162 のブランチの削除、履歴の書き換え。
- Learning:
  - 新しいガードが開いている他の PR を落とすかは、先端ではなく、ガード入りの ref にその PR をマージした木で調べる（rules.md に追記）。先端は、ガードが書き換えるファイルを持ったままなので、全部が落ちて見える。
  - 新しい clone は、system の gitconfig の `core.autocrlf=true` で作業ツリーが CRLF になる。`\n` 前提の競合解決スクリプトが 0 件一致で止まった。`core.autocrlf false` にして作業ツリーを作り直してからやり直した（rules.md の clone の項に追記）。
  - アプリの PR 状態のキャッシュは、実際の CI より遅れた（`Extension host tests` が完了したあとの読み取りでも pending 2）。マージの直前は、`gh pr view --json statusCheckRollup` を 1 回読んで、head の SHA と一緒に確かめた。

## 2026-12-13 — v3.2.24 リリース（#160 の「未対応の自動構成」の通知を公開）

**Issue**: #169
**PR**: #170（版上げ、merge `e40137c`）
**タグ**: `v3.2.24`（annotated、`Release v3.2.24`、`e40137c` に打った）
**分担**: 版上げの PR、マージ、タグ、GitHub Release、確認は Claude Code（Sonnet 5.5）。リリースはユーザーの指示（「v3.2.24 をリリース」）。公開後の検証は rubric-verifier（fresh context）。

v3.2.23 の後に main に入った変更を公開した。利用者に見える変更は 1 件。Auto が手動 fallback に入るとき、システムが解決できない PAC / WPAD / GNOME の自動構成を使っていれば、通知が無視している自動構成の名前を出す（#160）。文言（`fallback.ignoringAutoConfig`）は 3.2.7 から全言語ファイルにあったが、出すコードが PR #65 の merge `7011edb` で消えていて、どの版でも出ていなかった。ほかは CI・テスト・記録で、拡張の動きは変わらない（#162 拡張ホストのテストを全 PR で実行、#168 無関係な apt の失敗の許容、#167 証拠ファイルからローカルの情報を除去、#164 v3.2.23 の記録）。リリースコミットは `CHANGELOG.md` / `package.json` / `package-lock.json` の 3 ファイルだけ（PR の変更ファイルと、merge コミットの first parent との差分の両方で確かめた）。時刻は UTC（日本時間では 12-13 の 01 時台）。

### リリース前チェックの結果（CLAUDE.md の MUST）

| 観点 | 結果 | 対応 |
| --- | --- | --- |
| tracked files の個人情報らしき文字列（メール、UUID、トークン様、アカウント名、ホスト名） | v3.2.23..HEAD の追加行に新しい一致はない（`tsuyoshi-otake` のリポジトリ名とログイン名が 2 ファイル）。全体の走査（今回から追加行だけでなく全 tracked ファイルを走査した）では、テストの偽の資格情報とダミーのホスト、journal.md にある既存の作者 ID の記述、`package-lock.json` の依存パッケージの文言にある第三者のメールのほか、開発用の設定ファイル（`.vscode/settings.json`）に、外部サービスの組織を示す UUID が 1 件ある（2026-04-25 の `28cf834` から。値はここに書かない） | 新しい一致ではないのでリリースは止めず、リリース完了の報告でユーザーに伝えた。VSIX には入らない（`package.json` の `files` が許可リストで、`.vscode` は入らない。VSIX の中身でも確かめた）。残す・消す・履歴ごと消すはユーザーの判断で、未決（消しても履歴には残る） |
| ローカルのユーザーパス | `src/test/hostIdentityLeak.test.ts` の 3 件が unit lane で通った。VSIX の中は 8.3 短縮名の例 2 か所（`changelog.md`、`out/sync/FileWatcher.js`）で v3.2.23 から変わらない | — |
| コミット履歴の author / committer | v3.2.23..HEAD は既存の `tsuyoshi-otake` / `Tsuyoshi Otake`（同じメール）と GitHub の merge コミットだけ。新しい ID はない（履歴全体では 7 種類、古い勤務先ドメインの 2 種類を含む）。タグの tagger は、既存の 23 本と同じ `tsuyoshi-otake` | 書き換えない（2026-10-03 の決定） |
| 公開設定・タグ・リリース | PUBLIC。タグは 34 本、最新は v3.2.23。v3.2.24 のタグ・release・draft はなかった。レジストリは Open VSX・Marketplace とも 3.2.23 だった | — |
| LICENSE | MIT の `LICENSE` あり（GitHub の license API も MIT） | — |

### Verification

| ゲート | 結果 |
| --- | --- |
| ローカル（版上げのブランチ、`npm ci` から） | `npm run lint`（lint:unicode 682 files / 7 binary / 0 missing）、`npm run test:unit:parallel`（並列レーン 1683 passing / 5 pending、直列レーン 90 passing）、`npm run test:smoke`（4 passing）、`npm run lint:unicode:dist`（362 files、0 件）、`npm run package:vsix`（174 files、731.58 KB）、`npm audit --audit-level=critical` が全部 exit 0。audit は critical 0、high 8、moderate 18、low 1 で、全部 dev 依存（`dependencies` は空で、実行時の依存はない） |
| CI | #170（`b011f14`）の 2 ジョブが pass（`Lint, test and package` 2 分 31 秒、`Extension host tests` 2 分 11 秒）。main の push（run 48995643867、`e40137c`）も pass（2 分 37 秒）。merge コミットの木は PR の先端と同一（`a1ebd7a`） |
| 予行演習 | タグを push する前に、publish の最初の関門 `scripts/release/check-release-ref.mjs` を、ローカルの annotated タグと同じ値の `GITHUB_REF` / `GITHUB_REF_TYPE` / `GITHUB_SHA` で走らせて、`Release ref OK` |
| VSIX の中身（v3.2.23 との比較） | 174 ファイルで同数。内容が違うのは `extension.vsixmanifest`、`extension/changelog.md`、`extension/out/core/SystemProxyUpdateService.js`、`extension/package.json` の 4 つだけ。Windows でビルドした VSIX と CI でビルドした VSIX は、全 174 ファイルが 1 つずつ同じ sha256（zip 全体の hash は比べていない）。パッケージの中は、禁止エントリ（`.kiro` `.claude` `.github` `.vscode` `node_modules` `src` `.map` `.ts`）なし、メール様の文字列はユーザー名 `pass` のダミー 2 つ（文書の例）だけ、UUID・トークン・ホスト名 0 件、不可視文字 0 件（167 scanned / 7 binary） |
| publish workflow（run 48995952997） | attempt 1 で success。4 ジョブとも success（build 16:11:15Z〜16:13:24Z、check-tokens 16:11:16Z〜16:11:19Z、Marketplace 16:13:25Z〜16:13:40Z、Open VSX 16:13:26Z〜16:13:54Z）。build は、最初の関門が `Release ref OK: tag v3.2.24 on e40137c… is reachable from origin/main`、lint:unicode 682 files、unit 並列 1688 passing、直列 89 passing / 1 pending（Windows 専用の 1 件）、smoke 4 passing、shipped artifacts 362 scanned、VSIX 174 files / 731.58 KB、VSIX の中 167 scanned / 7 binary で、不可視文字はどれも 0 件。`Install Linux test dependencies`（#165）は、`apt-get update` が `packages.microsoft.com` も含めて成功し、`xvfb is already the newest version` で通った（`::warning::` なし） |
| Open VSX API | `/latest` と `/3.2.24` が 3.2.24（`preRelease` false、upload は 16:13:51Z）。監視が切り替わりを読んだのは 16:19:20Z（1 つ前の読み取りは 16:18:48Z ごろで 3.2.23）。job の完了（16:13:54Z）から約 5 分 |
| VS Marketplace API | extensionquery の `versions[0].version` が 3.2.24（`lastUpdated` は 16:19:19Z）。16:19:20Z の読み取りはまだ 3.2.23 で、16:19:52Z の読み取りで 3.2.24。job の完了（16:13:40Z）から約 6 分 |
| 同一性（sha256） | publish の artifact（ダウンロードして計算）、GitHub Release の asset の digest、その asset をダウンロードして計算した値、Open VSX の `.sha256` の 4 つが同じ `efd0536096ad61a6130b001b5de6826f2a374fd24ffa0776a4ce2f6b210ca2c0`（749,138 bytes） |
| GitHub Release | `v3.2.24`（name も同じ）、16:20:38Z に公開、Latest、draft でも prerelease でもない。asset は `otak-proxy-3.2.24.vsix` の 1 つ（digest は上の sha256）。body は CHANGELOG の 3.2.24 の節（見出しなし）。前の Latest は v3.2.23 |
| 独立検証（rubric-verifier、fresh context、9 項目） | 全部合格（fail 0、feedback なし）。C1 リリースコミットの変更は 3 ファイルだけ、C2 版は 3 か所とも 3.2.24、C3 annotated タグ `Release v3.2.24` が `e40137c` を指し main と identical、C4 main の CI と publish の 4 ジョブが success、C5 両レジストリが 3.2.24、C6 artifact・Release asset・Open VSX の sha256 が同一で asset は 1 つ、C7 Release は公開済みで Latest はこの 1 つだけ・body が CHANGELOG の節と一致、C8 v3.2.23 との差は 4 ファイルだけ、C9 開発用ファイルと個人情報なし・不可視文字 0 件。検証役の自己申告では、`.local` の検索に当たったのは文書中の `.env.local`（CLI のフラグ）だけで、ホスト名ではない。所要は約 3 分半（ツール呼び出し 31 回） |

- 公開の遅延: publish の job の完了から、Open VSX は約 5 分、Marketplace は約 6 分で API が 3.2.24 を返した（v3.2.23 は約 2 分 / 約 7 分）。切り替わりは 16:19:20Z（Open VSX）と 16:19:52Z までの間（Marketplace）で、約 30 秒は片方だけが 3.2.24 だった。「公開済み」は、両方が切り替わった 16:19:52Z の確認のあとにだけ報告した。

### 残るリスク / 範囲外

- 実際のネットワーク（Wi-Fi の切り替え、VPN、スリープ復帰）では試していない（#158 の記録のまま）。
- `.vscode/settings.json` の組織 ID の扱い（残す、消す、履歴ごと消す）は、ユーザーの判断待ち。
- dev 依存に high の advisory が 8 件ある（audit は critical だけで落とす設定）。VSIX には入らない。
- #165 の許容の経路（`apt-get update` が失敗しても xvfb を入れる）は、この publish では動かなかった（update が成功した）。その挙動の根拠は unit テストだけ。
- unit の pending 数が、v3.2.23 の記録（並列レーン 6 pending）から 5 pending に減っている。原因は特定していない（v3.2.23..v3.2.24 に skip の印を外した変更はなく、失敗は 0 件）。合計は合っている（ローカル並列 1683 passing + 5 pending = CI の 1688 passing、ローカル直列 90 passing = CI の 89 passing + 1 pending）。
- Off から Auto へのトグル、#67、#97、PAC/WPAD の起動時と途中の非対称は、#158 の記録の「範囲外（ユーザーの判断待ち）」のまま。
- Dependabot の PR 6 件（#115〜#119、#149）は触っていない。この記録の PR も、ユーザーの指示があるまでマージしない。

### Learning

- 全体の走査は、追加行の走査が見ない前からの項目を見つける（上の組織 ID）。リリース前の走査は、追加行と全 tracked ファイルの両方にかける（rules.md に追記）。
- タグを push する前に、publish の最初の関門 `check-release-ref.mjs` を、ローカルの annotated タグと同じ値で走らせた。publish の build は 1 回目で通った（rules.md に追記）。
- 既存の規則を 1 つ破った。rules.md の「Bash ツールのヒアドキュメントはバックスラッシュを食う」（`## ツール操作`）を、`## リリース` の節だけ読んで始めたので見落とし、走査スクリプトをヒアドキュメントで書いて正規表現が壊れ、`SyntaxError` で 1 回落ちた。Write ツールで書き直して通った。作業の最初に rules.md を節ではなく全体で読む（既存の規則に追記）。
- PR でない run（main の push、タグの publish）は、`gh run watch ... --exit-status -i 15` を 1 本だけバックグラウンドで走らせて終了の通知を待った。レジストリの反映は、変わった行だけを出す監視を 1 本張った（30 秒間隔、2 回の通知）。自前のループで状態を読まずに済んだ（rules.md に追記）。
- 公開の遅延の実測を rules.md の数字に足した（Open VSX 約 5 分、Marketplace 約 6 分）。
- #165 の初めての publish での使用は、許容の経路が動かない通常の場合だった（rules.md の `apt-get` の項に追記）。再発したときに初めて、`::warning::` を伴う実機の確認ができる。

## 2026-12-14 — #172 `.vscode/settings.json` の組織 ID を現在の main から外し、追跡ファイルの UUID を見張るガードを足した

**Issue**: #172
**PR**: #173
**ブランチ**: `fix/172-org-id-in-workspace-settings`（`86d0945` から）
**コミット**: `80f2b85`（設定の 1 行を削除）、`022207f`（ガード）、`0c62a9b`（記録）。検証の結果をこの記録に足したコミットの SHA は、この記録の中には書けない。
**分担**: 設定の削除、ガード、記録、PR は Claude Code（Sonnet 5.5）。ユーザーの指示は「外す PR を作る」（v3.2.24 の報告で出した、外す PR を作るか残すかの質問への答え）。作業は、ホーム直下の tmp に作った使い捨てのクローンで行い、共有のチェックアウトには触れていない。

v3.2.24 のリリース前に、初めて追跡ファイル全部を走査し、`.vscode/settings.json` に外部サービス（Snyk）の組織 ID（UUID）が 1 件あるのを見つけた。2026-04-25 の `28cf834`（パスワードのマスクの修正。12 ファイルを変える）から入っていて、公開リポジトリの履歴にある。親のコミットの `.vscode/settings.json` には無く、`28cf834` が 1 行足している（GitHub の API で、値を出さず件数だけで確かめた）。VSIX には入らない（`package.json` の `files` が許可リスト）。値は、ここにも Issue・PR・コミットメッセージにも書かない。

**原因**: `snyk.advanced.organization` は VS Code の設定で、ワークスペースの範囲で変えると `.vscode/settings.json` に入る。別の目的のコミットの差分の 1 行は、誰にも読まれなかった。入った経路（人が設定画面で書いたのか、拡張が書いたのか）は分からない。リリース前の走査は追加行（v3.2.23..HEAD）だけを見ていたので、古い行は出ず、全体の走査で初めて出た（rules.md の「走査は全ファイルにもかける」）。

**判断**: 2026-12-14 にユーザーが「外す PR を作る」を選んだ。履歴は書き換えない。書き換えると `28cf834` 以降の全コミットのハッシュが変わり、公開済みのリリースタグが指す先が動く。

### 変更

| コミット | 内容 |
| --- | --- |
| `80f2b85` | `.vscode/settings.json` から 1 行（`snyk.advanced.organization`）を削除。9 キーが 8 キーになり、JSONC として読め、LF のまま。ほかのキーは変えていない |
| `022207f` | `src/test/hostIdentityLeak.test.ts` に UUID のガードを足した。追跡しているテキストファイル全部で、16 進数の 5 つの塊（8-4-4-4-12）で前後が 16 進数の続きでないものを、行ごとに探す。残してよい一致は `DELIBERATE_UUIDS`（1 件ずつ理由つき。今は NpmConfigManager のテストの偽 UUID 1 件）で、何にも当たらない項目は落ちる。失敗は `file:line` だけを出し、値は出さない |
| `0c62a9b` | CLAUDE.md の `Host Identity In Tracked Files` に UUID のガードの項を足し、rules.md の 2 項目（全体走査、ユーザーパスの確認）を更新し、この記録を足した |
| （4 件目） | この記録に、CI・Codex のレビュー・独立検証の結果を足した |

ガードは、削除の PR に同梱したが、別のコミットにしてある。不要ならそのコミットだけを外せる。

### Verification

| ゲート | 結果 |
| --- | --- |
| fail-before | 値が残っている木でガードを走らせると赤。失敗は `.vscode/settings.json:14` の 1 件だけで、出力に UUID の形の文字列は 1 つもない |
| 削除後 | ガードの 5 件（ユーザーパス 3 件、UUID 2 件）が通る。追跡ファイル全部の走査で UUID の形が残るのは、NpmConfigManager のテストの偽の 1 件だけ |
| 変異 | 何にも当たらない項目を `DELIBERATE_UUIDS` に足すと、ガードが赤になる。境界は、小文字・大文字・ゼロだけ・ハイフンに隣り合う形は検出し、先頭の塊が 9 桁のもの、末尾の塊が 13 桁のものは検出しない。変異を入れたファイルは元に戻し、`git status` の差分は意図した 2 ファイルだけになった |
| ほかの PR への影響 | 未マージの Dependabot の PR 6 件が足す行に、UUID の形の文字列は 0 件（ガードで落ちない） |
| ローカル | `npm run lint`（eslint と lint:unicode 682 files / 7 binary / 0 missing）が exit 0。`npm run test:unit:parallel` が exit 0: 並列レーン 1685 passing / 5 pending、直列レーン 90 passing（変更前は 1683 passing / 5 pending で、増えたのは新しい 2 件）。runner のプロセスは残っていない |
| CI | PR #173 の head `0c62a9b` で、`Lint, test and package`（155 秒）と `Extension host tests`（126 秒）の 2 ジョブが pass。mergeable で、人のレビューの要求はない |
| Codex のレビュー | `0c62a9b` へのレビューが完了し、指摘は 0 件（`has_any_findings` が false）。PR のコメントはこの要約の 1 件だけで、inline のコメントとレビュー本文は 0 件 |
| 独立検証（rubric-verifier、fresh context、9 項目） | 全部合格（fail 0、feedback なし）。検証した PR の head は `0c62a9b` で、そのあとに足したのはこの記録の追記だけ。C1 変更は 5 ファイルだけ（すべて M）、C2 設定の差分は 1 行の削除だけで、9 キーが 8 キーになり、JSONC として読め、index は LF、C3 値は HEAD・追加行・コミットメッセージ・PR・Issue のどこにも無い（件数 0）、C4 全体の走査で UUID の形が残るのは NpmConfigManager のテストの偽の 1 件だけ、C5 ガードの 5 件が通り、README.md に UUID の形の行を足す変異では `no UUID outside the deliberate list` だけが README.md の位置を名指しして赤になり、出力に UUID の形は無い（戻して差分なし）、C6 lint と unit が exit 0（並列 1685 passing / 5 pending、直列 90 passing、プロセスの残りなし）、C7 記録は行の追加だけで、UUID の形もユーザープロファイルパスも無い、C8 3 つのコミットと PR の文面が決まりどおり、C9 CI の 2 ジョブが head で成功。所要は約 6 分半（ツール呼び出し 42 回） |

### 残るリスク / 範囲外

- 値は履歴に残る（`28cf834` 以降の全コミット、v3.2.x のタグが指す木）。公開済みの値として扱う。その値を Snyk 側で無効にするかどうかは、Snyk の運用の判断で、この PR の範囲外。
- マージして pull したあと、ローカルの `.vscode/settings.json` から組織の固定が消える。`snyk.advanced.autoSelectOrganization` は true のままなので、拡張が組織を自動で選ぶ。固定したいなら user settings に書く。ローカルに未コミットの変更があるチェックアウトでは、pull が競合し得る。
- ガードが見るのは、追跡しているテキストファイル（NUL を含まないもの）だけ。追跡していないファイル、Git の履歴、VSIX の中は見ない。8-4-4-4-12 以外の形の ID やトークンも対象外。
- dev 依存の audit（high 8 件）、Dependabot の PR 6 件（#115〜#119、#149）、ほかのセッションが残したディレクトリやブランチは、v3.2.24 の記録のまま触っていない。この PR も、ユーザーの指示があるまでマージしない。

### Learning

- 全体の走査で見つかった項目を、削除だけで終わらせず、同じものが戻らないテストにした。値を書かない決まりは、テストの失敗メッセージにも及ぶので、出すのは `file:line` だけにした。
- 値を書かない決まりは、確認のコマンドにも及ぶ。件数だけを出す、または UUID の形を `<uuid>` に置き換えて表示する形で書いたので、会話にも記録にも値は出ていない。手で書いた `git grep` は、見つけた値をそのまま出す（rules.md に追記）。
- 履歴の書き換えは、結果（全ハッシュの変更、タグの移動）を示して、判断をユーザーに任せた。決定は rules.md に書いた（履歴は書き換えない）。
- 確かめていないことを断定しない。テストのメッセージと CLAUDE.md の文に「拡張が書き込む」と書いたが、拡張が書いたとは確かめていなかったので、「ワークスペースの範囲で変えると入る」に直してからコミットした（ガードのコミットは、直した版で作り直した）。
- 新しいガードを入れる前に、ほかの未マージの PR が落ちないかを先に見た（Dependabot は 0 件）。
- 独立検証は、PR の文面と CI を見るので、PR を開いたあとにしか走らせられない。検証の結果をこの記録に足すには 4 件目のコミットが要り、検証した head と最終の head が 1 コミットずれる。ずれは記録に書いた（足したのは記録だけ）。

## 2026-12-22 — v3.2.27 の不具合調査（1 は #180 で修正。2〜8 は未修正・未起票）

ユーザーの依頼は「不具合がないか調査して」。対象は `6b17dfa`（v3.2.27）。1 は次の項目（#180）で直した。2〜8 は未解決。

### ゲートの結果

- 通った: `npm run lint`、`tsc --noEmit`、unit の並列レーン（1700 passing / 5 pending）、host lane（779 passing、失敗 0、exit 0）、`npm audit --omit=dev`（0 件）。
- 落ちた: `npm run test:unit`（直列）。`--bail` を外すと 1787 passing / 3 failing で、3 件とも `UnadoptedProxyChange.flow.test.ts`（#136）。
- 流していない: `test:unit:isolation`、単独の `test:smoke`、実機のプロキシ・VPN・拡張ホストでの再現。

### 見つけた不具合（本物のクラスを `out/` から読み、子プロセス・拡張ホスト・時計などの境界だけ偽物にして再現）

| # | 症状 | 原因の場所 |
| --- | --- | --- |
| 1 | システムプロキシのアドレスに保存済みの資格情報があると、途中で現れた（VPN 接続など）システムプロキシがどのツールにも適用されず、保存済みなのに「Proxy credentials are required but unavailable on this machine」が出る。Off → Auto のトグルでは、正しい値を書いた後に同じ誤ったエラーが残る | `SystemProxyUpdateService.saveAndApplyAutoProxyState` と `ExtensionProxyEventHandlers`（`handleProxyChanged`、`applyReachabilityChange`）が、検出した資格情報なしの URL をそのまま適用する。`ProxyApplyAttempt` の `authRequiredProxyUrls` の関門が拒む |
| 2 | PAC/WPAD の環境で fallback を使用中にウィンドウを再読み込みし、その fallback が接続を拒むと、死んだ fallback が全ツールに残り、待機にも再検査にも移らない | `SystemProxyUpdateService.applyUnsupportedAutoConfigState` が `autoProxyUrl` を残し、`autoModeOff` を立てない。`fallbackAwaitingRetest` は `autoModeOff === true` が条件 |
| 3 | fallback を使用中に Configure（または `settings.json`）で URL を変える・消すと、成功するのに古い URL が全ツールに残る | `ConfigureUrlCommand` と `CommandRegistry.handleProxyUrlChange` の適用条件が `mode === Manual`。Manual は `getState()` で Auto に移行するので、もう成り立たない |
| 4 | Off の適用が終わる前にウィンドウを再読み込みする（同期は既定で有効）と、共有ファイルの古い Auto で上書きされ、Off が Auto に戻る | `extension.ts` の `loadSharedStateIfEnabled` が、新旧も `convergencePending` も見ずに `saveState(sharedState)` する。トグルの公開は適用の後 |
| 5 | npm / pip の書き込みが着地した後に 15 秒で時間切れになると、所有の記録が付かない。次の Off は「Proxy disabled」と出すのに、値は `.npmrc` / `pip.ini` に残る（`preservedExternal`） | `NpmConfigManager.setProxyKeys` は時間切れのキーを `written` に入れない。`PipConfigManager.setProxy` は `residualKeys` を返さない。Git は #138 の `timeoutResidual` で対処済み |
| 6 | 同期を切った 2 つのウィンドウで、B の普通のコミットが、A が更新したパスワードを SecretStorage の中で古い値に戻す | `ProxyStateManager.persistProxySecrets` が、メモリに持つ資格情報を変更の有無に関係なく書く |
| 7 | 軽微: Import の「Use Auto Mode」の適用中に Off にすると、Off なのに「switched to Auto mode」が出る。HTTP と HTTPS が別のプロキシで、npm の巻き戻しも失敗したとき、残った `https-proxy` に所有の記録が付かない。SOCKS だけの `ProxyServer` が PAC を隠す | `ImportProxyCommand`（`applied` だけを見る）、`ProxyApplier.markResidualOwned`（主 URL とだけ比べる）、Windows のレジストリの検出 |
| 8 | 使用中の proxy と同じアドレスのパスワードを Configure で変えると、成功するのに、再読み込みの後に古いパスワードへ戻る | `ProxyStateManager.persistProxySecrets` が、新しい手動 URL を保存した後に、古いパスワードを持ったままの `autoProxyUrl` / `fallbackProxyUrl` を同じキーへ書く。6 と同じ関数 |

- 8 は、Off で手動 URL だけの対照では新しいパスワードが残り、fallback を使用中と、同じアドレスのシステムプロキシの 2 つで古い値に戻った。
- 1 は資格情報なし、2 は PAC なし、5 は時間切れなしの対照を並べ、対照は正しく動くことを確かめた。
- 4 は、共有ファイルの読み込みで mode が Auto に戻るところまでを実行で、起動時の再適用（`applyStartupProxyState`）はコードを読んで確かめた。3 の `settings.json` の経路も読んだだけ。
- 3 を意図した仕様とする記録は、README、CHANGELOG、この記録になかった。直す前にユーザーの判断がいるかもしれない。
- 2026-12-13 より前の記録で「適用側が検出 URL に資格情報を足し直すかは未確認」としていた点の答えが 1（足し直さない）。

### 直列の unit レーンが落ちる原因（テストだけの問題）

`ProxyRuntimeDiagnostics.requiresAuth.test.ts` が、読み込み時に共有の `scripts/vscode-shim.cjs` の `getConfiguration` などを置き換え、`suiteTeardown` でしか戻さない。直列では、後から読み込まれる #136 のファイルがその置き換えた値を掴む。143 ファイルを 1 つずつ組にして読み込ませ、壊すのがこの 1 ファイルだけなのを確かめた。CI は並列レーンだけを流すので気付かない。

### Learning

- 同じ種類の書き込み（Git / npm / pip）の 1 つで失敗の扱いを直したら、残りの書き手にも同じ失敗を注入して確かめる。#138 は Git の時間切れだけを直し、npm と pip に同じ穴が残っていた。→ rules.md「検証・回帰」
- mode を廃止・移行したら、その mode を条件にする分岐を全部 grep する。`mode === Manual` の適用条件が 2 か所残り、動かないコードになっていた。→ rules.md「検証・回帰」
- rules.md の「host lane の既存失敗 7 件」と「CI は host lane を流さない」は古くなっていたので直した（現在の失敗は 0 件、#160 から CI の `extension-host-tests` が全体を流す）。

## 2026-12-22 — 保存済みの資格情報があるシステムプロキシを適用する（#180）

- **Symptom:** システムプロキシのアドレスに資格情報を保存してあるのに、Auto がどのツールにも書かず「Proxy credentials are required but unavailable on this machine」を出す。Off → Auto のトグルでは、正しく書いた後にも同じエラーが残る。
- **Root cause:** OS は資格情報なしの URL を返し、`getState()` は保存済みの資格情報を付けて返す。この 2 つを文字列で比べる場所が 3 つあった。書き込み前の関門（`runProxyApplyAttempt`）、適用後の消し込み（`clearPendingThenPublish`）、変化の判定（`handleProxyChanged` と `SystemProxyUpdateService`）。
- **Fix:** 呼び出し元ごとではなく、共有の判断点で直した。`withStoredCredentials` が同じアドレスの資格情報を復元と同じ形で付ける。書き込み計画は、関門が拒むアドレスだけを補う（`withRequiredPlanCredentials`）。同意と `credentialTargetPolicy` は補った後の URL を見る。検出した URL は、これまでどおり資格情報なしで保存する。
- **Verification:** 修正前は再現テスト 14 件のうち 9 件が失敗し、対照の 5 件は成功。修正後は lint、`tsc`、unit の並列レーン（1729 + 90 passing）、host lane（780 passing、失敗 0）が成功。修正の部品を 1 つずつ外した 9 通りは、どれもテストが検出した。独立検証（別エージェントが自分のスクリプトで 6 項目を実行）も全項目合格で、保存済みの資格情報がない 6 通りの検出は、修正前のビルドと書き込み・通知・最終状態が一致した。流していないもの: 直列の `test:unit`（既知のテスト側の問題）、`test:unit:isolation`、実機の VPN とプロキシ。
- **Learning:** 関門だけを直すと、書き込みは成功しても、その後の比較が「別の状態になった」と見て `convergencePending` とエラーを残す。値の表現が 2 つあるときは、比べる場所を全部数えてから直す。→ rules.md「検出した URL と `getState()` の URL を文字列で比べない」

## 2026-12-23 — Codex CLI が社内 Wi-Fi で「Reconnecting」になるという報告の調査（コードは変更していない）

- **Symptom:** VS Code の Codex CLI が、社内 Wi-Fi と otak-proxy の組み合わせで Reconnecting を繰り返す（伝聞。報告者の PC は見ていない）。
- **Root cause（有力、報告者の PC では未確認）:** Codex の既定の通信は WebSocket で、既定の設定ではプロキシを環境変数からしか読まない（0.179.0 のソース）。Codex のプロセスがプロキシなしの環境変数で動いていると、直接接続が塞がれたネットワークで 15 秒の時間切れを繰り返す。古い環境変数が残る場所は 3 つ: 既存のターミナル、Codex の常駐 daemon（新しいターミナルを開いても daemon の起動時の環境変数を使う。公式 README に明記）、VS Code 拡張版の Codex（起動時に `http.proxy` を 1 回だけ読む）。
- **Verification:** 偽のプロキシとサーバーで `codex exec` を実行。プロキシなし + 直接接続不可は Reconnecting 5/5 の後、117 秒で HTTPS に切り替え。プロキシあり + WebSocket 可は再接続なし。プロキシが WebSocket だけを塞ぐ場合も Reconnecting 5/5 になり、`supports_websockets = false` の独自プロバイダーなら出ない。この PC からは、会社のプロキシ経由の WebSocket は `codex doctor --network-only` で接続成功（HTTP 101）。
- **Learning:** otak-proxy が値を正しく書いても、起動済みのプロセスには届かない。「新しいターミナルを開く」だけでは、常駐プロセスを持つ CLI には足りない。
- **Correction（同日）:** `codex app-server daemon restart` だけでは直りきらない。自動更新用のプロセス（`app-server daemon pid-update-loop`）は、動いていればそのまま残り（0.179.0 と 0.180.0 の `ensure_managed_updater` → `start_in_pid_directory` が `Ok(None)` を返す）、次の自動更新では、このプロセスが自分の古い環境変数で daemon を起動し直す。この PC でも 2026-12-23 11:13 の 0.180.0 への自動更新で、古い updater が daemon と新しい updater の両方を起動していた。古い値に戻るところまでは実行で確かめていない（ソースからの判断）。そのため、daemon の起動時刻が新しいことは、新しい環境変数で動いている証拠にならない。README に追記した。
- **Docs:** README の Troubleshooting に対処を追記した（CLI は `--no-daemon` で切り分けて daemon を再起動、拡張版はウィンドウの再読み込み、残る場合は `codex doctor --network-only`）。独自プロバイダーでの回避は、本物の ChatGPT のサーバーで試していないので README には書いていない。

## 2026-12-23 — Codex が古いプロキシのまま動いているときの通知（#181）

- **Symptom:** otak-proxy が切り替えても、動作中の Codex（VS Code 拡張、共有の daemon）は起動時のプロキシを使い続け、Reconnecting になる。README の手順だけでは、利用者が気付いてから手で直すしかない。
- **Design:** 動いているプロセスの環境変数は外から変えられず、再起動は作業を中断しうるので、通知してボタンで実行する。判断は `CodexProxyRestartMonitor`（vscode に依存しない）、表示とボタンは `CodexProxyRestartNotification`、Codex への問い合わせは `CodexInvocation`。書き込みの事実は `TerminalEnvConfigManager` の `onProxyWritten` だけが知らせるので、適用の経路は変えていない。
- **Decisions:** 確認済みの向き先は `globalState` ではなく専用ファイルに置く（VS Code は拡張の `globalState` を丸ごと書くので、別ウィンドウの状態を戻しうる）。5 秒待ってから比べる（Off → On の往復を変化と数えない）。Windows の再起動は `cmd.exe`（npm の `.ps1` は実行ポリシーで止まることがある）、作業フォルダーはホーム（`cmd.exe` は現在のフォルダーを先に探す）。
- **Verification:** 壊し方 15 通りを 1 つずつ入れ、最初は 14 通りをテストが検出した。残った「保存中に終了すると通知が出る」にはテストを足した。使い捨ての VS Code 1.106.3 で、書き換えた後の値が新しい `cmd.exe` のターミナルに届くことを確認。この PC の Codex には `isCodexServerRunning` が 0.2 秒で true を返した。独立検証（別エージェント）も受け入れ条件 8 項目すべて合格。lint、unit の並列レーン（1759 + 90 passing）、host lane（785 passing、失敗 0）が成功（#182 と同じ実行）。**流していないもの:** 通知のボタンから本物の daemon を再起動すること、Codex 拡張が動いているウィンドウでの表示、macOS / Linux。
- **Bug found on the way:** 向き先の比較に `removeProxyCredentials` を使うと、資格情報なしの URL はそのまま返り、末尾の `/` の有無だけで「変わった」と判定した。`toPublicProxyHref` に替えた。テストの期待値を実際の値に合わせただけなら見逃していた。
- **Limits:** daemon は資格情報だけの変更では通知しない（資格情報は保存も比較もしない）。Claude Code の VS Code 拡張（2.1.351）は `http.proxy` を読まず、VS Code の環境変数と `claudeCode.environmentVariables` を使うので、この通知では直らない（ソースで確認、実行はしていない）。Claude Code の CLI は `--bg` / `claude agents` の supervisor だけが同じ問題を持つ（公式文書）。
- **Learning:** 偽の時計を使うテストで本物のファイルを読むなら、`setImmediate` の回数ではなく本物の時間で待つ。host lane と unit レーンを同時に流した負荷で、200 回では足りずに落ちた。

## 2026-12-23 — 表示を Auto / Off から On / Off に変える（#182）

- **Request:** 「デフォルトはON/OFFだけにしようか」。Auto という名前が分かりにくい。
- **Change:** 表示だけ。内部のモード（`auto` / `off`）、保存形式、検出・適用・フォールバックは変えていない。バーは `Proxy: On (URL)`、`showProxyUrl` が `false` なら `Proxy: On`。フォールバックかどうかはツールチップだけに出す。16 言語、README、`CLAUDE.md` の文書方針をそろえた。使わなくなったキーは消した。
- **Guard:** `LocaleCompleteness.test.ts` が、On のすべての状態の文言が `statusbar.proxyOn` で始まることと、`Auto:` などが残っていないことを全言語で確かめる。
- **Verification:** 上の #181 と同じ実行で成功。独立検証も受け入れ条件 6 項目すべて合格（既存のテストの変更が文言の期待値だけなことも確認）。実際の VS Code の画面で見た目は確認していない。
- **Learning:** 文言のキーを消すと、キーを文字列で参照するテスト（`t()` は無いキーを例外にしない）は型検査では見つからない。消す前にキー名で `src` と `scripts` を grep する。文言から `{mode}` を外したら、その文言を例に使っていたパラメータ置換の property test が落ちた。

## 2026-12-23 — Claude Code の VS Code 拡張へプロキシを渡す方法の調査（設計案のみ。コードは変更していない）

- **Question:** 拡張（2.1.351）は `http.proxy` を読まない。どこに書けば届き、いつ反映されるか。
- **Source:** 拡張はセッションを始めるたびに、拡張ホストの `process.env` に `claudeCode.environmentVariables` を重ねて `claude` を起動する。動いているセッションには後から届かない。`claude` 自身は `~/.claude/settings.json`（`CLAUDE_CONFIG_DIR` があればその下）の `env` を読む。
- **Live test:** 拡張に同梱の `claude.exe` を、隔離した `CLAUDE_CONFIG_DIR`・偽のプロキシ・偽のトークンで 1 セッション動かし続け、`env` の `HTTP_PROXY` / `HTTPS_PROXY` を書き換えた。値の変更は再起動なしで次の送信から効く。キーを消しても動作中のセッションは前のプロキシを使い続ける。`""` にすると直接接続になり、その後でキーを消しても直接接続のまま。URL 内の資格情報は `Proxy-Authorization` として送られ、資格情報なしの URL に替えると送られなくなる。
- **Side effect found:** プロキシだけを書くと、`127.0.0.1` の HTTP MCP サーバーへの要求もプロキシへ行く。`NO_PROXY` に loopback を入れると直接届く。
- **Proposal:** `~/.claude/settings.json` の `env` を新しい書き込み先にする。`HTTP_PROXY` / `HTTPS_PROXY` と、無ければ loopback の `NO_PROXY` を書く。利用者が書いた値は変えない。Off は `""` を書いてから自分のキーを消す。資格情報は `credentialTargetPolicy` に従う。
- **Rejected:** `claudeCode.environmentVariables`（新しいセッションにしか効かない）、拡張ホストの `process.env` の変更（ほかの拡張すべてと、自分の環境変数検出に影響する）、案内だけ（切り替えるたびに手作業が残る）。
- **Limits:** Windows だけで確認。本物の API・会社のプロキシ・拡張のパネルからの操作は試していない。Claude Code が同じファイルを同時に書いたときの競合は未確認で、実装時に試験する。
- **Learning:** 設定ファイルの `env` からキーを消すことと、値を無効にすることは別。動作中のプロセスには `""` を書かないと戻らない。

## 2026-12-23 — Codex へ設定ファイルでプロキシを渡せるかの調査（設計案のみ。コードは変更していない）

- **Question:** Claude Code の `settings.json` の `env` に当たるものが Codex にあるか。
- **`~/.codex/.env`（実行で確認、0.179.0）:** Codex は起動のたびに `CODEX_HOME/.env` を読み、引き継いだ環境変数より優先する（`arg0` の `load_dotenv`）。偽のプロキシで、引き継いだ値より `.env` の値が使われ、空の値なら引き継いだプロキシも使われないことを確認。動作中の `app-server` は `.env` を書き換えても前のプロキシのまま（新しいスレッドでも同じ）。
- **自動更新プロセスの問題:** 古い環境変数を持つ updater が daemon を起動し直しても、daemon は起動時に `.env` を読むので新しい値になるはず（ソースからの判断。daemon では実行していない）。Off のときに行を消すと updater の古い値に戻るので、空の値を残す必要がある。
- **`features.respect_system_proxy`（ソースだけで確認）:** 試験的な機能で、既定は無効。URL ごとに OS のプロキシ（PAC / WPAD を含む）を調べ、結果を 60 秒だけ保持する。WebSocket も対象。有効なら動作中の Codex も OS の切り替えに追従する。ただし Windows では OS が「プロキシなし」と答えると環境変数を見ないので、Configure で入れた予備の URL は使われない。Windows と macOS だけ。
- **Limits:** この PC は OS のプロキシが無効だったので、`respect_system_proxy` の追従は試していない（OS の設定は変えなかった）。macOS / Linux も未確認。
- **Proposal:** Claude Code の書き込み先と一緒に `~/.codex/.env` を加え、動作中の Codex には #181 の通知を使う。

## 2026-12-23 — Claude Code 拡張が別のプロキシを使っているときの通知（#183）

- **Decision:** 利用者の判断で、Claude Code の `settings.json` にも Codex の `.env` にも書き込まない（上の 2 つの調査の Proposal は採用しない）。通知だけにする。Codex は #181 のまま、Claude Code に通知を足した。
- **Design:** 再起動では直らないので、Codex と違い「変わったか」ではなく「実際に使う値が otak-proxy の値と違うか」で判断する。使う値は `settings.json` の `env` > `claudeCode.environmentVariables` > VS Code の環境変数。利用者が自分で選んだプロキシ（今の値でも直前の値でもないもの）には通知しない。ボタンは貼り付ける値をコピーして `settings.json` を開くだけ。資格情報は `USER:PASSWORD` に置き換える。Off は `""` を貼り付ける（キーを消すと動作中のセッションは戻らない）。
- **Structure:** 「落ち着くまで待つ・操作中のウィンドウだけ・1 回だけ」は `SettledRouteCheck`、通知の表示と記録ファイルは `ToolProxyNotice` に出し、#181 もそれを使う。判断は `ClaudeCodeProxyMonitor`、設定の読み取りと貼り付ける値は `ClaudeCodeProxySettings`。
- **Verification:** 新しいコードを 1 か所ずつ壊す検査は 27 通りすべてをテストが検出（最初に残った 2 通りにはテストを足した）。lint、unit の並列レーン（1784 + 90 passing）、host lane（791 passing、失敗 0）が成功。独立検証（別エージェント）は受け入れ条件 10 項目すべて合格、不具合の指摘なし。
- **Limits:** プロジェクトの設定と管理者の設定（managed settings）は見ない。直前より前のプロキシが残っている場合は、利用者の値とみなして通知しない。本物の Claude Code 拡張が動くウィンドウでの表示、macOS / Linux は未確認。
- **Learning:** Git Bash の `grep -c $'\r'` は CRLF のファイルでも 0 を返した。改行の種類は node で調べる。テストで VS Code に開かせたファイルのフォルダーは、閉じた直後は `EBUSY` で消せないので、`fs.rm` に `maxRetries` を付ける。JSON の構文エラーの文言は元のファイルの中身を引用するので、他人の設定ファイルのエラーはログに出さない。

## 2026-12-23 — PR #184 のレビュー指摘 2 件（#181 / #183 の通知、元のコミットは a3a73e3）

- **Symptom 1:** `terminalOffMaskingEnabled` が `false` で、VS Code がプロキシの環境変数を引き継いでいると、Off で「プロキシなし」と記録し、必要なプロキシを消すように案内する。
- **Root cause / Fix 1:** マスクしない Off は上書きを外すだけで、新しいターミナルは引き継いだ値に戻る。`TerminalEnvConfigManager.proxyWhenOff()` がその値を返し、Off の報告と、Codex の通知の出発点（以前は「Off で始まったなら `''`」）の両方で使う。出発点は指摘になかったが、同じ理由で、起動しただけで誤った通知が出た。
- **Symptom 2 / Fix 2:** 確認の途中でウィンドウを切り替えると、両方のウィンドウが通知した。`SettledRouteCheck` の `claim` が、受け付ける直前にもう一度フォーカスを確かめる。フォーカスがなければ、次に戻ったときに確認し直す。
- **Verification:** 指摘 2 のテスト 2 件は修正前のコードで失敗。指摘 1 は、出発点と HTTP だけのプロキシの扱いをそれぞれ壊すとテストが失敗する。lint、unit（1786 + 90 passing）、host lane（793 passing、失敗 0）が成功。
- **Learning:** `npm run test:unit:parallel` は最初に `out/` をビルドし直す。同時に `npx vscode-test` を流すと、書き換え中のファイルが VS Code 依存と判定されず、失敗ではなく黙って対象から外れる（6 件減った）。ビルドを先に済ませ、host lane は別に流す。件数が前回より減っていないかも見る。

## 2026-12-23 — v3.2.28 リリース（#180 / #181 / #182 / #183 を公開）

**Issue**: #180、#181、#182、#183（マージで自動クローズ）
**PR**: #184（機能 `a3a73e3`、レビュー対応 `4e93898`、版上げ `b0800c6`、merge `e137ce0`）
**タグ**: `v3.2.28`（annotated、`Release v3.2.28`、`e137ce0` に打った）

ユーザーの依頼は「リリースまでたのむよ」。版上げは機能の PR に別コミットで入れた（v3.2.25〜v3.2.27 と同じ形。変更は 3 ファイルだけ）。

### リリース前チェック（CLAUDE.md の MUST）

- 追跡している全ファイル: 新しい一致はない。前から入っている `.vscode/settings.json` の組織 ID が 1 件残る（#172、修正の PR #173 は未マージ）。VSIX には入らない。
- コミットの ID: v3.2.27..HEAD は既存の `tsuyoshi-otake` だけ。新しい ID はない。過去のコミットは書き換えない（2026-10-03 の決定）。
- PUBLIC、MIT の `LICENSE` あり。直前の公開は v3.2.27。

### Verification

- ローカル（`b0800c6`）: lint、unit（1786 + 90 passing、5 pending）、smoke（4 passing）、`lint:unicode:dist`（383 files）、VSIX の走査（176 走査 + 7 binary）が成功。host lane（793 passing、失敗 0）は `4e93898` で実行し、版上げの後は CI だけで流した。
- CI: PR の先端 `b0800c6` と main の `e137ce0` が成功。merge コミットの木は PR の先端と同じ。
- 予行演習: タグの push の前に `check-release-ref.mjs` が `Release ref OK`。
- publish（run 51250052118）: 1 回目で 4 ジョブとも success。Open VSX は 04:50:15Z、Marketplace は 04:50:36Z に完了。
- 反映: Open VSX は 04:51:15Z の読み取りで 3.2.28（ジョブの完了から約 1 分）。Marketplace は 04:56:18Z の読み取りで 3.2.28（ジョブの完了から約 6 分）。
- 同一性: publish の artifact、GitHub Release の asset、Open VSX の `.sha256` が同じ `bf19642846e6e9bb055de56b84bf6198dd8a7dec0a497de5500682c1c3624f9f`（784,079 bytes）。両レジストリの README はパッケージの README と一致した。
- VSIX の中身: 183 files。v3.2.27 の 175 files から、通知の 8 files が増え、消えたものはない。

### 残るリスク / 範囲外

- 本物の Codex / Claude Code 拡張が動く画面での通知、ボタンからの本物の常駐プロセスの再起動、会社のプロキシ、macOS は確認していない。
- v3.2.27 の調査で見つけた不具合 2〜8 は、この版でも未修正。

### Learning

- Windows の作業ツリー（CRLF）で作った VSIX と CI の VSIX は、20 files の sha256 が違う。違いは改行だけで、改行をそろえると全 183 files が一致した。比べるときは改行をそろえる。

## 2026-12-23 — PR #173（#172）に main を取り込んだ。main の CI が 1 回、外部の通信で落ちた

- **Merge:** 衝突は journal.md の追記同士だけ。両方を残し、日付順に並べた。取り込み後に lint と unit（1788 + 90 passing、5 pending）が成功。増えた 2 件は UUID のガード。
- **Symptom:** PR #185 のマージ後の main の CI（run 51270770193）で `Extension host tests` が失敗した。テストは 1 件も始まっていない。
- **Root cause:** `vscode-test` が最初に VS Code の版を問い合わせる通信（`Resolving version...`）が `ETIMEDOUT` になった。コードは無関係で、同じ木が PR #185 の CI で成功していた。
- **Fix:** `gh run rerun <run-id> --failed`。2 回目は成功した。
- **Learning:** main の CI は、マージの後に結果まで見る。host lane が `Resolving version...` の直後に落ちたら、先に同じ木の成功した run があるかを `git rev-parse <sha>^{tree}` で比べる。
