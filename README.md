# szczja

One agent, one tool, and nothing else. It is a web page that you can ask to become something different.

**[Open it](https://szczja.mogy.la)**, sign in with OpenRouter and talk to free models. Or run it on your computer, where it can use your ChatGPT plan:

```sh
npx github:gold-silver-copper/szczja
```

- **Sessions** are pages: each has its own address, and the start page lists them.
- **Models** are those of the account you connect: OpenRouter, a key of OpenAI, Claude, Gemini and others, Ollama, or, on your computer, a ChatGPT plan. What costs money at OpenRouter is marked.
- **Effort** is offered as far as the model has it.
- **The tool** runs JavaScript in the page, with all that a page can do. With it the agent changes its own page too.

There is no build, no framework and no dependency. A chat that grows too long is summarised. Every change the agent makes to itself is tested out of sight first and is a version you can go back from. If one freezes the page, add `?safe` to the address.

## There is no protection

The agent can read your keys and chats, and it asks nobody before it does something. So can a text from the web that talks it into something. Use keys with a spending limit.

## Tests

```sh
node --test test/unit.test.mjs test/local.test.mjs
BROWSER=chromium node --test test/browser.test.mjs   # needs Playwright
BROWSER=chromium node --test test/landing.test.mjs test/wishes.test.mjs test/race.test.mjs   # changes that must land, or must not
```

It is [szcz](https://github.com/gold-silver-copper/szcz) under a new name. The earlier szczja, with voice, several agents and a sandbox, is in the history up to `92bc9d1`.

MIT licensed.
