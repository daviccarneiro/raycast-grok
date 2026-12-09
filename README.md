# Grok

Use Grok models from a SuperGrok or X Premium+ subscription, or from an xAI API key, in Raycast AI Chat, Quick AI, and AI Commands.

## Authentication

- **Subscription (browser).** Run **Sign In with Subscription**. Raycast opens the xAI sign-in page and waits until the subscription is approved. The session is stored locally and refreshed automatically. xAI labels the consent screen Grok Build because that is the shared public sign-in client.
- **API Key.** In the extension preferences, set Authentication to API Key and paste a key from [console.x.ai](https://console.x.ai).

Subscription requests go to the Grok subscription proxy. API key requests go to `https://api.x.ai/v1`. In both cases the extension lists only the chat models that account can use.

## Local testing

This copy is for local testing. From this folder:

```bash
npm install
npm run dev
```

Then allow the extension to provide AI models from the Raycast model picker.
