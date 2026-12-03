// Blind 1-10 scoring of several run.ts outputs per passage by a judge model (JUDGE env var).
// Usage: npx tsx scripts/model-eval/judge.ts <model> <model> ...
import { GoogleGenAI, Type } from '@google/genai';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
const JUDGE = process.env.JUDGE || 'gemini-3.1-pro-preview';
const models = process.argv.slice(2);
const runs = Object.fromEntries(models.map((m) => [m, JSON.parse(readFileSync(`.model-eval/out/${m}.json`, 'utf8'))]));
const key = (r: any) => `${r.session}|${r.language}|${r.start}`;
const byKey: Record<string, Record<string, any>> = {};
for (const m of models) for (const r of runs[m]) (byKey[key(r)] ??= {})[m] = r;
const gem = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY! });
const schema = { type: Type.OBJECT, required: ['scores'], properties: { scores: { type: Type.ARRAY, items: { type: Type.OBJECT, required: ['candidate', 'score', 'worst_issue'], properties: { candidate: { type: Type.STRING }, score: { type: Type.INTEGER }, worst_issue: { type: Type.STRING } } } } } };
const scores: Record<string, number[]> = Object.fromEntries(models.map((m) => [m, []]));
const issues: any[] = []; let inTok = 0, outTok = 0;
const keys = Object.keys(byKey); let i = 0;
const worker = async () => { while (i < keys.length) { const k = keys[i++]; const entry = byKey[k]; const any = Object.values(entry)[0];
  const src = any.chunks.map((c: string, j: number) => any.need[j] ? `[${j}] ${c}` : null).filter(Boolean).join('\n');
  const order = [...models].sort(() => Math.random() - 0.5); const label = (n: number) => String.fromCharCode(65 + n);
  const cands = order.map((m, n) => { const r = entry[m]; const segs = new Map((r?.segs ?? []).map((s: any) => [s.segmentId, s.translation]));
    return `<candidate id="${label(n)}">\n${any.need.map((nd: boolean, j: number) => nd ? `[${j}] ${segs.get(j) ?? '(MISSING)'}` : null).filter(Boolean).join('\n')}\n</candidate>`; }).join('\n');
  const text = `You are an expert ${any.language} translator reviewing live translations of a pastor's sermon notes and liturgy (spoken aloud in a church service) for a congregation of ${any.language} speakers. Score each candidate translation of the whole passage 1-10 for accuracy of meaning, natural fluent ${any.language}, and appropriate church register (10 = what a skilled human translator would produce; deduct heavily for meaning errors, untranslated text, missing segments, or wrong language). Candidates are anonymous and in random order. Name each candidate's single worst issue briefly (or "none").\n\n<source lang="English">\n${src}\n</source>\n\n${cands}`;
  for (let a = 0; a < 3; a++) try {
    const r = await gem.models.generateContent({ model: JUDGE, config: { responseMimeType: 'application/json', responseSchema: schema }, contents: [{ role: 'user', parts: [{ text }] }] });
    inTok += r.usageMetadata?.promptTokenCount ?? 0; outTok += (r.usageMetadata?.candidatesTokenCount ?? 0) + (r.usageMetadata?.thoughtsTokenCount ?? 0);
    for (const s of JSON.parse(r.text!).scores) { const m = order[s.candidate.charCodeAt(0) - 65]; if (m) { scores[m].push(s.score); issues.push({ k, m, score: s.score, issue: s.worst_issue }); } }
    break;
  } catch (e) { if (a === 2) console.error(k, String(e).slice(0, 150)); }
} };
await Promise.all(Array.from({ length: 6 }, worker));
writeFileSync('.model-eval/judge-out.json', JSON.stringify({ issues, inTok, outTok }));
const langs = ['French', 'Haitian Creole', 'Spanish'];
for (const m of models) { const row = issues.filter((x) => x.m === m); const mean = (a: number[]) => (a.reduce((x, y) => x + y, 0) / a.length).toFixed(2);
  console.log(m.padEnd(30), 'all', mean(row.map((x) => x.score)), ...langs.map((l) => `${l.slice(0, 2)} ${mean(row.filter((x) => x.k.includes(l)).map((x) => x.score))}`), '≤6:', row.filter((x) => x.score <= 6).length); }
console.log('judge tokens', { inTok, outTok });
