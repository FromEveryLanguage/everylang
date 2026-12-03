# Model choices

The dated record of how we picked the LLMs the server calls, and the evidence. The code says
which model is configured (`defaultModel` in [server.ts](../server.ts) for notes, `STRONG_MODEL`
next to it for slide drafting). This file says why, so the next swap starts from data instead
of from scratch. **Add an entry when you re-evaluate**; don't edit old ones.

The harness is [scripts/model-eval/](../scripts/model-eval/): `extract.ts` pulls a test set
from past session docs (prod host only), `run.ts` sends it through the production prompt
(`buildNotesTranslationPrompt` in [nlp.ts](../nlp.ts)) for each model, and `judge.ts` has
a judge model score the outputs blind. The data and outputs are sermon content, so they
land in the gitignored `.model-eval/`.

## 2026-12-03 — notes translation: gemini-2.5-flash-lite → gemini-3.1-flash-lite

**Why now:** `gemini-2.5-flash-lite` was deprecated. It still answered when we tested.

**Test set:** the notes from three spring services (2026-03-08, 04-26, 05-10; we haven't used
notes since spring), 204 blocks, into French, Haitian Creole and Spanish. That's 123 requests
per model, shaped like live typing: runs of 5 new blocks, with 3 earlier blocks as context.
Notes is the as-you-type path, so we care about latency as well as quality.

**Judging:** `gemini-3.1-pro-preview` scored every model's version of each passage 1–10,
anonymized and shuffled, and named each one's worst issue.

| Model | Avg | French | Haitian Creole | Spanish | Passages ≤6 | Latency p50 / p90 | Cost vs 2.5 |
|---|---|---|---|---|---|---|---|
| gemini-2.5-flash-lite (old) | 7.03 | 7.12 | 6.10 | 7.88 | 34 | 1.0s / 1.7s | 1× |
| **gemini-3.1-flash-lite** | **8.26** | 8.15 | 8.27 | 8.37 | 8 | 2.3s / 2.9s | ~3.4× |
| gemini-3.5-flash-lite | 7.41 | 7.46 | 6.49 | 8.27 | 32 | 1.1s / 1.4s | (unknown price) |
| gemini-4-hydrogen, thinking low | 8.76 | 8.63 | 8.59 | 9.07 | 2 | 4.0s / 5.2s | ~25× |
| gemini-4-hydrogen (default) | 9.08 | 9.12 | 9.12 | 9.00 | 1 | 7.9s / 11.1s | ~50× |

What it showed:

- **Haitian Creole is where models differ.** The old model's low scores were mostly Haitian
  Creole: "Offerings" rendered as "Ofisye" (officers), a stray Cyrillic letter inside a word,
  "clairvoyance" for "clarity". `3.5-flash-lite` made the same class of errors; despite the
  version number it is not an upgrade on `3.1-flash-lite` for this.
- **Hydrogen's cost is thinking.** At its default thinking level it spent ~7× more tokens
  thinking than translating. It refuses `minimal`; `low` halves cost and latency for a small
  loss in score.
- **Every model returned well-formed JSON with the right segment ids** on all 123 requests.

**Decision:** `gemini-3.1-flash-lite`. It's a clear step up from what we had, especially for
Haitian Creole. A service's notes come to about 2¢ to translate (under 1¢ before); real typing re-sends more
context, but it stays at that order. Latency
stays around 2s. Hydrogen at low thinking scores higher but takes ~4s per update while someone
is typing, at ~15¢ a service. It's the next step if quality ever matters more than speed.
Risk: 3.1 is an older generation, so it may be retired before Hydrogen is.

**Caveats:**

- One Gemini model judged only Gemini models, each passage once. Read the scores as a
  ranking, not as precise numbers. The big gap (2.5 → 3.1) is robust; small gaps like
  Hydrogen low vs default are within noise.
- The judge is older than Hydrogen, and a weaker judge under-separates stronger candidates.
  `3.1-pro-preview` was a convenience pick; next time use a Gemini 4 model or a non-Google
  judge, especially once non-Gemini candidates are in the comparison.
- No human checked the Haitian Creole outputs. That would be the real test.
- Not tested: `gpt-6-luna`, priced like 2.5-flash-lite and so possibly the cheapest option.
  `run.ts` already accepts `gpt-*` model names given an `OPENAI_API_KEY`, but production
  only talks to Gemini (`GeminiProvider`), so adopting it would need a second provider.

**Cost of the evaluation:** about $5, $3 of it the judge. The prices for Hydrogen and the
judge's output were estimated, not confirmed.
