# 信頼する差出人の仕組み — 設計

## 目的

- ユーザーが「迷惑メールではない」にした送信先からのメールを、以後は迷惑メール判定しない。
- ただし、同じ送信先を装ったなりすましメールは信頼しない。認証で区別する。

## Step 0: 前提の確認（実装の前に必ず行う）

この設計は、受信メールに認証結果が残っていることを前提にする。

- Cloudflare Email Routing が転送するメールに `Authentication-Results` ヘッダが付いているか、実際の生メールを1通見て確認する。
- 確認方法: R2 から最近の生メール（`.eml`）を1通ダウンロードし、ヘッダに `Authentication-Results` があるか見る。バックアップの S3 鍵（`ops/r2-backup-keys.json`）か `wrangler r2 object get` を使う。
- ヘッダが無ければ、この設計の認証部分は使えない。代替案（認証の取得方法を別に考える、または認証なしの信頼に留める）を検討し直す。確認が取れるまで実装に進まない。

## データモデル

### 新テーブル `trusted_senders`（マイグレーション 0022）

```sql
CREATE TABLE trusted_senders (
  mailbox_id TEXT NOT NULL,
  sender_address TEXT NOT NULL
    CHECK (length(sender_address) BETWEEN 3 AND 320),
  source TEXT NOT NULL DEFAULT 'manual-unmark'
    CHECK (source IN ('manual-unmark')),
  created_at INTEGER NOT NULL
    CHECK (created_at > 0),
  PRIMARY KEY (mailbox_id, sender_address),
  FOREIGN KEY (mailbox_id) REFERENCES mailboxes(id) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;
```

- 信頼はメールボックス単位、送信先アドレス単位。ドメイン単位にはしない（範囲が広すぎる）。
- `sender_address` は小文字化して保存する。
- 空のテーブルへの `CREATE TABLE` は D1 書き込み行数をほぼ消費しない。0018 のような既存行へのインデックス作成とは違う。

### `messages` への認証結果の追加（同じマイグレーション 0022）

```sql
ALTER TABLE messages ADD COLUMN auth_pass INTEGER
  CHECK (auth_pass IS NULL OR auth_pass IN (0, 1));
```

- `auth_pass`: 送信元ドメインの認証に通ったか。`1` は認証済み、`0` は認証に落ちた、`NULL` は不明（この機能より前に保存されたメール、またはヘッダが無かった場合）。
- `ALTER TABLE ADD COLUMN` はスキーマ変更のみで既存行を書き換えないので、D1 書き込み行数を消費しない。
- 必要なら `auth_spf` / `auth_dkim` / `auth_dmarc` を TEXT で別に残すこともできる（デバッグ用）。まずは `auth_pass` だけでも動く。

## 認証結果の取得（受信時）

- ジョブズワーカーでメールをパースする際、PostalMime は `email.headers`（`{key, value}` の配列）を返す。ここから `key === 'authentication-results'` のヘッダを読む。
- パーサーは次を抽出する。
  - `spf=pass` / `spf=fail` と、そのドメイン（`smtp.mailfrom=`）。
  - `dkim=pass` / `dkim=fail` と、そのドメイン（`header.d=`）。
  - `dmarc=pass` / `dmarc=fail`（参考用。判定には使わない）。
- `authPass` の判定。
  - `authPass = (SPF が pass かつ SPF ドメイン == From ドメイン) OR (DKIM が pass かつ DKIM d= ドメイン == From ドメイン)`。
  - DMARC のアライメントは、まずは完全一致で判定する。サブドメイン（例: `mail.bizocean.jp` から来た `bizocean.jp` のメール）は、必要なら組織ドメインでの一致に広げる。初期版では完全一致のみとし、実メールで困る場合に広げる。
- `messages` の INSERT 時に `auth_pass` を一緒に保存する。既存の INSERT に1カラム足すだけなので、追加の書き込み行数はなし。
- ヘッダが無い場合: `auth_pass = NULL`（不明）として保存する。信頼判定では「認証なし」として扱い、モデルに回す。

## 信頼の記録（「迷惑メールではない」のフック）

- ユーザーが「迷惑メールではない」にしたとき（`is_spam=false` の PATCH、単体・一括とも）、そのメールの送信先アドレスを `trusted_senders` に追加する（`INSERT OR IGNORE`）。
- フック場所: `updateWebMessageFlags` / `bulkUpdateWebMessageFlags` の中で、メッセージの送信先を SELECT してから INSERT する。または Web API 層でメッセージを読み込む際に記録する。`is_spam=false` の場合のみ記録し、`is_spam=true`（迷惑メールにする）の場合は記録しない。
- 信頼を記録するのに、そのメール自体の認証は問わない。信頼が効くのは「将来のメールが認証に通った場合」だけだから、過去に偽装メールを「迷惑メールではない」にしてしまっても、将来の偽装メールは認証に落ちて信頼されない。
- 解除: 信頼した送信先を一覧・削除できる UI を用意する（設定画面）。誤って信頼した場合の取り消し手段。

## 分類時の判定

`applySpamClassificationSafely` の順序を次にする。

1. `isKnownSender`（既存）→ 迷惑メールではない（理由 `known-sender`）。
2. `isTrustedSender`（新規）→ 送信先が `trusted_senders` にあり、かつ `auth_pass = 1` なら、迷惑メールではない（理由 `trusted-sender`、スコア 0）。モデルを呼ばない。
3. それ以外 → モデルで判定（既存通り）。

- `auth_pass` が `NULL`（不明）の場合は信頼しない（モデルに回す）。安全側に倒す。
- バックフィルも同じ判定を使う。`findUnclassifiedInbound` が `auth_pass` も SELECT するようにする。古いメール（`auth_pass` が `NULL`）はモデルで判定される（従来通り）。

## D1 コスト

- 信頼判定: `(mailbox_id, sender_address)` の主キーによる単一行検索で、1 行程度の読み取り。既存の差出人チェック（約 2,500 行/回）よりずっと安い。
- 信頼の記録: unmark 時に 1 INSERT。ユーザー操作時のみで、頻度は低い。
- マイグレーション: 空テーブルへの `CREATE TABLE` と `ALTER TABLE ADD COLUMN` は書き込み行数をほぼ消費しない。

## UI

- 迷惑メールフォルダの詳細画面で、判定理由（`trusted-sender` など）を表示できるようにする。`spam_reason` を使う。現状 UI はスコア・理由を表示していないので、表示するなら追加する。
- 信頼する差出人の一覧・削除画面（設定）。初期版では一覧・削除のみ。

## 実装ステップ

1. Step 0: `Authentication-Results` ヘッダの有無を確認（生メールを1通見る）。
2. マイグレーション 0022: `trusted_senders` テーブル + `messages.auth_pass` カラム。
3. 認証パーサー + 受信時の保存。
4. 信頼判定（`isTrustedSender`）+ 分類フローへの組み込み。
5. unmark 時の信頼記録。
6. 信頼リストの管理 UI（一覧・削除）。
7. テスト（単体 + ステージングで bizocean の実メールを使って確認）。

## 決めておくこと / リスク

- `Authentication-Results` ヘッダが無い場合の代替案（Step 0 の結果次第）。
- サブドメインの扱い（`mail.bizocean.jp` から来た場合、`bizocean.jp` と同一とみなすか）。
- 信頼の有効期限を設けるか。今は無期限。知ってる差出人は 90 日窓があるが、信頼リストはユーザーの明示的な意思なので無期限が自然。
- 既存の `isKnownSender` に認証を入れるか。今回は対象外。信頼リストだけに認証を要求する。
