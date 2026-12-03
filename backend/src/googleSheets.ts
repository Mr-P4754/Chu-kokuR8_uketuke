import {
  EnvironmentVariables,
  Participant,
  UpdateStatusRequest,
  WalkinRegistrationRequest,
  FormOptionsData,
  PublicSettingsData,
} from './types';

/**
 * トークンキャッシュ用インターフェース
 */
interface CachedToken {
  accessToken: string;
  expiresAt: number; // エポックミリ秒
}

// メモリ内のアクセストークンキャッシュ
let memoryCachedToken: CachedToken | null = null;

/**
 * 日本時間（JST）の日時文字列（YYYY-MM-DD HH:mm:ss）を生成
 */
export function getJstTimestamp(): string {
  const formatter = new Intl.DateTimeFormat('ja-JP', {
    timeZone: 'Asia/Tokyo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  // yyyy/MM/dd HH:mm:ss を yyyy-MM-dd HH:mm:ss に整形
  return formatter.format(new Date()).replace(/\//g, '-');
}

/**
 * 文字列をBase64URLエンコード
 */
function base64UrlEncode(input: string | Uint8Array): string {
  let binaryString = '';
  if (typeof input === 'string') {
    const utf8Bytes = new TextEncoder().encode(input);
    for (let index = 0; index < utf8Bytes.length; index++) {
      binaryString += String.fromCharCode(utf8Bytes[index]);
    }
  } else {
    for (let index = 0; index < input.length; index++) {
      binaryString += String.fromCharCode(input[index]);
    }
  }
  return btoa(binaryString)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/**
 * PEM形式の秘密鍵をバイナリ（ArrayBuffer）にデコード
 */
function pemToArrayBuffer(pemKey: string): ArrayBuffer {
  const cleanedKey = pemKey
    .replace(/-----BEGIN PRIVATE KEY-----/g, '')
    .replace(/-----END PRIVATE KEY-----/g, '')
    .replace(/\r?\n|\r/g, '')
    .replace(/\\n/g, '')
    .trim();

  const binaryString = atob(cleanedKey);
  const bytes = new Uint8Array(binaryString.length);
  for (let index = 0; index < binaryString.length; index++) {
    bytes[index] = binaryString.charCodeAt(index);
  }
  return bytes.buffer;
}

/**
 * Web Crypto APIを用いてGoogle OAuth2アクセストークンを取得
 */
async function getGoogleAccessToken(
  clientEmail: string,
  privateKeyPem: string
): Promise<string> {
  const nowInSeconds = Math.floor(Date.now() / 1000);

  // キャッシュが有効な場合は再利用（有効期限の60秒前まで有効）
  if (memoryCachedToken && memoryCachedToken.expiresAt > Date.now() + 60000) {
    return memoryCachedToken.accessToken;
  }

  // 1. JWTヘッダーとペイロードの作成
  const header = {
    alg: 'RS256',
    typ: 'JWT',
  };

  const payload = {
    iss: clientEmail,
    scope: 'https://www.googleapis.com/auth/spreadsheets',
    aud: 'https://oauth2.googleapis.com/token',
    exp: nowInSeconds + 3600, // 1時間有効
    iat: nowInSeconds,
  };

  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  const encodedPayload = base64UrlEncode(JSON.stringify(payload));
  const unsignedToken = `${encodedHeader}.${encodedPayload}`;

  // 2. RS256秘密鍵のインポートと署名
  const keyBuffer = pemToArrayBuffer(privateKeyPem);
  const cryptoKey = await crypto.subtle.importKey(
    'pkcs8',
    keyBuffer,
    {
      name: 'RSASSA-PKCS1-v1_5',
      hash: 'SHA-256',
    },
    false,
    ['sign']
  );

  const signatureBuffer = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    cryptoKey,
    new TextEncoder().encode(unsignedToken)
  );

  const encodedSignature = base64UrlEncode(new Uint8Array(signatureBuffer));
  const signedJwt = `${unsignedToken}.${encodedSignature}`;

  // 3. Google OAuth2トークンエンドポイントへのリクエスト
  const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: signedJwt,
    }).toString(),
  });

  if (!tokenResponse.ok) {
    const errorBody = await tokenResponse.text();
    throw new Error(`Google認証トークンの取得に失敗しました: ${tokenResponse.status} ${errorBody}`);
  }

  const tokenData = (await tokenResponse.json()) as { access_token: string; expires_in: number };
  memoryCachedToken = {
    accessToken: tokenData.access_token,
    expiresAt: Date.now() + tokenData.expires_in * 1000,
  };

  return tokenData.access_token;
}

