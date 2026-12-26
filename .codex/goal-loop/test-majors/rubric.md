# #194 Mocha 12 と fast-check 5 の移行

作業場所はリポジトリのルート。最大8回。

| 条件 | Verify | Expect |
| --- | --- | --- |
| C1 依存関係 | BASE_SHA を移行前の main にして node scripts/ci/check-npm-release-age.mjs、npm ci、npm ls --all、npm audit --json | 新規版は公開後72時間以上、直接依存は Mocha 12 と fast-check 5、依存関係の不整合と監査指摘は0件 |
| C2 静的検査 | npm run compile、npm run lint、npm run lint:unicode:dist、git diff --check | 全コマンド成功 |
| C3 プロパティテスト | npm run test:pbt:replay、失敗対照の記録と再現、fc.assert と fc.sample の呼び出し箇所を確認 | 失敗と最小反例を記録・再現し、検査完了を待ち合わせる |
| C4 ローカル全テスト | npm run test:unit:parallel、npm run test:unit:isolation、npm test、node scripts/ci/check-host-lane-log.mjs、npm run test:smoke、実行後のプロセス確認 | 失敗0、必須スイート通過、残留ランナー0 |
| C5 GitHub CI | gh run view で対象コミットとジョブの結果を照合 | 依存検査、単体テストとパッケージ検査、拡張ホストの全ジョブ成功 |
| C6 総合検証 | 証跡を隔離して npm run verify:assurance | 直列単体を含む全コマンドが成功し、C2 とミューテーションが100%、対応表の整合性エラー0件 |
