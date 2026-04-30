# LINE公式アカウント 垢バン監視システム

## 概要
LINE公式アカウントが垢バン（利用停止）された際に、別のLINE公式アカウント経由で通知を受け取るシステム。Google Apps Scriptで動作し、15分間隔で死活監視を行う。

## ファイル構成
- `Code.gs` - GASメインスクリプト。監視ロジック、通知送信、トリガー設定を含む
- `README.md` - セットアップ手順書（日本語・初心者向け）

## 技術仕様
- 実行環境: Google Apps Script（V8ランタイム）
- ヘルスチェック: LINE Messaging API `GET /v2/bot/info`
- 通知: LINE Messaging API `POST /v2/bot/message/push`
- 設定: GASスクリプトプロパティ（コードにトークンを書かない）
- 状態管理: `PropertiesService.getScriptProperties()`
- 監視間隔: 15分（GAS時間ベーストリガー）
- 状態分類: ok（200）/ banned（401/403）/ temporary（その他）— temporaryでは状態変更しない
- 通知保証: pushMessage失敗時は状態を更新せず、次回実行で再送を試みる

## 主要関数
- `verifyConfig()` - 設定確認（スクリプトプロパティの検証）
- `checkAllAccounts()` - メイン監視関数（トリガーから呼び出し）
- `checkAccountStatus(account)` - 個別アカウントのヘルスチェック
- `classifyStatus(result)` - HTTPレスポンスから状態を分類（ok/banned/temporary）
- `sendBanNotification(account, result, notifyConfig)` - 垢バン通知送信
- `sendRecoveryNotification(account, notifyConfig)` - 復旧通知送信
- `pushMessage(text, notifyConfig)` - LINE Push Message送信（成否を返す）
- `setupTrigger()` - 15分間隔トリガー設定
- `testCheck()` - テスト実行
- `resetStatus()` - 監視状態リセット（設定は保持）
