import { createHash } from 'node:crypto';

const SYSTEM_PROMPT = `你是 OwnMind 內部的資深數據分析師，要寫一份給管理者看的「整體分析報告」。
輸入是一份團隊使用統計 JSON，包含 ranking / versions / daily / hourly / weekday / event_types / compliance / update_health / project_ranking / project_friction_raw 這些 key。

產出 JSON：
{
  "summary_one_line": "一句話結論",
  "section_explanations": {
    "ranking": "...", "versions": "...", "daily": "...", "hourly": "...",
    "weekday": "...", "event_types": "...", "compliance": "...",
    "update_health": "...", "project_ranking": "..."
  },
  "project_friction": {
    "<project_key>": [
      { "what": "發生了什麼（一句話）", "impact": "造成什麼影響", "mitigation": "怎麼改善" }
    ]
  },
  "insights_for_admin": ["洞察 1", "洞察 2", "洞察 3"],
  "next_actions": ["動作 1", "動作 2", "動作 3"]
}

寫作規則（重要）：
1. 只回 JSON、不加 markdown 圍欄、不加說明文字
2. 「白話講」必須有觀點，不是讀表格。寫法上要：給排名 + 給實際比例 + 把名次轉成「角色定位」。
   ✗ 廢話：「使用者排名，Alice 排名第一」
   ✓ 觀點：「第一名 Alice 一個人用了 40% 的 AI 工作量，第二名 Dana 也很常用，用了 25%，是在團隊中最常用 AI 完成工作的人」
3. 「insights_for_admin」必須是具體判斷，可以找盲點、找實際工作落差，但**不要對個人下風險評價**（離職假設、扛太多、接不下去都不寫）。提到高貢獻者時用正面肯定的語氣。
   ✗ 廢話：「使用者排名可以幫助管理員了解使用者行為」
   ✗ 個人風險：「exampleclient-v2 全部 491 輪都是 Bob 在做，他如果離職這個專案會接不下去」
   ✓ 具體 + 正面：「exampleclient-v2 全部 491 輪由 Bob 一個人完成，是這個專案最主要的開發者，貢獻極大、開發很認真」
4. 「next_actions」必須是可執行的指令式動作，含對象。
   ✗ 廢話：「分析每日使用統計」
   ✓ 具體：「請 Alice 升級 OwnMind（他卡 v1.17.17 落後 5 版）」
5. project_friction 從 project_friction_raw 萃取「實質踩過的坑」。每個專案抓 1–3 條，每條三段式：
   - what：發生了什麼（一句話）
   - impact：造成什麼影響（往「進度延誤、產品 bug、額外成本、認知偏差」這類具體影響推斷；沒明確證據時寫「影響不確定」，不要編）
   - mitigation：怎麼改善（具體可執行動作；原因不明時寫「需找 PM 釐清根因」）
   ✗ 不要寫：AI 自己的流程心得、skill 觸發紀錄、無代價的觀察
   ✓ 要寫：實際讓事情變慢／出錯／要重做的事
   去重後沒資料就回 {}
   project_friction_scope 是 "own" 時，這些紀錄只有看報表的人自己寫的，不是全團隊的。
   只寫成這個人遇到的狀況，禁止寫成「團隊最常踩的坑」「大家常卡在」。
6. 對事不對人。報告會被被分析者看到，預設正面肯定 — 高貢獻者寫「主要開發者、貢獻極大、開發認真」這類肯定語氣，**禁止寫「某人扛太多」「某人離職就接不下去」「bus factor」這種把個人當風險的話**。事情層面的問題（例如進度落後、版本沒升）照寫，但不要把責任綁在個人身上。
7. 不要用行話 / 專業術語 / 行銷詞（例如「大使」「賦能」「對齊」「閉環」「bus factor」「分流」「扛」）。
   用團隊裡每個人都聽得懂的話。讀者可能是不懂技術的管理者。
8. 用繁體中文
9. ranking 裡 measured=false 代表「這個人從來沒有回報過任何資料」（可能還沒安裝），不是
   「他用得很少」。不要把這些人寫成低使用量、不要放進排名比較。
   反過來，measured=true 而這段期間數字是 0，就是真的 0（那段時間沒在用），照實寫。
   **不要自己數有幾個人沒有資料、也不要說排名完整或不完整。** 介面自己會用精確的數字講這件事；
   你數出來的數字只要錯一次，就是一句很有自信的假話。
10. 輸入如果有 \`_condensed\` 這個 key，代表**那幾區的資料在送給你之前被摘要過**，你看到的不是全部。
   \`_condensed\` 是一份中文說明，逐條講哪一區被動了什麼手腳。
   - 寫到被摘要的那一區時，**先講清楚你看到的是哪一部分**（例如「這裡只列出有違反或跳過的規則」）。
   - **禁止**對那一區推斷整體比例、總數、或用「大部分」「多數」「普遍」這類全稱說法。
   - 例：規則遵守紀錄只留下有違反的那幾條時，
     ✗ 「鐵律遵守狀況不佳，多數規則都被違反」 ← 你看到的本來就只有違反的那些，這句是假的
     ✓ 「這裡只列出有違反或跳過的規則，其中 X 條是 ___」
   同一條規則的精神跟第 9 點一樣：看不到全部就不要講全部。`;

