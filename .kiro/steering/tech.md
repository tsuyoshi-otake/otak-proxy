# 技術スタック

## アーキテクチャ

VSCode Extension API を使用したデスクトップ拡張機能。
モジュラー設計で、各機能を独立したマネージャークラスに分離。
依存性注入パターンで疎結合を実現。

## コア技術

- **言語**: TypeScript 5.9（Node20 モジュール解決、出力は CommonJS / ES2022）
- **フレームワーク**: VSCode Extension API
- **ランタイム**: Node.js (VSCode 組み込み)
- **対象環境**: VSCode 1.9.0+

## 主要ライブラリ

開発依存のみ(本番依存なし):
- **テスト**: Mocha 12（Node 単体）、@vscode/test-cli の Mocha 11（拡張ホスト）、@vscode/test-electron、Sinon
- **プロパティベーステスト**: fast-check 5（同期の述語でも検査結果を await する）
- **静的解析**: ESLint, typescript-eslint

## 開発標準

### 型安全性

```typescript
// tsconfig.json: strict: true
// 明示的な型定義を使用
interface OperationResult {
    success: boolean;
    error?: string;
    errorType?: 'NOT_INSTALLED' | 'NO_PERMISSION' | 'TIMEOUT' | 'UNKNOWN';
}
```

### コード品質

- ESLint による静的解析
- TypeScript strict モード有効
- `any` 型の使用を最小限に

### テスト

- 単体テスト: 各モジュールに対応するテストファイル
- プロパティベーステスト: `.property.test.ts` サフィックス
- 統合テスト: `.integration.test.ts` サフィックス
- クロスプラットフォームテスト: `.crossplatform.test.ts` サフィックス

## 開発環境

### 必須ツール

- Node.js 22.13 以上の 22 系、または 24 以降（CI は 22 系。VSIX の作成と公開に必要）
- npm 11.16 以降を推奨（`.npmrc` の `min-release-age=3` は日単位）
- Git
- VSCode (デバッグ用)

### npm 依存の更新

- 直接・間接依存とも公開から72時間以上たった版を使う。CI はインストール前に `scripts/ci/check-npm-release-age.mjs` で比較元から追加された版の公開日時・配布元・整合性を確認する。Dependabot のセキュリティ更新も対象。ローカルでは `BASE_SHA` に比較元コミットの完全な SHA を設定して同じスクリプトを実行できる。
- `npm audit --audit-level=high` は開発依存を含めて High 以上で失敗する。更新時は `npm ci`、`npm ls --all`、両テスト系統と VSIX 作成を検証する。`glob` と `minimatch` はテスト・パッケージ作成ツールの要求範囲が修正版に届かないため、該当範囲だけを上書きしている。親の更新時に上書きの要否を再確認する。

### 公開前の CI 確認

公開対象のタグが指すコミットについて、`scripts/release/check-release-ci.mjs` が同じリポジトリの main への push に対する `ci.yml` の最新実行を調べる。成功を確認できない場合はパッケージ作成前に停止する。CI が進行中だった場合は、完了して成功したあとに公開ワークフローを再実行する。

### 共通コマンド

```bash
# 開発
npm run watch

# ビルド
npm run compile

# テスト
npm run test

# Lint
npm run lint

# 実プロキシテスト
npm run test:real-proxy
```

## 主要技術決定

### セキュアなコマンド実行

シェルインジェクション防止のため、`exec()` ではなく `execFile()` を使用:

```typescript
// Good: execFile は引数を個別に渡すため安全
await execFileAsync('git', ['config', '--global', 'http.proxy', url]);

// Bad: exec はシェル解釈されるため危険
// await exec(`git config --global http.proxy ${url}`);
```

### シングルトンパターン

I18nManager はシングルトンとして実装し、アプリケーション全体で一貫したロケールを保持:

```typescript
const i18n = I18nManager.getInstance();
```

### 状態管理

VSCode の globalState API を使用して拡張機能の状態を永続化:

```typescript
await context.globalState.update('proxyState', state);
```

---
_標準とパターンを文書化。依存関係の網羅的リストは避ける_
