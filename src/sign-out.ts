import { AI, Alert, confirmAlert, showHUD, showToast, Toast } from "@raycast/api";
import { clearCredentials, loadApiKey, loadSession } from "./xai";

export default async function Command() {
  const [session, apiKey] = await Promise.all([loadSession(), loadApiKey()]);
  if (!session && !apiKey) {
    await showHUD("No Grok account is connected");
    return;
  }
  const account = session?.email ?? (apiKey ? "the stored API key" : undefined);
  const confirmed = await confirmAlert({
    title: "Disconnect Grok?",
    message: account
      ? `${account} will be removed. Connect again to use another subscription or key.`
      : "The stored credentials will be removed.",
    primaryAction: { title: "Disconnect", style: Alert.ActionStyle.Destructive },
  });
  if (!confirmed) return;
  await clearCredentials();
  await AI.refreshModels().catch(() => undefined);
  await showToast({ style: Toast.Style.Success, title: "Disconnected Grok" });
}