/**
 * 指数バックオフを用いたFetchリトライラッパー関数
 * 429 (Rate Limit) や 500, 503 等のエラー発生時に自動再試行を実施
 */
async function fetchWithExponentialBackoff(
  url: string,
  options: RequestInit,
  maxRetries = 4,
  initialDelayMs = 500
): Promise<Response> {
  let attempt = 0;
  let currentDelay = initialDelayMs;

  while (true) {
    try {
      const response = await fetch(url, options);

      // 成功時またはクライアント起因の4xxエラー（429除く）はそのまま返却
      if (response.ok || (response.status < 500 && response.status !== 429)) {
        return response;
      }

      // レートリミット (429) またはサーバーエラー (5xx) の場合はリトライ判定
      if (attempt >= maxRetries) {
        return response;
      }

      // Retry-Afterヘッダーが存在する場合はその待機時間を優先
      const retryAfterHeader = response.headers.get('Retry-After');
      let waitMs = currentDelay + Math.random() * 200; // ジッターを付加
      if (retryAfterHeader) {
        const retryAfterSeconds = parseInt(retryAfterHeader, 10);
        if (!isNaN(retryAfterSeconds)) {
          waitMs = retryAfterSeconds * 1000;
        }
      }

      console.warn(`[Google Sheets API] ステータス ${response.status} を検知。リトライ試行 ${attempt + 1}/${maxRetries} (${Math.round(waitMs)}ms後)...`);
      await new Promise((resolve) => setTimeout(resolve, waitMs));

      attempt++;
      currentDelay *= 2; // 指数関数的に待機時間を増加
    } catch (error) {
      if (attempt >= maxRetries) {
        throw error;
      }
      const waitMs = currentDelay + Math.random() * 200;
      console.warn(`[Google Sheets API] 通信例外を検知: ${error}。リトライ試行 ${attempt + 1}/${maxRetries} (${Math.round(waitMs)}ms後)...`);
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      attempt++;
      currentDelay *= 2;
    }
  }
}

/**
 * スプレッドシートIDをサニタイズ（URLが渡された場合でもID部分を抽出）
 */
function extractSpreadsheetId(input: string): string {
  if (!input) return '';
  const trimmed = input.trim();
  const match = trimmed.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  if (match && match[1]) {
    return match[1];
  }
  return trimmed;
}

/**
 * Googleスプレッドシートから全参加者情報を取得（空行・チェックボックスのみの行は除外）
 */
