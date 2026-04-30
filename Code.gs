// ============================================================
// LINE公式アカウント 垢バン監視スクリプト
// ============================================================
// トークン等の秘密情報はGASのスクリプトプロパティに保存します。
// プロジェクト設定 → スクリプトプロパティ で登録してください。
// 詳しくは README.md を参照。

// ============================================================
// 設定読み込み
// ============================================================

/**
 * スクリプトプロパティから監視対象アカウント一覧を取得する。
 * プロパティ MONITOR_ACCOUNTS にJSON文字列で格納されている前提。
 * @returns {Array<{id: string, name: string, channelAccessToken: string}>}
 */
function getMonitorAccounts() {
  const props = PropertiesService.getScriptProperties();
  const json = props.getProperty("MONITOR_ACCOUNTS");
  if (!json) {
    throw new Error(
      "監視対象が未設定です。プロジェクト設定 → スクリプトプロパティ に MONITOR_ACCOUNTS を登録してください。"
    );
  }
  return JSON.parse(json);
}

/**
 * スクリプトプロパティから通知用設定を取得する。
 * NOTIFY_USER_IDS（JSON配列）があればそちらを優先。
 * なければ NOTIFY_USER_ID（単体）を使う（後方互換）。
 * @returns {{channelAccessToken: string, userIds: string[]}}
 */
function getNotifyConfig() {
  const props = PropertiesService.getScriptProperties();
  const token = props.getProperty("NOTIFY_CHANNEL_ACCESS_TOKEN");
  const userIdsJson = props.getProperty("NOTIFY_USER_IDS");
  const singleUserId = props.getProperty("NOTIFY_USER_ID");

  if (!token) {
    throw new Error(
      "通知用設定が未設定です。プロジェクト設定 → スクリプトプロパティ に NOTIFY_CHANNEL_ACCESS_TOKEN を登録してください。"
    );
  }

  var userIds;
  if (userIdsJson) {
    userIds = JSON.parse(userIdsJson);
    if (!Array.isArray(userIds) || userIds.length === 0) {
      throw new Error(
        "NOTIFY_USER_IDS が空または不正です。1人以上のユーザーIDを含むJSON配列を設定してください。"
      );
    }
    userIds = userIds.map(function(id) {
      return typeof id === "string" ? id.trim() : "";
    });
    var invalid = userIds.filter(function(id) { return id.charAt(0) !== "U"; });
    if (invalid.length > 0) {
      throw new Error(
        "NOTIFY_USER_IDS に不正なIDがあります: " + invalid.join(", ") + " （Uから始まるIDを設定してください）"
      );
    }
  } else if (singleUserId) {
    var trimmed = singleUserId.trim();
    if (trimmed.charAt(0) !== "U") {
      throw new Error(
        "NOTIFY_USER_ID が不正です: " + trimmed + " （Uから始まるIDを設定してください）"
      );
    }
    userIds = [trimmed];
  } else {
    throw new Error(
      "通知先が未設定です。プロジェクト設定 → スクリプトプロパティ に NOTIFY_USER_IDS または NOTIFY_USER_ID を登録してください。"
    );
  }

  return { channelAccessToken: token, userIds: userIds };
}

// ============================================================
// メイン関数
// ============================================================

/** suspected を banned と判定するまでの連続検知回数 */
var SUSPECTED_THRESHOLD = 2;

/**
 * 全監視対象アカウントのステータスをチェックし、状態変化があれば通知する。
 * トリガーから15分ごとに呼び出される。
 */
function checkAllAccounts() {
  const props = PropertiesService.getScriptProperties();
  const accounts = getMonitorAccounts();
  const notifyConfig = getNotifyConfig();

  for (const account of accounts) {
    const statusKey = "status_" + account.id;
    const failKey = "failcount_" + account.id;
    const prevStatus = props.getProperty(statusKey); // "ok" | "banned" | null（初回）
    const rawFail = parseInt(props.getProperty(failKey) || "0", 10);
    const failCount = isFinite(rawFail) ? rawFail : 0;

    const result = checkAccountStatus(account);
    var currentStatus = classifyStatus(result);

    Logger.log(account.name + " [" + account.id + "] => HTTP " + result.statusCode + " / " + currentStatus);

    if (currentStatus === "temporary") {
      // 一時的なエラー（429, 5xx, ネットワーク障害等）は状態を変更しない
      // 連続性も切れるためカウンタをリセット
      props.setProperty(failKey, "0");
      Logger.log(account.name + ": 一時エラーのため状態維持・カウンタリセット（前回: " + (prevStatus || "なし") + "）");
      continue;
    }

    // suspected（404等）は連続カウンタで判定
    if (currentStatus === "suspected") {
      var newCount = failCount + 1;
      props.setProperty(failKey, String(newCount));
      Logger.log(account.name + ": BAN疑い " + newCount + "/" + SUSPECTED_THRESHOLD + "回（HTTP " + result.statusCode + "）");

      if (newCount >= SUSPECTED_THRESHOLD) {
        // 閾値に達したらBANとして扱う
        currentStatus = "banned";
        Logger.log(account.name + ": " + SUSPECTED_THRESHOLD + "回連続でBAN疑いのためBAN確定");
      } else {
        continue;
      }
    }

    if (currentStatus === "banned" && prevStatus !== "banned") {
      // 新たに垢バン検知（初回 or ok→banned）
      var isSuspected = classifyStatus(result) === "suspected";
      const sent = sendBanNotification(account, result, notifyConfig, isSuspected);
      if (sent) {
        props.setProperty(statusKey, "banned");
        props.setProperty(failKey, "0");
      } else {
        // 通知失敗時はfailcountを維持し、次回即座に再通知を試みる
        Logger.log(account.name + ": 通知送信失敗のため状態・カウンタ未更新");
      }
    } else if (currentStatus === "ok" && prevStatus === "banned") {
      // 復旧検知（banned→ok）
      const sent = sendRecoveryNotification(account, notifyConfig);
      if (sent) {
        props.setProperty(statusKey, "ok");
        props.setProperty(failKey, "0");
      } else {
        Logger.log(account.name + ": 通知送信失敗のため状態未更新");
      }
    } else {
      // 状態変化なし
      props.setProperty(statusKey, currentStatus);
      props.setProperty(failKey, "0");
    }
  }
}