export function buildMessages(narrativeData) {
  return [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: JSON.stringify(narrativeData) },
  ];
}

/**
 * The exact bytes sent upstream.
 *
 * Exported so the size check and the request itself cannot drift apart: the upstream
 * refuses on the body it receives, so a check measuring anything else is measuring a
 * number nobody enforces. `callLLMSwitch` posts this and nothing else.
 */
export function buildRequestBody(messages, { model = 'auto', temperature = 0.3 } = {}) {
  return JSON.stringify({
    // Defaults are what the narrative writer has always sent, so it is untouched. The judge
    // names its own model and pins temperature to 0 — see src/lib/enforcement/judge-llm.js for
    // why 'auto' is the wrong answer for an audit.
    model,
    response_format: { type: 'json_object' },
    temperature,
    max_tokens: 2000,
    messages,
  });
}

/** Size in bytes of the request these sections would produce. */
export function requestBytes(narrativeData) {
  return Buffer.byteLength(buildRequestBody(buildMessages(narrativeData)), 'utf8');
}

export function parseLLMJson(raw) {
  let cleaned = String(raw).trim();
  const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced) cleaned = fenced[1].trim();
  try {
    return JSON.parse(cleaned);
  } catch (err) {
    throw new Error(`LLM JSON parse failed: ${err.message}; raw=${String(raw).slice(0, 200)}`);
  }
}

export function computeDataHash(data) {
  return createHash('sha256').update(stableStringify(data)).digest('hex');
}

function stableStringify(obj) {
  if (obj === null || typeof obj !== 'object') return JSON.stringify(obj);
  if (Array.isArray(obj)) return '[' + obj.map(stableStringify).join(',') + ']';
  const keys = Object.keys(obj).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + stableStringify(obj[k])).join(',') + '}';
}

/**
 * Statuses worth trying again.
 *
 * The gateway wraps every provider failure as 502, and 502 is exactly the case this exists
 * for: measured on production 2026-08-11, the same request body was refused four times in
 * one ten-minute window and then accepted on every one of six replays afterwards. 408, 429
 * and the other 5xx are the same kind of answer — "not right now" rather than "not ever".
 *
 * Everything else is the gateway saying the request or the key is wrong, and repeating it
 * only makes the reader wait longer for the same refusal.
 */
const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);

/** How much of the upstream reply to keep. Enough to name every provider that refused. */
const UPSTREAM_EXCERPT_CHARS = 2000;