export async function fetchAllParticipants(env: EnvironmentVariables): Promise<Participant[]> {
  const token = await getGoogleAccessToken(
    env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
    env.GOOGLE_PRIVATE_KEY
  );

  const sheetName = env.GOOGLE_SHEET_NAME || '参加者情報一覧';
  const spreadsheetId = extractSpreadsheetId(env.GOOGLE_SPREADSHEET_ID);
  const range = encodeURIComponent(`'${sheetName}'!A2:AA`); // ヘッダー行を除く全27列（A〜AA）

  const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${range}?valueRenderOption=FORMATTED_VALUE`;

  const response = await fetchWithExponentialBackoff(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });

  if (!response.ok) {
    const errorBody = await response.text();
    throw new Error(`スプレッドシートの取得に失敗しました (${response.status}): ${errorBody}`);
  }

  const result = (await response.json()) as { values?: (string | boolean)[][] };
  const rows = result.values || [];

  return rows
    .map((row, index) => {
      const rowIndex = index + 2; // スプレッドシートの行番号（2行目スタート）
      const parseBoolean = (value: unknown): boolean => {
        if (typeof value === 'boolean') return value;
        if (typeof value === 'string') {
          const normalized = value.trim().toUpperCase();
          return normalized === 'TRUE' || normalized === '1' || normalized === 'はい' || normalized === '済';
        }
        return false;
      };

      const bentoConfirmed = parseBoolean(row[22]); // [23] W列: 弁当券引換確認
      const feeConfirmed = parseBoolean(row[23]); // [24] X列: 参加費支払確認（当日受領）
      const bentoDelivered = parseBoolean(row[24]); // [25] Y列: 弁当引換（実物）
      const cloakUsed = parseBoolean(row[25]); // [26] Z列: クローク利用
      const cloakNumber = String(row[26] || '').trim(); // [27] AA列: クローク預かり番号

      return {
        id: String(row[0] || '').trim(),
        organization: String(row[1] || '').trim(),
        lastName: String(row[2] || '').trim(),
        firstName: String(row[3] || '').trim(),
        lastNameKana: String(row[4] || '').trim(),
        firstNameKana: String(row[5] || '').trim(),
        phone1: String(row[6] || '').trim(),
        phone2: String(row[7] || '').trim(),
        phone3: String(row[8] || '').trim(),
        email: String(row[9] || '').trim(),
        position: String(row[10] || '').trim(),
        transportation: String(row[11] || '').trim(),
        desiredGrade: String(row[12] || '').trim(),
        subcommittee1: String(row[13] || '').trim(),
        subcommittee2: String(row[14] || '').trim(),
        notes: String(row[15] || '').trim(),
        location: String(row[16] || '').trim(),
        checkedIn: parseBoolean(row[17]), // [18] R列: 受付状況
        bentoOrdered: parseBoolean(row[18]), // [19] S列: 弁当事前注文有無
        feePaid: parseBoolean(row[19]), // [20] T列: 参加費事前支払（変更不可）
        isWalkin: parseBoolean(row[20]), // [21] U列: 当日受付
        updatedAt: String(row[21] || '').trim(), // [22] V列: 最終更新日時
        bentoConfirmed, // [23] W列: 弁当券引換確認
        bentoExchanged: bentoConfirmed, // 互換用プロパティ
        feeConfirmed, // [24] X列: 参加費支払確認
        bentoDelivered, // [25] Y列: 弁当引換（実物）
        cloakUsed, // [26] Z列: クローク利用
        cloakNumber, // [27] AA列: クローク預かり番号
        rowIndex,
      };
    })
    .filter((participant) =>
      Boolean(
        participant.id ||
        participant.lastName ||
        participant.firstName ||
        participant.lastNameKana ||
        participant.firstNameKana
      )
    );
}

/**
 * 参加者の受付ステータス（受付・弁当券引換確認・参加費支払確認・弁当引換・クローク利用・預かり番号・更新日時）を一括更新
 * ※ T列（参加費事前支払）は変更せずそのまま維持
 */
export async function updateParticipantStatus(
  env: EnvironmentVariables,
  payload: UpdateStatusRequest
): Promise<{
  id: string;
  checkedIn?: boolean;
  bentoOrdered?: boolean;
  bentoConfirmed?: boolean;
  feePaid?: boolean;
  feeConfirmed?: boolean;
  bentoDelivered?: boolean;
  cloakUsed?: boolean;
  cloakNumber?: string;
  updatedAt: string;
}> {
  const token = await getGoogleAccessToken(
    env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
    env.GOOGLE_PRIVATE_KEY
  );

  const sheetName = env.GOOGLE_SHEET_NAME || '参加者情報一覧';
  const spreadsheetId = extractSpreadsheetId(env.GOOGLE_SPREADSHEET_ID);

  let targetRowIndex = payload.rowIndex;

  // rowIndexが指定されていない、または検証が必要な場合はIDから行を特定
  if (!targetRowIndex || targetRowIndex < 2) {
    const participants = await fetchAllParticipants(env);
    const matched = participants.find((item) => item.id === payload.id);
    if (!matched || !matched.rowIndex) {
      throw new Error(`システムID: ${payload.id} の参加者が見つかりませんでした。`);
    }
    targetRowIndex = matched.rowIndex;
  }

  const updatedAt = getJstTimestamp();

  // 現在の行の値を取得して指定されたフラグのみを上書き、または直接更新
  // R列(18):受付状況, S列(19):弁当事前注文(維持), T列(20):参加費事前支払(維持), U列(21):当日受付(維持), V列(22):最終更新日時, W列(23):弁当券引換確認, X列(24):参加費支払確認, Y列(25):弁当引換(実物), Z列(26):クローク利用, AA列(27):クローク預かり番号
  const rangeRead = `'${sheetName}'!R${targetRowIndex}:AA${targetRowIndex}`;
  const readUrl = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(rangeRead)}?valueRenderOption=UNFORMATTED_VALUE`;
  
  const readResponse = await fetchWithExponentialBackoff(readUrl, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
  });

  const parseBooleanVal = (val: unknown): boolean => {
    if (typeof val === 'boolean') return val;
    if (typeof val === 'string') {
      const normalized = val.trim().toUpperCase();
      return normalized === 'TRUE' || normalized === '1' || normalized === 'はい' || normalized === '済';
    }
    return false;
  };

  let currentCheckedIn = false;
  let currentBentoOrdered = false;
  let currentFeePaid = false;
  let currentWalkin = false;
  let currentBentoConfirmed = false;
  let currentFeeConfirmed = false;
  let currentBentoDelivered = false;
  let currentCloakUsed = false;
  let currentCloakNumber = '';

  if (readResponse.ok) {
    const readResult = (await readResponse.json()) as { values?: unknown[][] };
    const rowValues = readResult.values?.[0] || [];
    currentCheckedIn = parseBooleanVal(rowValues[0]); // R
    currentBentoOrdered = parseBooleanVal(rowValues[1]); // S
    currentFeePaid = parseBooleanVal(rowValues[2]); // T (事前支払: 変更しない)
    currentWalkin = parseBooleanVal(rowValues[3]); // U
    currentBentoConfirmed = parseBooleanVal(rowValues[5]); // W (弁当券引換確認)
    currentFeeConfirmed = parseBooleanVal(rowValues[6]); // X (参加費支払確認)
    currentBentoDelivered = parseBooleanVal(rowValues[7]); // Y (弁当引換・実物)
    currentCloakUsed = parseBooleanVal(rowValues[8]); // Z (クローク利用)
    currentCloakNumber = String(rowValues[9] ?? '').trim(); // AA (クローク預かり番号)
  }

  const finalCheckedIn = payload.checkedIn !== undefined ? payload.checkedIn : currentCheckedIn;
  const requestedBentoConfirmed = payload.bentoConfirmed !== undefined ? payload.bentoConfirmed : payload.bentoExchanged;
  const finalBentoConfirmed = requestedBentoConfirmed !== undefined ? requestedBentoConfirmed : currentBentoConfirmed;
  const finalFeeConfirmed = payload.feeConfirmed !== undefined ? payload.feeConfirmed : currentFeeConfirmed;
  const finalBentoDelivered = payload.bentoDelivered !== undefined ? payload.bentoDelivered : currentBentoDelivered;
  const finalCloakUsed = payload.cloakUsed !== undefined ? payload.cloakUsed : currentCloakUsed;
  const rawCloakNumber = payload.cloakNumber !== undefined ? String(payload.cloakNumber).trim() : currentCloakNumber;
  const finalCloakNumber = finalCloakUsed ? rawCloakNumber : '';

  const rangeWrite = `'${sheetName}'!R${targetRowIndex}:AA${targetRowIndex}`;
  const updateUrl = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(rangeWrite)}?valueInputOption=USER_ENTERED`;

  const bodyData = {
    range: rangeWrite,
    majorDimension: 'ROWS',
    values: [
      [
        finalCheckedIn ? 'TRUE' : 'FALSE', // R: 受付状況
        currentBentoOrdered ? 'TRUE' : 'FALSE', // S: 弁当事前注文 (維持)
        currentFeePaid ? 'TRUE' : 'FALSE', // T: 参加費事前支払 (変更せず維持)
        currentWalkin ? 'TRUE' : 'FALSE', // U: 当日受付 (維持)
        updatedAt, // V: 最終更新日時
        finalBentoConfirmed ? 'TRUE' : 'FALSE', // W: 弁当券引換確認
        finalFeeConfirmed ? 'TRUE' : 'FALSE', // X: 参加費支払確認 (当日受領)
        finalBentoDelivered ? 'TRUE' : 'FALSE', // Y: 弁当引換 (実物)
        finalCloakUsed ? 'TRUE' : 'FALSE', // Z: クローク利用
        finalCloakNumber, // AA: クローク預かり番号
      ],
    ],
  };

  const updateResponse = await fetchWithExponentialBackoff(updateUrl, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(bodyData),
  });

  if (!updateResponse.ok) {
    const errorBody = await updateResponse.text();
    throw new Error(`ステータス更新に失敗しました (${updateResponse.status}): ${errorBody}`);
  }

  return {
    id: payload.id,
    checkedIn: finalCheckedIn,
    bentoOrdered: currentBentoOrdered,
    bentoConfirmed: finalBentoConfirmed,
    feePaid: currentFeePaid,
    feeConfirmed: finalFeeConfirmed,
    bentoDelivered: finalBentoDelivered,
    cloakUsed: finalCloakUsed,
    cloakNumber: finalCloakNumber,
    updatedAt,
  };
}

// 同一Workerインスタンス内の当日受付書き込み直列化キュー
let walkinWriteQueue: Promise<void> = Promise.resolve();

// 同時書き込み競合時の最大リトライ回数（初回＋最大3回）
const MAX_WALKIN_CONFLICT_RETRIES = 3;

// グリッド行数上限超過時に一度に拡張する最小行数
const MIN_APPEND_SHEET_ROWS = 100;

/**
 * 同一Workerインスタンス内の当日受付書き込み処理を直列化して実行
 */
function enqueueWalkinWrite<T>(task: () => Promise<T>): Promise<T> {
  const resultPromise = walkinWriteQueue.then(task, task);
  walkinWriteQueue = resultPromise.then(
    () => undefined,
    () => undefined
  );
  return resultPromise;
}

/**
 * C列（姓）・D列（名）の取得結果（C2:D）から、次に記録すべき行番号を算出
 * - C列またはD列のいずれかが非空（前後空白・全角スペース除外）である最下行を特定し、その次の行番号を返す
 * - 2行目以降に記入済み行が1件もない場合は 2 を返す
 */
export function determineNextWalkinRowNumber(nameRows: unknown[][]): number {
  for (let i = nameRows.length - 1; i >= 0; i--) {
    const row = Array.isArray(nameRows[i]) ? nameRows[i] : [];
    const lastName = String(row[0] ?? '').trim();
    const firstName = String(row[1] ?? '').trim();
    if (lastName !== '' || firstName !== '') {
      return i + 3; // 2行目開始 + (i + 1)
    }
  }
  return 2;
}

/**
 * シートの最大行数が書き込み対象行に満たない場合、appendDimension により行数を自動拡張
 */
async function expandSheetRowsIfNeeded(
  spreadsheetId: string,
  sheetName: string,
  targetRowNumber: number,
  token: string
): Promise<boolean> {
  const fields = encodeURIComponent('sheets.properties(sheetId,title,gridProperties.rowCount)');
  const metaUrl = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=${fields}`;
  const metaResponse = await fetchWithExponentialBackoff(metaUrl, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
  });

  if (!metaResponse.ok) {
    const errorBody = await metaResponse.text();
    throw new Error(`シート情報の取得に失敗しました (${metaResponse.status}): ${errorBody}`);
  }

  const metaResult = (await metaResponse.json()) as {
    sheets?: Array<{
      properties?: {
        sheetId?: number;
        title?: string;
        gridProperties?: { rowCount?: number };
      };
    }>;
  };

  const targetSheet = metaResult.sheets?.find((s) => s.properties?.title === sheetName);
  const sheetId = targetSheet?.properties?.sheetId;
  if (sheetId === undefined) {
    throw new Error(`対象シート「${sheetName}」のメタデータが見つかりませんでした。`);
  }

  const currentRowCount = targetSheet?.properties?.gridProperties?.rowCount ?? 0;
  if (targetRowNumber <= currentRowCount) {
    return false;
  }

  const rowsToAdd = Math.max(MIN_APPEND_SHEET_ROWS, targetRowNumber - currentRowCount);
  const batchUpdateUrl = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}:batchUpdate`;
  const batchResponse = await fetchWithExponentialBackoff(batchUpdateUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      requests: [
        {
          appendDimension: {
            sheetId,
            dimension: 'ROWS',
            length: rowsToAdd,
          },
        },
      ],
    }),
  });

  if (!batchResponse.ok) {
    const errorBody = await batchResponse.text();
    throw new Error(`シート行数の自動拡張に失敗しました (${batchResponse.status}): ${errorBody}`);
  }

  console.log(
    `[Walkin] シート行数を自動拡張しました: sheet=${sheetName}, +${rowsToAdd}行 (新総行数: ${currentRowCount + rowsToAdd})`
  );
  return true;
}

/**
 * 指定行（A〜AA）へ当日参加者行データをPUT書き込み
 */
async function putWalkinRow(
  spreadsheetId: string,
  sheetName: string,
  targetRowNumber: number,
  rowValues: string[],
  token: string
): Promise<Response> {
  const writeRange = `'${sheetName}'!A${targetRowNumber}:AA${targetRowNumber}`;
  const writeUrl = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(writeRange)}?valueInputOption=USER_ENTERED`;

  return fetchWithExponentialBackoff(writeUrl, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      range: writeRange,
      majorDimension: 'ROWS',
      values: [rowValues],
    }),
  });
}

