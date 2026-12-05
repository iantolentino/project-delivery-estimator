# Project Delivery Estimator

AI-assisted delivery-level recommendation and Gantt chart generator for software projects.

## Required Vercel environment variables

- `GEMINI_API_KEY` — private Google Gemini API key
- `GEMINI_MODEL` — optional; defaults to `gemini-3.6-flash`

The API key is used only by the serverless function and is never included in browser code.

## Local demo mode

"Try demo analysis" runs a built-in heuristic analyzer entirely in the browser, so the estimator works without `GEMINI_API_KEY` — useful for local testing and previews. Demo results are labeled **Demo** in the UI; the serverless function is still required for real Gemini analyses. 

## Shareable links and export
 
The URL always reflects the current estimate (project, dates, delivery level, brief, and the full AI analysis), so copying the address bar link shares the complete context. **Export PNG** downloads a summary card with the Gantt chart for proposals or status updates.

## Layout

| File | Role |
| --- | --- |
| `index.html` | Page shell: markup only. No inline script and no inline styles, so the CSP keeps `script-src 'self'` and `style-src 'self'`. |
| `styles.css` | All styling. |
| `app.js` | Page behaviour: rendering, controls, the Gantt chart, PNG export. |
| `lib/estimate.js` | Pure, shared logic: date math, formatting, tier scaling, the demo analyzer, and the URL codec. |
| `api/analyze.js` | Vercel serverless function that calls the Gemini Interactions API. |
| `scripts/browser-check.js` | Loads the built page in headless Chrome/Edge and asserts the markup, the CSP, and the stylesheet. |
| `tests/` | Unit and static checks (`node --test`). |

`lib/estimate.js` is the single source of truth for tier ranges, complexity and team factors, the allowed contingency percentages, and the duration guardrails. The page, the serverless function, and the tests all read those values from it, so they cannot drift apart.

### Styling under `style-src 'self'`

The Content-Security-Policy has no `unsafe-inline`, so the browser ignores any `style="…"` attribute. The Gantt chart therefore writes its per-row custom properties through the CSSOM:

```js
bar.style.setProperty("--start", `${startPercent}%`);   // allowed
bar.setAttribute("style", `--start: ${startPercent}%`); // blocked
```

The two are easy to confuse because both end up in the serialised DOM. `tests/page.test.js` fails if a `style` attribute appears in `index.html` or `app.js`, and `tests/smoke.test.js` renders the chart against a DOM stub and asserts that no element ever received one.

## Tests

```
npm test
```

Runs on Node 20, 22, and 24 (`node --test` auto-discovers `**/*.test.js`). GitHub Actions runs the same suite plus a `node --check` pass over every tracked JavaScript file — see `.github/workflows/ci.yml`.

```
npm run test:browser
```

Serves the project with the headers from `vercel.json`, then loads it in headless Chrome/Edge and checks that the page boots, renders the expected Gantt rows, reports no `securitypolicyviolation`, and really applied `styles.css`. It skips with a clear message when no browser is available, and `npm run test:browser:strict` (what CI runs) turns that skip into a failure.

The stylesheet assertion matters because a blocked stylesheet is invisible to a DOM check: the markup would still be correct while the page rendered unstyled.


## Local development

`file://` previews work: the page falls back to the local demo analyzer when it detects a `file:` protocol, and "Edit project" / shareable links still function. To exercise the real `/api/analyze` endpoint and the deployed headers, run the project through the Vercel CLI instead:

```
npx vercel dev
```

## Notes for operators

- **Privacy.** The serverless function sends `store: false`, so project briefs are not kept in the Gemini interaction history.
- **Transport security.** `vercel.json` sets `Strict-Transport-Security: max-age=31536000`, which Vercel serves over HTTPS in production. Browsers only honour that header over HTTPS, so plain-HTTP local previews are unaffected.
- **Rate limiting.** `api/analyze.js` allows 10 analyses per hour per client IP. The window lives in one serverless instance's memory, so it is a courtesy throttle, not a hard quota: instances do not share it and a cold start clears it. Only requests that are well formed and non-cross-site are charged. A durable limit needs a shared store such as Vercel KV or Upstash Redis.
- **Cost.** `gemini-3.6-flash` is the default because it is the strongest option; `gemini-3.1-flash-lite` is materially cheaper and is usually sufficient for this short structured-extraction task. Set `GEMINI_MODEL` to switch.