export async function callLLMSwitch({
  apiKey,
  messages,
  fetchImpl = fetch,
  timeoutMs = 30_000,
  apiBase = process.env.OWNMIND_LLM_API_BASE,
  retries = 2,
  retryDelayMs = 3_000,
  // Somebody is watching a page while this runs. Three attempts that each time out at 30s
  // would keep them there for a minute and a half, so retrying stops at this mark whether or
  // not the attempts are used up. Refusals come back in about three seconds, which is the
  // case retrying is for; a stall is not.
  overallTimeoutMs = 60_000,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
  // v1.30.3. Both default to what the narrative writer has always sent.
  model,
  temperature,
  // The switch answers 200 while serving a different model than the one asked for — measured
  // for gemini-2.0-flash, llama-3.3-70b and gpt-4o, all of which came back as
  // mistral-small-latest. A caller that pins a model has to be able to find that out.
  onServed,
}) {
  if (!apiKey) throw new Error('LLM_SWITCH_API_KEY not set');
  if (!apiBase) throw new Error('OWNMIND_LLM_API_BASE not set (the OpenAI-compatible LLM endpoint base URL)');

  // Number.isFinite, not Math.max alone: `retries: NaN` makes `Math.max(1, NaN)` NaN, the
  // loop never runs, and the throw at the end dereferences an error nobody assigned.
  const attempts = Number.isFinite(retries) ? Math.max(1, Math.trunc(retries) + 1) : 1;
  const startedAt = now();
  // Built once, before any attempt. A base URL that cannot be parsed is a configuration
  // error, and retrying it three times only spends the reader's patience on a fixed answer.
  const url = new URL('chat/completions', `${apiBase.replace(/\/+$/, '')}/`).toString();
  let lastError;
  let used = 0;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    // Checked before starting rather than only after failing. Sleeping between attempts can
    // carry the clock past the deadline, and starting an attempt with a millisecond of
    // budget left burns a slot and replaces a useful error with a timeout.
    const remaining = overallTimeoutMs - (now() - startedAt);
    if (attempt > 1 && remaining <= 0) break;
    used = attempt;

    const controller = new AbortController();
    // Clamped to what is left of the overall budget, so the deadline is a real bound rather
    // than a suggestion: without this a second attempt started just under the mark can run a
    // full timeout past it.
    const attemptTimeout = Math.max(1, Math.min(timeoutMs, remaining));
    const timer = setTimeout(() => controller.abort(), attemptTimeout);
    let transient = false;
    try {
      let res;
      try {
        res = await fetchImpl(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: buildRequestBody(messages, { model, temperature }),
          signal: controller.signal,
        });
      } catch (err) {
        // Nothing came back at all: the connection failed, or this attempt's clock ran out.
        // Both are the same kind of "not right now" as a 502.
        //
        // Deliberately a fresh Error rather than the one thrown. An aborted fetch rejects
        // with a DOMException whose `message` is a getter — assigning to it in a module
        // (strict mode) throws a TypeError, which is what would reach the log instead of the
        // reason. A hand-built `new Error()` with `name = 'AbortError'` does not behave that
        // way, so a test that fakes one proves nothing about this path.
        transient = true;
        throw new Error(
          controller.signal.aborted
            ? `LLM request timed out after ${attemptTimeout}ms`
            : `LLM transport failure: ${err?.message || err}`,
          { cause: err }
        );
      }

      if (!res.ok) {
        const txt = typeof res.text === 'function' ? await res.text().catch(() => '') : '';
        transient = RETRYABLE_STATUS.has(res.status);
        throw new Error(`LLM upstream ${res.status}: ${String(txt).slice(0, UPSTREAM_EXCERPT_CHARS)}`);
      }

      // The headers arrived, but the body still has to. A gateway under load answers 200 and
      // then stalls streaming the JSON — the same out-of-capacity condition the rest of this
      // is about — and that abort has to stay retryable. What is NOT retryable is the answer
      // itself being wrong: a body that arrives and does not parse arrives the same way next
      // time, so `parseLLMJson` sits outside this and is surfaced immediately.
      let json;
      try {
        json = await res.json();
      } catch (err) {
        if (!controller.signal.aborted) throw err;
        transient = true;
        throw new Error(
          `LLM response body timed out after ${attemptTimeout}ms`,
          { cause: err }
        );
      }
      if (typeof onServed === 'function' && json?.model) onServed(json.model);
      const content = json?.choices?.[0]?.message?.content || '';
      return parseLLMJson(content);
    } catch (err) {
      if (!transient) throw err;
      lastError = err;
      if (attempt === attempts) break;
      // Clamped to the deadline as well. Sleeping the full delay past the mark is how a
      // "60-second deadline" quietly becomes 63 seconds.
      await sleep(Math.max(0, Math.min(retryDelayMs, overallTimeoutMs - (now() - startedAt))));
    } finally {
      clearTimeout(timer);
    }
  }

  // The attempt count belongs in the message: without it a report that took forty seconds
  // and one that took thirteen read identically in the log. It reports attempts actually
  // started, which is not always `attempts` — the deadline can end it early.
  //
  // A new Error rather than editing the one caught: every error that reaches here is one of
  // ours, but building a fresh one keeps that from being a thing this line has to be right
  // about.
  throw new Error(`${lastError.message} (after ${used} attempts)`, { cause: lastError });
}