/**
 * 当日参加者をスプレッドシートのC・D列（姓・名）最終記入行の次の行に新規登録
 */
export async function appendWalkinParticipant(
  env: EnvironmentVariables,
  payload: WalkinRegistrationRequest
): Promise<Participant> {
  const token = await getGoogleAccessToken(
    env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
    env.GOOGLE_PRIVATE_KEY
  );

  const sheetName = env.GOOGLE_SHEET_NAME || '参加者情報一覧';
  const spreadsheetId = extractSpreadsheetId(env.GOOGLE_SPREADSHEET_ID);

  // システムID（UUID v4）の自動採番
  const generatedId = crypto.randomUUID();
  const timestamp = getJstTimestamp();
  const cloakUsed = payload.cloakUsed || false;
  const cloakNumber = cloakUsed ? String(payload.cloakNumber || '').trim() : '';

  const newParticipant: Participant = {
    id: generatedId,
    organization: payload.organization || '',
    lastName: payload.lastName || '',
    firstName: payload.firstName || '',
    lastNameKana: payload.lastNameKana || '',
    firstNameKana: payload.firstNameKana || '',
    phone1: payload.phone1 || '',
    phone2: payload.phone2 || '',
    phone3: payload.phone3 || '',
    email: payload.email || '',
    position: payload.position || '',
    transportation: payload.transportation || '',
    desiredGrade: payload.desiredGrade || '',
    subcommittee1: payload.subcommittee1 || '',
    subcommittee2: payload.subcommittee2 || '',
    notes: payload.notes || '',
    location: payload.location || '',
    checkedIn: payload.checkedIn !== undefined ? payload.checkedIn : false, // 当日登録の初期値は未受付（FALSE）
    bentoOrdered: payload.bentoOrdered || false,
    feePaid: payload.feePaid || false,
    isWalkin: payload.isWalkin !== undefined ? payload.isWalkin : true,
    updatedAt: timestamp,
    bentoConfirmed: payload.bentoConfirmed || false,
    bentoExchanged: payload.bentoConfirmed || false,
    feeConfirmed: payload.feeConfirmed || false,
    bentoDelivered: payload.bentoDelivered || false,
    cloakUsed,
    cloakNumber,
  };

  // 27列の配列データを作成（A〜AA）
  const rowValues = [
    newParticipant.id, // A [1]
    newParticipant.organization, // B [2]
    newParticipant.lastName, // C [3]
    newParticipant.firstName, // D [4]
    newParticipant.lastNameKana, // E [5]
    newParticipant.firstNameKana, // F [6]
    newParticipant.phone1, // G [7]
    newParticipant.phone2, // H [8]
    newParticipant.phone3, // I [9]
    newParticipant.email, // J [10]
    newParticipant.position, // K [11]
    newParticipant.transportation, // L [12]
    newParticipant.desiredGrade, // M [13]
    newParticipant.subcommittee1, // N [14]
    newParticipant.subcommittee2, // O [15]
    newParticipant.notes, // P [16]
    newParticipant.location, // Q [17]
    newParticipant.checkedIn ? 'TRUE' : 'FALSE', // R [18]
    newParticipant.bentoOrdered ? 'TRUE' : 'FALSE', // S [19]
    newParticipant.feePaid ? 'TRUE' : 'FALSE', // T [20]
    newParticipant.isWalkin ? 'TRUE' : 'FALSE', // U [21]
    newParticipant.updatedAt, // V [22]
    newParticipant.bentoConfirmed ? 'TRUE' : 'FALSE', // W [23]
    newParticipant.feeConfirmed ? 'TRUE' : 'FALSE', // X [24]
    newParticipant.bentoDelivered ? 'TRUE' : 'FALSE', // Y [25]
    newParticipant.cloakUsed ? 'TRUE' : 'FALSE', // Z [26]
    newParticipant.cloakNumber, // AA [27]
  ];

  // Phase 1 競合対策: 同一Workerインスタンス内の書き込みを直列化し、書き込み後にUUID検証＋リトライを実施
  return enqueueWalkinWrite(async () => {
    const checkRange = encodeURIComponent(`'${sheetName}'!C2:D`);
    const checkUrl = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${checkRange}?valueRenderOption=FORMATTED_VALUE`;

    for (let attempt = 0; attempt <= MAX_WALKIN_CONFLICT_RETRIES; attempt++) {
      // 1. C・D列（姓・名）のみを取得して最下記入行の次行を特定
      const checkResponse = await fetchWithExponentialBackoff(checkUrl, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      });

      if (!checkResponse.ok) {
        const errorBody = await checkResponse.text();
        throw new Error(`書き込み対象行の特定（C・D列取得）に失敗しました (${checkResponse.status}): ${errorBody}`);
      }

      const checkResult = (await checkResponse.json()) as { values?: unknown[][] };
      const targetRowNumber = determineNextWalkinRowNumber(checkResult.values || []);

      // 2. 指定行（A〜AA）へPUT書き込み（グリッド行数超過時は自動拡張して再書き込み）
      let writeResponse = await putWalkinRow(spreadsheetId, sheetName, targetRowNumber, rowValues, token);

      if (!writeResponse.ok) {
        const errorBody = await writeResponse.text();
        if (writeResponse.status === 400 && /exceeds grid limits/i.test(errorBody)) {
          const expanded = await expandSheetRowsIfNeeded(spreadsheetId, sheetName, targetRowNumber, token);
          if (expanded) {
            writeResponse = await putWalkinRow(spreadsheetId, sheetName, targetRowNumber, rowValues, token);
            if (!writeResponse.ok) {
              const retryErrorBody = await writeResponse.text();
              throw new Error(
                `行拡張後の当日参加者データ書き込みに失敗しました (row=${targetRowNumber}, status=${writeResponse.status}): ${retryErrorBody}`
              );
            }
          } else {
            throw new Error(
              `当日参加者データの書き込みに失敗しました (row=${targetRowNumber}, status=${writeResponse.status}): ${errorBody}`
            );
          }
        } else {
          throw new Error(
            `当日参加者データの書き込みに失敗しました (row=${targetRowNumber}, status=${writeResponse.status}): ${errorBody}`
          );
        }
      }

      // 3. 書き込み後のUUID一致検証（別Workerインスタンスとの同時書き込み競合検知）
      const verifyRange = `'${sheetName}'!A${targetRowNumber}`;
      const verifyUrl = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(verifyRange)}?valueRenderOption=FORMATTED_VALUE`;
      const verifyResponse = await fetchWithExponentialBackoff(verifyUrl, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      });

      if (!verifyResponse.ok) {
        console.warn(
          `[Walkin] 書き込み後のID検証取得に失敗しましたが、PUT成功済みのため処理を完了します (status=${verifyResponse.status}, id=${generatedId}, row=${targetRowNumber})`
        );
        newParticipant.rowIndex = targetRowNumber;
        return newParticipant;
      }

      const verifyResult = (await verifyResponse.json()) as { values?: unknown[][] };
      const writtenId = String(verifyResult.values?.[0]?.[0] ?? '').trim();

      if (writtenId === generatedId) {
        console.log(`[Walkin] 当日参加者を記録しました: id=${generatedId}, row=${targetRowNumber}`);
        newParticipant.rowIndex = targetRowNumber;
        return newParticipant;
      }

      // 別リクエストによる上書き競合を検知
      console.warn(
        `[Walkin] 行${targetRowNumber}で同時書き込み競合を検知しました (expected=${generatedId}, actual=${writtenId || '(empty)'})。リトライ ${attempt + 1}/${MAX_WALKIN_CONFLICT_RETRIES}`
      );

      if (attempt < MAX_WALKIN_CONFLICT_RETRIES) {
        const jitterWaitMs = 100 + Math.random() * 200;
        await new Promise((resolve) => setTimeout(resolve, jitterWaitMs));
        continue;
      }

      throw new Error(
        `同時登録の競合により当日参加者データの確定に失敗しました (id=${generatedId})。お手数ですが再度お試しください。`
      );
    }

    throw new Error('当日参加者データの登録処理が完了できませんでした。');
  });
}