/**
 * HTTPレスポンスから監視状態を分類する。
 * @param {Object} result - checkAccountStatus の戻り値
 * @returns {"ok" | "banned" | "temporary" | "suspected"}
 */
function classifyStatus(result) {
  if (result.statusCode === 200) {
    return "ok";
  }
  if (result.statusCode === 401 || result.statusCode === 403) {
    return "banned";
  }
  // 0（ネットワーク障害）、429（レート制限）、5xx（サーバー障害）は一時エラー
  if (result.statusCode === 0 || result.statusCode === 429 || result.statusCode >= 500) {
    return "temporary";
  }
  // 404（契約解除でアカウント消滅）等、その他の非200レスポンスはBAN疑い
  return "suspected";
}

// ============================================================
// ヘルスチェック
// ============================================================

/**
 * LINE Messaging API の GET /v2/bot/info を叩いてアカウントの生存を確認する。
 * @param {Object} account - { id, name, channelAccessToken }
 * @returns {{ statusCode: number, body: string, error?: string }}
 */
function checkAccountStatus(account) {
  try {
    const response = UrlFetchApp.fetch("https://api.line.me/v2/bot/info", {
      method: "get",
      headers: {
        "Authorization": "Bearer " + account.channelAccessToken,
      },
      muteHttpExceptions: true,
    });

    return {
      statusCode: response.getResponseCode(),
      body: response.getContentText(),
    };
  } catch (e) {
    Logger.log("fetch例外: " + account.name + " / " + e.message);
    return {
      statusCode: 0,
      body: "",
      error: e.message,
    };
  }
}

// ============================================================
// 通知関数
// ============================================================

/**
 * 垢バン検知通知を送信する。
 * @param {Object} account - 監視対象アカウント
 * @param {Object} result - checkAccountStatus の戻り値
 * @param {Object} notifyConfig - 通知設定
 * @param {boolean} [isSuspected] - suspected経由（連続エラー）での検知かどうか
 * @returns {boolean} 送信成功ならtrue
 */
function sendBanNotification(account, result, notifyConfig, isSuspected) {
  const now = Utilities.formatDate(new Date(), "Asia/Tokyo", "yyyy/MM/dd HH:mm:ss");
  const detail = result.error ? result.error : "HTTP " + result.statusCode;
  const detection = isSuspected ? "連続エラー検知（契約解除の可能性）" : "即時検知";

  const text =
    "⚠️ 垢バン検知\n" +
    "━━━━━━━━━━━━━━\n" +
    "アカウント名: " + account.name + "\n" +
    "検知日時: " + now + "\n" +
    "ステータス: " + detail + "\n" +
    "検知方法: " + detection + "\n" +
    "━━━━━━━━━━━━━━\n" +
    "対応を確認してください。";

  const sent = pushMessage(text, notifyConfig);
  if (sent) {
    Logger.log("垢バン通知送信: " + account.name + " (" + detection + ")");
  }
  return sent;
}

/**
 * 復旧検知通知を送信する。
 * @returns {boolean} 送信成功ならtrue
 */
function sendRecoveryNotification(account, notifyConfig) {
  const now = Utilities.formatDate(new Date(), "Asia/Tokyo", "yyyy/MM/dd HH:mm:ss");

  const text =
    "✅ 復旧検知\n" +
    "━━━━━━━━━━━━━━\n" +
    "アカウント名: " + account.name + "\n" +
    "復旧日時: " + now + "\n" +
    "━━━━━━━━━━━━━━\n" +
    "アカウントが復旧しました。";

  const sent = pushMessage(text, notifyConfig);
  if (sent) {
    Logger.log("復旧通知送信: " + account.name);
  }
  return sent;
}

