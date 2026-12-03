// Re-runs the production notes prompt (nlp.ts translateBlock) against candidate models.
// Usage: npx tsx scripts/model-eval/run.ts gemini-3.1-flash-lite gemini-4-hydrogen@low gpt-6-luna
//   model@level / model@budget sets Gemini thinking; gpt-* needs OPENAI_API_KEY. -> .model-eval/out/<model>.json
import { GoogleGenAI } from '@google/genai';
import { buildNotesTranslationPrompt, notesTranslationSchema, type TranslationTodo } from '../../nlp.ts';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
const notes = JSON.parse(readFileSync('.model-eval/notes.json', 'utf8'));
const LANGS = ['French', 'Haitian Creole', 'Spanish'];
const RUN = 5, CTX = 3;
const md = (b: any) => b.type === 'heading' ? '#'.repeat(b.level + 2) + ' ' + b.content : '  '.repeat(b.level) + '- ' + b.content;
// OpenAI strict-mode twin of notesTranslationSchema (needs additionalProperties: false).
const jsonSchema = { type: 'object', additionalProperties: false, required: ['segments'], properties: { segments: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['segmentId', 'translation'], properties: { segmentId: { type: 'integer' }, translation: { type: 'string' } } } } } };

// Build the tasks once: runs of RUN blocks, with CTX preceding blocks as context.
type Task = { session: string; language: string; start: number; chunks: string[]; need: boolean[]; ctx: string };
const tasks: Task[] = [];
for (const [session, blocks] of Object.entries<any[]>(notes)) {
  const bs = blocks.filter((b) => b.content.trim());
  for (const language of LANGS) for (let s = 0; s < bs.length; s += RUN) {
    const c0 = Math.max(0, s - CTX);
    const slice = bs.slice(c0, s + RUN);
    tasks.push({ session, language, start: c0, chunks: slice.map((b) => b.content.trim()), need: slice.map((_, i) => c0 + i >= s),
      ctx: bs.slice(c0, s).map((b) => md({ ...b, content: b.translations[language] ?? '' })).join('\n') });
  }
}

const gem = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY! });
async function call(model: string, text: string) {
  const t0 = Date.now();
  if (model.startsWith('gpt-')) {
    const r = await fetch('https://api.openai.com/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: text }], response_format: { type: 'json_schema', json_schema: { name: 'segments', strict: true, schema: jsonSchema } } }) });
    const j: any = await r.json(); if (!r.ok) throw new Error(JSON.stringify(j).slice(0, 300));
    return { text: j.choices[0].message.content, ms: Date.now() - t0, inTok: j.usage.prompt_tokens, outTok: j.usage.completion_tokens, thinkTok: j.usage.completion_tokens_details?.reasoning_tokens ?? 0 };
  }
  const [name, thinking] = model.split('@');
  const config: any = { responseMimeType: 'application/json', responseSchema: notesTranslationSchema };
  if (thinking) config.thinkingConfig = /^\d+$/.test(thinking) ? { thinkingBudget: +thinking } : { thinkingLevel: thinking };
  const r = await gem.models.generateContent({ model: name, config, contents: [{ role: 'user', parts: [{ text }] }] });
  const u: any = r.usageMetadata ?? {};
  return { text: r.text ?? '', ms: Date.now() - t0, inTok: u.promptTokenCount ?? 0, outTok: u.candidatesTokenCount ?? 0, thinkTok: u.thoughtsTokenCount ?? 0 };
}

mkdirSync('.model-eval/out', { recursive: true });
for (const model of process.argv.slice(2)) {
  const results: any[] = [];
  let i = 0;
  const worker = async () => { while (i < tasks.length) { const t = tasks[i++];
    const todo: TranslationTodo = { chunks: t.chunks, offset: 0, isTranslationNeeded: t.need, translatedContext: t.ctx };
    for (let attempt = 0; attempt < 3; attempt++) try {
      const r = await call(model, buildNotesTranslationPrompt(todo, t.language));
      let segs: any[] = []; let err = null;
      try { segs = JSON.parse(r.text).segments; } catch (e) { err = 'bad json'; }
      const want = t.need.map((n, k) => n ? k : -1).filter((k) => k >= 0);
      const got = segs.map((s) => s.segmentId);
      if (!err && (want.length !== got.length || want.some((k) => !got.includes(k)))) err = `ids want ${want} got ${got}`;
      results.push({ ...t, ...r, segs, err }); break;
    } catch (e) { if (attempt === 2) results.push({ ...t, err: String(e).slice(0, 200) }); else await new Promise((s) => setTimeout(s, 3000)); }
  } };
  await Promise.all(Array.from({ length: 6 }, worker));
  writeFileSync(`.model-eval/out/${model}.json`, JSON.stringify(results));
  const ok = results.filter((r) => r.ms != null), ms = ok.map((r) => r.ms).sort((a, b) => a - b);
  const sum = (k: string) => ok.reduce((a, r) => a + (r[k] ?? 0), 0);
  console.log(model, { calls: results.length, errors: results.filter((r) => r.err).map((r) => r.err).slice(0, 3), nErr: results.filter((r) => r.err).length,
    p50ms: ms[ms.length >> 1], p90ms: ms[Math.floor(ms.length * 0.9)], inTok: sum('inTok'), outTok: sum('outTok'), thinkTok: sum('thinkTok') });
}
