// Claude API 介面：每月費用上限、用量紀錄、結構化輸出。沒有金鑰時明確回報，不產生假內容。
import Anthropic from '@anthropic-ai/sdk';
import { HttpError } from './http.js';

const MODEL = 'claude-opus-5-6';
const PRICE = { input: 4 / 1e6, output: 20 / 1e6 }; // 美元／token
const month = () => new Date().toISOString().slice(0, 7);

export function createAI({ db, client, env = process.env }) {
  const budget = Number(env.AI_MONTHLY_BUDGET_USD ?? 5);
  const configured = Boolean(client || env.ANTHROPIC_API_KEY || env.AI_USE_ANT_PROFILE === '1');
  let api = client;
  let reserved = 0; // 進行中的請求先預留最高費用，避免同時送出時超過上限

  const spent = () => db.prepare('SELECT COALESCE(SUM(cost),0) c FROM ai_usage WHERE month=?').get(month()).c;
  const status = () => ({ configured, budget, spent: spent(), model: MODEL });

  async function call({ userId = null, feature, system, messages, schema, maxTokens = 8000, effort = 'medium' }) {
    if (!configured) throw new HttpError(503, 'AI 尚未設定：請在 .env 填入 ANTHROPIC_API_KEY 後重新啟動。', 'AI_NOT_CONFIGURED');
    // 1 個字元最多以 2 個 token 估算，寧可高估
    const chars = JSON.stringify({ system, messages, schema }).length;
    const ceiling = chars * 2 * PRICE.input + maxTokens * PRICE.output;
    if (spent() + reserved + ceiling > budget) throw new HttpError(429, '本月 AI 費用已接近上限，請管理員調整 AI_MONTHLY_BUDGET_USD。', 'AI_BUDGET');
    reserved += ceiling;
    try {
      api ??= new Anthropic();
      const res = await api.beta.messages.create({
        model: MODEL, max_tokens: maxTokens, system, messages,
        betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
        output_config: { effort, ...(schema && { format: { type: 'json_schema', schema } }) },
      });
      const u = res.usage ?? {};
      const inTok = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
      const outTok = u.output_tokens ?? 0;
      db.prepare('INSERT INTO ai_usage(month,user_id,feature,input_tokens,output_tokens,cost) VALUES(?,?,?,?,?,?)')
        .run(month(), userId, feature, inTok, outTok, inTok * PRICE.input + outTok * PRICE.output);
      if (res.stop_reason === 'refusal') throw new HttpError(422, 'AI 拒絕處理這段內容，請改由人工處理。', 'AI_REFUSED');
      if (res.stop_reason !== 'end_turn') throw new HttpError(502, 'AI 回覆不完整，請再試一次。', 'AI_INCOMPLETE');
      const text = res.content.filter((b) => b.type === 'text').at(-1)?.text ?? '';
      if (!text) throw new HttpError(502, 'AI 沒有回覆內容，請再試一次。', 'AI_INCOMPLETE');
      if (!schema) return text;
      try { return JSON.parse(text); } catch { throw new HttpError(502, 'AI 回覆格式錯誤，請再試一次。', 'AI_INCOMPLETE'); }
    } catch (e) {
      if (e instanceof HttpError) throw e;
      if (e instanceof Anthropic.AuthenticationError) throw new HttpError(503, 'AI 金鑰無效，請管理員檢查設定。', 'AI_NOT_CONFIGURED');
      if (e instanceof Anthropic.RateLimitError) throw new HttpError(429, 'AI 目前忙碌，請稍後再試。', 'AI_BUSY');
      if (e instanceof Anthropic.APIError) { console.error('[ai]', feature, e.status, e.name); throw new HttpError(502, 'AI 服務暫時無法使用。', 'AI_UPSTREAM'); }
      throw e;
    } finally { reserved -= ceiling; }
  }
  return { call, status };
}