/**
 * 通知用アカウントのMessaging APIで全通知先にPush Messageを送信する。
 * @param {string} text - 送信するメッセージ
 * @param {Object} notifyConfig - { channelAccessToken, userIds }
 * @returns {boolean} 全員に送信成功ならtrue（1人でも失敗したらfalse）
 */
function pushMessage(text, notifyConfig) {
  var allSuccess = true;

  for (var i = 0; i < notifyConfig.userIds.length; i++) {
    var userId = notifyConfig.userIds[i];
    try {
      var payload = {
        to: userId,
        messages: [
          {
            type: "text",
            text: text,
          },
        ],
      };

      var response = UrlFetchApp.fetch("https://api.line.me/v2/bot/message/push", {
        method: "post",
        headers: {
          "Content-Type": "application/json",
          "Authorization": "Bearer " + notifyConfig.channelAccessToken,
        },
        payload: JSON.stringify(payload),
        muteHttpExceptions: true,
      });

      var code = response.getResponseCode();
      if (code !== 200) {
        Logger.log("Push Message失敗 (" + userId.substring(0, 5) + "...): HTTP " + code + " / " + response.getContentText());
        allSuccess = false;
      }
    } catch (e) {
      Logger.log("Push Message送信エラー (" + userId.substring(0, 5) + "...): " + e.message);
      allSuccess = false;
    }
  }

  return allSuccess;
}

// ============================================================
// セットアップ・ユーティリティ
// ============================================================

/**
 * 設定の確認。スクリプトプロパティが正しく登録されているか検証する。
 */
function verifyConfig() {
  Logger.log("=== 設定確認 ===");

  try {
    const accounts = getMonitorAccounts();
    Logger.log("監視対象: " + accounts.length + "件");
    for (const a of accounts) {
      Logger.log("  - " + a.name + " [" + a.id + "] トークン: " + (a.channelAccessToken ? "設定済み" : "未設定"));
    }
  } catch (e) {
    Logger.log("エラー: " + e.message);
  }

  try {
    const notify = getNotifyConfig();
    Logger.log("通知用トークン: 設定済み");
    Logger.log("通知先: " + notify.userIds.length + "人");
    for (var i = 0; i < notify.userIds.length; i++) {
      Logger.log("  - " + notify.userIds[i].substring(0, 5) + "...");
    }
  } catch (e) {
    Logger.log("エラー: " + e.message);
  }

  Logger.log("=== 確認完了 ===");
}

/**
 * 15分間隔のトリガーを設定する。
 * 既存の checkAllAccounts トリガーを削除してから再作成する。
 */
function setupTrigger() {
  const triggers = ScriptApp.getProjectTriggers();
  for (const trigger of triggers) {
    if (trigger.getHandlerFunction() === "checkAllAccounts") {
      ScriptApp.deleteTrigger(trigger);
    }
  }

  ScriptApp.newTrigger("checkAllAccounts")
    .timeBased()
    .everyMinutes(15)
    .create();

  Logger.log("15分間隔のトリガーを設定しました。");
}

/**
 * テスト実行。各アカウントのステータスを確認し、テスト通知を送信する。
 */
function testCheck() {
  const accounts = getMonitorAccounts();
  const notifyConfig = getNotifyConfig();

  Logger.log("=== テスト実行開始 ===");

  for (const account of accounts) {
    const result = checkAccountStatus(account);
    const status = classifyStatus(result);
    Logger.log(
      account.name + " [" + account.id + "]: HTTP " + result.statusCode +
      " / " + status +
      (result.error ? " / エラー: " + result.error : "")
    );
  }

  const now = Utilities.formatDate(new Date(), "Asia/Tokyo", "yyyy/MM/dd HH:mm:ss");
  const sent = pushMessage(
    "🔔 テスト通知\n" +
    "━━━━━━━━━━━━━━\n" +
    "垢バン監視システムのテスト通知です。\n" +
    "送信日時: " + now + "\n" +
    "━━━━━━━━━━━━━━\n" +
    "この通知が届いていれば正常です。",
    notifyConfig
  );

  if (sent) {
    Logger.log("テスト通知を送信しました。");
  } else {
    Logger.log("テスト通知の送信に失敗しました。設定を確認してください。");
  }

  Logger.log("=== テスト実行完了 ===");
}

/**
 * 監視状態を全削除する（デバッグ用）。
 * スクリプトプロパティに保存された設定（トークン等）は削除されません。
 */
function resetStatus() {
  const props = PropertiesService.getScriptProperties();
  const accounts = getMonitorAccounts();

  for (const account of accounts) {
    props.deleteProperty("status_" + account.id);
    props.deleteProperty("failcount_" + account.id);
  }

  Logger.log("全監視ステータスとエラーカウンタを削除しました。");
}