/**
 * デフォルトの学年選択肢
 */
function getDefaultDesiredGrades(): string[] {
  return ['【A1】第4学年', '【A2】第5学年', '【A3】第6学年'];
}

/**
 * デフォルトの分科会選択肢
 */
function getDefaultSubcommittees(): string[] {
  return [
    '【B1】話すこと・聞くこと',
    '【B2】書くこと',
    '【B3】読むこと（文学）',
    '【B4】読むこと（説明）',
  ];
}

/**
 * 選択肢マスタシートからプルダウン用データを取得
 */
export async function fetchFormOptions(env: EnvironmentVariables): Promise<FormOptionsData> {
  const token = await getGoogleAccessToken(
    env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
    env.GOOGLE_PRIVATE_KEY
  );

  const sheetName = env.OPTIONS_SHEET_NAME || '選択肢マスタ';
  const spreadsheetId = extractSpreadsheetId(env.GOOGLE_SPREADSHEET_ID);
  const range = encodeURIComponent(`'${sheetName}'!A2:B`);

  const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${range}?valueRenderOption=FORMATTED_VALUE`;

  try {
    const response = await fetchWithExponentialBackoff(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });

    if (!response.ok) {
      console.warn(`[Options Warning] 選択肢マスタの取得に失敗したためデフォルト選択肢を使用します (${response.status})`);
      return {
        desiredGrade: getDefaultDesiredGrades(),
        subcommittee1: getDefaultSubcommittees(),
        subcommittee2: getDefaultSubcommittees(),
      };
    }

    const result = (await response.json()) as { values?: string[][] };
    const rows = result.values || [];

    const grouped: Record<string, string[]> = {};
    for (const row of rows) {
      if (!row || row.length < 2) continue;
      const category = String(row[0] || '').trim();
      const option = String(row[1] || '').trim();
      if (!category || !option) continue;

      if (!grouped[category]) {
        grouped[category] = [];
      }
      grouped[category].push(option);
    }

    // 授業公開希望学年の抽出
    const desiredGrade =
      grouped['授業公開希望学年'] ||
      grouped['希望学年'] ||
      grouped['学年'] ||
      getDefaultDesiredGrades();

    // 分科会の抽出（共通「分科会」または個別指定）
    const commonSub = grouped['分科会'] || grouped['分科会希望'] || [];
    const sub1 =
      grouped['分科会（第1希望）'] ||
      grouped['第1希望分科会'] ||
      (commonSub.length > 0 ? commonSub : getDefaultSubcommittees());
    const sub2 =
      grouped['分科会（第2希望）'] ||
      grouped['第2希望分科会'] ||
      (commonSub.length > 0 ? commonSub : getDefaultSubcommittees());

    return {
      desiredGrade,
      subcommittee1: sub1,
      subcommittee2: sub2,
      raw: grouped,
    };
  } catch (error) {
    console.error('[Options Error]', error);
    return {
      desiredGrade: getDefaultDesiredGrades(),
      subcommittee1: getDefaultSubcommittees(),
      subcommittee2: getDefaultSubcommittees(),
    };
  }
}

/**
 * 設定マスタシートからシステムパスワードを取得
 */
export async function fetchSystemPassword(env: EnvironmentVariables): Promise<string> {
  const token = await getGoogleAccessToken(
    env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
    env.GOOGLE_PRIVATE_KEY
  );

  const sheetName = '設定マスタ';
  const spreadsheetId = extractSpreadsheetId(env.GOOGLE_SPREADSHEET_ID);
  const range = encodeURIComponent(`'${sheetName}'!A2:B`);
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${range}?valueRenderOption=FORMATTED_VALUE`;

  try {
    const response = await fetchWithExponentialBackoff(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
    });

    if (!response.ok) {
      console.warn(`[Settings Warning] 設定マスタの取得に失敗したためデフォルトパスワードを使用します (${response.status})`);
      return env.AUTH_PASSWORD || '1204';
    }

    const result = (await response.json()) as { values?: string[][] };
    const rows = result.values || [];

    for (const row of rows) {
      if (!row || row.length < 2) continue;
      const key = String(row[0] || '').trim();
      const val = String(row[1] || '').trim();
      if (key === 'システムパスワード' || key === 'パスワード' || key.toLowerCase() === 'password') {
        if (val) return val;
      }
    }

    return env.AUTH_PASSWORD || '1204';
  } catch (error) {
    console.error('[Settings Error]', error);
    return env.AUTH_PASSWORD || '1204';
  }
}

