export class HttpError extends Error {
  constructor(status, message, code = 'ERROR', fields) { super(message); this.status = status; this.code = code; this.fields = fields; }
}
// 欄位驗證：spec = { title: { label:'標題', required:true, max:200, type:'string'|'number'|'boolean'|'array'|'email'|'date', oneOf } }
export function validate(body, spec) {
  const out = {}, fields = {};
  for (const [k, s] of Object.entries(spec)) {
    let v = body?.[k]; const t = s.type ?? 'string'; const label = s.label ?? k;
    if (typeof v === 'string') v = v.trim();
    if (v === undefined || v === null || v === '') {
      if (s.required) fields[k] = `請填寫${label}`; else out[k] = s.default ?? (t === 'array' ? [] : t === 'boolean' ? false : null);
      continue;
    }
    if (['string', 'email', 'date'].includes(t)) {
      if (typeof v !== 'string') { fields[k] = `${label}格式不正確`; continue; }
      if (v.length > (s.max ?? 500)) { fields[k] = `${label}不可超過 ${s.max ?? 500} 字`; continue; }
      if (s.min && v.length < s.min) { fields[k] = `${label}至少 ${s.min} 個字`; continue; }
      if (t === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) { fields[k] = '電子郵件格式不正確'; continue; }
      if (t === 'date' && (!/^\d{4}-\d{2}-\d{2}/.test(v) || Number.isNaN(Date.parse(v)))) { fields[k] = `${label}不是有效日期`; continue; }
    } else if (t === 'number') {
      v = Number(v);
      if (!Number.isFinite(v) || v < (s.min ?? -Infinity) || v > (s.max ?? Infinity)) { fields[k] = `${label}數值不正確`; continue; }
    } else if (t === 'boolean') { if (typeof v !== 'boolean') { fields[k] = `${label}格式不正確`; continue; } }
    else if (t === 'array') {
      if (!Array.isArray(v) || v.length > (s.max ?? 50) || v.some((x) => typeof x !== 'string' || x.length > 1000)) { fields[k] = `${label}格式不正確`; continue; }
      v = v.map((x) => x.trim()).filter(Boolean);
    }
    if (s.oneOf && !s.oneOf.includes(v)) { fields[k] = `${label}選項不正確`; continue; }
    out[k] = v;
  }
  if (Object.keys(fields).length) throw new HttpError(400, '請檢查標示的欄位。', 'VALIDATION', fields);
  return out;
}
