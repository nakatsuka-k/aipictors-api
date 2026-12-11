// 外部 API への fetch にタイムアウトを付ける。相手が応答しないと Worker の処理（cron・webhook）がそのまま止まるため。
// 呼び出し側が signal を渡しているときはそれを使う（より長い時間が要る処理は自分で AbortSignal.timeout を渡す）。
// グローバルの fetch は呼ぶたびに読む（テストの差し替えが効くように）
export const DEFAULT_FETCH_TIMEOUT_MS = 15_000

export const fetchWithTimeout = (input: RequestInfo | URL, init: RequestInit = {}, timeoutMs = DEFAULT_FETCH_TIMEOUT_MS) =>
  fetch(input, init.signal ? init : { ...init, signal: AbortSignal.timeout(timeoutMs) })