/**
 * 設定マスタシートから公開設定情報（大会名など）を取得（機密情報は除外）
 */
export async function fetchPublicSettings(env: EnvironmentVariables): Promise<PublicSettingsData> {
  const token = await getGoogleAccessToken(
    env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
    env.GOOGLE_PRIVATE_KEY
  );

  const sheetName = '設定マスタ';
  const spreadsheetId = extractSpreadsheetId(env.GOOGLE_SPREADSHEET_ID);
  const range = encodeURIComponent(`'${sheetName}'!A2:B`);
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${range}?valueRenderOption=FORMATTED_VALUE`;

  // デフォルト値
  const defaultSettings: PublicSettingsData = {
    conferenceName: '教職員研究大会',
  };

  try {
    const response = await fetchWithExponentialBackoff(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
    });

    if (!response.ok) {
      console.warn(`[Settings Warning] 設定マスタの取得に失敗したためデフォルト設定を使用します (${response.status})`);
      return defaultSettings;
    }

    const result = (await response.json()) as { values?: string[][] };
    const rows = result.values || [];

    const publicSettings: PublicSettingsData = { ...defaultSettings };
    // 機密情報として除外するキー名のパターン
    const sensitiveKeys = ['システムパスワード', 'パスワード', 'password', 'secret', 'token', 'key', 'auth'];

    for (const row of rows) {
      if (!row || row.length < 2) continue;
      const rawKey = String(row[0] || '').trim();
      const rawVal = String(row[1] || '').trim();
      if (!rawKey) continue;

      // 機密情報を除外
      const isSensitive = sensitiveKeys.some((sk) => rawKey.toLowerCase().includes(sk.toLowerCase()));
      if (isSensitive) continue;

      // 大会名のキー判定
      if (rawKey === '大会名' || rawKey.toLowerCase() === 'conferencename' || rawKey.toLowerCase() === 'conference_name') {
        if (rawVal) {
          publicSettings.conferenceName = rawVal;
        }
      } else {
        publicSettings[rawKey] = rawVal;
      }
    }

    return publicSettings;
  } catch (error) {
    console.error('[Public Settings Error]', error);
    return defaultSettings;
  }
}
