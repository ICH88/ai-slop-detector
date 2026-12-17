# AI Slop Detector — Chrome Extension

A privacy-first Chrome extension that detects AI-generated text on any website,
using **your own LLM server**. Nothing you read ever leaves your machine —
text is checked by a model you run yourself.

It works with the purpose-trained
[`distil-labs/ai-slop-detector-gguf`](https://huggingface.co/distil-labs/ai-slop-detector-gguf)
fine-tune (Gemma 3 270M) out of the box, but it is **not limited to it** —
any OpenAI-compatible model works. I have tested it with **Qwen** as well,
and it classifies correctly there too. Just set your server URL, API key,
and model name in the Options page.

![Page scan in action](docs/screenshot-page-scan.png)

## Features

- **Automatic page scanning** — every website you visit is scanned; passages
  likely written by AI are marked, human-written ones get a subtle green
  marker. Hover any block for the verdict tooltip.
- **Right-click check** — select any text on any page, right-click →
  "Detect if AI-generated", get an instant verdict.
- **Toolbar toggle** — click the extension icon to turn automatic scanning
  on (green) or off (red) with one tap.
- **Dynamic content support** — a `MutationObserver` picks up lazy-loaded
  articles, infinite feeds, and SPA content; long pages are checked in
  successive passes until complete.
- **Bring your own server** — works with any OpenAI-compatible API
  (Open WebUI, Ollama, vLLM, llama.cpp). No accounts, no telemetry, no API
  costs.

## Screenshots

| Page scan | Toolbar popup |
|---|---|
| ![Page scan](docs/screenshot-page-scan.png) | ![Popup toggle](docs/screenshot-popup.png) |

| Settings |
|---|
| ![Options](docs/screenshot-options.png) |

## Highlight styles

The extension offers five highlight styles, selectable in the Options page.
In every style the color coding is the same:

- **Red** — likely AI-generated
- **Green** — likely human-written
- **Grey** — the model could not determine (shown subtly so it doesn't
  compete with real flags)

### Line (default)

A thin colored border on the left edge of each block — the least intrusive
option, great for long articles.

![Line style](docs/style-line.png)

### Underline

A thin (1px) colored underline beneath the text. Easy to spot without
changing the page layout.

![Underline style](docs/style-underline.png)

### Background

A light colored tint behind the text (15% opacity). Good for quickly
scanning a whole page for flagged passages.

![Background style](docs/style-background.png)

### Outline

A colored outline around each block. Clear separation without touching
the text itself.

![Outline style](docs/style-outline.png)

### Icon

A marker icon in the margin beside each block:

- ❗ **bold red exclamation** for AI-flagged text — prominent on purpose
- ✓ **green check** for human-written text
- ● **small grey dot** for undetermined text — deliberately subtle

The icons never overlap list bullets or move any text — they sit outside
the content, aligned with the first line.

![Icon style](docs/style-icon.png)

## Install

### Easiest: download the release zip

1. Go to the [releases page](https://github.com/ICH88/ai-slop-detector/releases)
   and download `ai-slop-detector-vX.Y.Z.zip` from the latest release.
2. Unzip it — you get an `ai-slop-detector` folder.
3. Open `chrome://extensions` in Chrome and enable **Developer mode**
   (toggle in the top-right corner).
4. Click **Load unpacked** and select the unzipped `ai-slop-detector` folder.

> Chrome can only install extensions from the Web Store or via
> "Load unpacked" — there is no one-click URL install for extensions
> outside the Store, so the zip + Load unpacked is the standard method.

### Or: clone the repository

1. Clone or download this repository.
2. Open `chrome://extensions` in Chrome and enable **Developer mode**.
3. Click **Load unpacked** and select this folder.

### Then: configure your server

4. Open the extension's **Options** page (right-click the icon →
   Options, or click the wrench/settings icon on the extensions page)
   and set:

   | Field | Example |
   |---|---|
   | Server base URL | `http://localhost:11434` (Ollama) or `http://localhost:3001/api` (Open WebUI) |
   | API key | Leave empty if your server has no auth |
   | Model name | `hf.co/distil-labs/ai-slop-detector_gguf:latest` |

5. Click **Test connection** — it verifies your server and lists the models
   it exposes, so you can copy the exact model name.

## What to enter in "Server base URL"

The field takes the **address of your OpenAI-compatible server, including
the port** — but *not* the full API path. The extension appends the right
endpoint automatically (`/v1/chat/completions`, or `/chat/completions` if
your URL ends in `/api` for Open WebUI).

Copy-paste values for the common setups:

| Server | Enter this | What the extension calls |
|---|---|---|
| **Ollama** | `http://localhost:11434` | `http://localhost:11434/v1/chat/completions` |
| **Open WebUI** | `http://localhost:3001/api` | `http://localhost:3001/api/chat/completions` |
| **vLLM** | `http://localhost:8000` | `http://localhost:8000/v1/chat/completions` |
| **llama.cpp server** | `http://localhost:8080` | `http://localhost:8080/v1/chat/completions` |
| **LM Studio** | `http://localhost:1234/v1` | `http://localhost:1234/v1/chat/completions` |
| **Remote server** | `http://your-server:PORT` (or `https://…`) | same pattern with your host/port |

Rules of thumb:

- **Include the port.** `http://localhost` alone will fail; Ollama listens
  on 11434, vLLM/llama.cpp typically on 8000/8080, LM Studio on 1234.
- **Don't paste the full endpoint.** `http://localhost:8000/v1/chat/completions`
  also works (the extension strips a trailing `/v1` or `/chat/completions`),
  but the bare base is cleaner.
- **Open WebUI is the exception:** its API lives under `/api`, so the base
  URL must end with `/api` — that's what tells the extension to use the
  Open WebUI endpoint style instead of the standard `/v1` one.
- **Trailing slashes don't matter** — they're removed automatically.
- Not sure? Enter your best guess and click **Test connection**. If it
  fails, the error message shows the exact URL that was tried, so you can
  adjust the port or path.

## Model compatibility

The extension is tuned for the [`distil-labs/ai-slop-detector`](https://huggingface.co/distil-labs/distil-ai-slop-detector-gemma)
fine-tune, which answers with exactly `ai_generated` or `human_written`.
It also works with **any other model** you point it at (GPT, Claude,
Gemini, Llama, Mistral, …): the verdict parser understands both the
fine-tune's labels and natural-language answers from general-purpose
models, including negations ("no signs of AI", "not AI", "written by
a human" → human) and uncertainty ("I can't tell" → undetermined).

## Running the model

### Ollama

```bash
ollama run hf.co/distil-labs/ai-slop-detector_gguf
```

Then point the extension at `http://localhost:11434` with model name
`hf.co/distil-labs/ai-slop-detector_gguf`.

### Open WebUI

Add the model as an OpenAI-compatible connection, then use
`http://<host>:3001/api` as the base URL (the `/api` suffix tells the
extension to use Open WebUI's endpoint style).

### vLLM / llama.cpp

```bash
# vLLM
vllm serve "distil-labs/distil-ai-slop-detector-gemma" --port 8000

# llama.cpp (GGUF)
./llama-server --hf-repo smcleod/distil-ai-slop-detector-gemma-Q8_0-GGUF \
  --hf-file distil-ai-slop-detector-gemma-q8_0.gguf --port 8000
```

Use `http://localhost:8000` as the base URL.

## How it works

- A **content script** collects text blocks (paragraphs, list items,
  headings, quotes) from every page and sends them to your server one at
  a time, via the background worker.
- The **background worker** builds a classification prompt matching the
  model's fine-tuning format and calls your server's
  `/v1/chat/completions` (or `/api/chat/completions` for Open WebUI).
- Verdicts are shown in your chosen highlight style: **red = likely AI**,
  **green = likely human**, **grey = undetermined**. The badge shows the
  number of AI-flagged blocks; click it to clear all highlights.
- The toolbar popup toggles automatic scanning; the icon badge shows
  ON/OFF at a glance.

## Settings

| Setting | Default | Notes |
|---|---|---|
| Auto-scan pages | on | Toggle via popup or Options |
| Max passages per pass | 25 | A grouped passage (several blocks sent as one request) counts as one; long pages continue automatically in follow-up passes |
| Minimum passage length | 200 chars | Adjustable from 10–1000; applies to the whole grouped passage (short list items group into a scannable passage) |
| Highlight style | line (colored left border) | Options: line, underline (thin 1px), background tint, outline, margin icon — red = AI, green = human, grey = undetermined in all |
| AI only | off | When on, only AI-flagged paragraphs get highlighted; human ones stay untouched |

## AI usage disclosure

This project and its documentation were developed with the assistance of
AI (a large language model). The detection model itself —
[`distil-labs/ai-slop-detector-gguf`](https://huggingface.co/distil-labs/ai-slop-detector-gguf)
— is also a machine-learning model, fine-tuned by Distil Labs from
Gemma 3. In other words: an AI is being used to detect text that AI may
have written. This is disclosed transparently so users understand exactly
what they are running.

## Honesty notes

- No detector can *prove* authorship. Treat results as "worth a closer
  look", not verdicts. Short or heavily humanized text is hard for any
  tool, including this one.
- The fine-tune is small (270M params) by design — fast and private, but
  less accurate than large commercial detectors.

## License

MIT
