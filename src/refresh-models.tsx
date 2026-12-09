import {
  Action,
  ActionPanel,
  AI,
  closeMainWindow,
  Detail,
  Form,
  Icon,
  List,
  showToast,
  Toast,
  useNavigation,
} from "@raycast/api";
import { useEffect, useRef, useState } from "react";
import {
  GrokError,
  isAuthError,
  loadApiKey,
  loadSession,
  pollDeviceAuthorization,
  resolveCredentials,
  saveApiKey,
  startDeviceAuthorization,
  type DeviceAuthorization,
} from "./xai";

type RefreshState =
  | { status: "refreshing" }
  | { status: "ready"; email?: string; source: "subscription" | "apiKey" }
  | { status: "error"; message: string; needsAuth?: boolean };

type SignInState =
  | { status: "starting" }
  | { status: "waiting"; authorization: DeviceAuthorization }
  | { status: "done"; email?: string }
  | { status: "error"; message: string };

// Both flows live outside the components so a React remount neither restarts nor
// abandons them: the views only subscribe to whatever the flow is doing.
let refreshState: RefreshState = { status: "refreshing" };
let refreshFlow: Promise<void> | undefined;
const refreshListeners = new Set<(state: RefreshState) => void>();

let signInState: SignInState = { status: "starting" };
let signInFlow: Promise<void> | undefined;
const signInListeners = new Set<(state: SignInState) => void>();

function publishRefresh(next: RefreshState) {
  refreshState = next;
  for (const listener of refreshListeners) listener(next);
}

function publishSignIn(next: SignInState) {
  signInState = next;
  for (const listener of signInListeners) listener(next);
}

function ensureRefresh() {
  refreshFlow ??= runRefresh().finally(() => {
    refreshFlow = undefined;
  });
  return refreshFlow;
}

function ensureSignIn() {
  signInFlow ??= runSignIn().finally(() => {
    signInFlow = undefined;
  });
  return signInFlow;
}

export default function Command() {
  const { push } = useNavigation();
  const [current, setCurrent] = useState<RefreshState>(refreshState);
  const openedPicker = useRef(false);

  useEffect(() => {
    refreshListeners.add(setCurrent);
    setCurrent(refreshState);
    // A finished run starts over when the command is opened again.
    if (!refreshFlow && refreshState.status !== "refreshing") publishRefresh({ status: "refreshing" });
    void ensureRefresh();
    return () => {
      refreshListeners.delete(setCurrent);
    };
  }, []);

  // A rejected credential is the one case where the user has to choose a method.
  useEffect(() => {
    if (current.status === "error" && current.needsAuth && !openedPicker.current) {
      openedPicker.current = true;
      push(<MethodPicker />);
    }
  }, [current, push]);

  return (
    <Detail
      isLoading={current.status === "refreshing"}
      markdown={refreshMarkdown(current)}
      actions={
        <ActionPanel>
          {current.status === "error" && (
            <ActionPanel.Section>
              <Action title="Choose Sign-In Method" icon={Icon.Globe} onAction={() => push(<MethodPicker />)} />
              <Action
                title="Try Again"
                icon={Icon.ArrowClockwise}
                onAction={() => {
                  publishRefresh({ status: "refreshing" });
                  void ensureRefresh();
                }}
              />
            </ActionPanel.Section>
          )}
          {current.status === "ready" && (
            <ActionPanel.Section>
              <Action title="Close" icon={Icon.Check} onAction={() => closeMainWindow()} />
              <Action title="Use Another Method" icon={Icon.Switch} onAction={() => push(<MethodPicker />)} />
            </ActionPanel.Section>
          )}
        </ActionPanel>
      }
    />
  );
}

function MethodPicker() {
  const { push } = useNavigation();
  const [connected, setConnected] = useState<{ email?: string; apiKey: boolean }>();

  useEffect(() => {
    void Promise.all([loadSession(), loadApiKey()]).then(([session, apiKey]) =>
      setConnected({ email: session?.email, apiKey: Boolean(apiKey) }),
    );
  }, []);

  return (
    <List
      isLoading={!connected}
      searchBarPlaceholder="Choose how to connect Grok"
      actions={
        <ActionPanel>
          <Action title="Sign in with Subscription" icon={Icon.Globe} onAction={() => push(<Subscription />)} />
          <Action title="Use an API Key" icon={Icon.Key} onAction={() => push(<ApiKey />)} />
        </ActionPanel>
      }
    >
      <List.Section title="Subscription">
        <List.Item
          icon={Icon.Globe}
          title="Sign in with Subscription"
          subtitle={connected?.email ?? "SuperGrok or X Premium+, approved in the browser"}
          accessories={connected?.email ? [{ tag: "Connected" }] : []}
          actions={
            <ActionPanel>
              <Action title="Sign in with Subscription" icon={Icon.Globe} onAction={() => push(<Subscription />)} />
              <Action title="Use an API Key" icon={Icon.Key} onAction={() => push(<ApiKey />)} />
            </ActionPanel>
          }
        />
      </List.Section>
      <List.Section title="API Key">
        <List.Item
          icon={Icon.Key}
          title="Use an API Key"
          subtitle="A key from console.x.ai"
          accessories={connected?.apiKey ? [{ tag: "Set" }] : []}
          actions={
            <ActionPanel>
              <Action title="Use an API Key" icon={Icon.Key} onAction={() => push(<ApiKey />)} />
              <Action title="Sign in with Subscription" icon={Icon.Globe} onAction={() => push(<Subscription />)} />
            </ActionPanel>
          }
        />
      </List.Section>
    </List>
  );
}

function Subscription() {
  const [current, setCurrent] = useState<SignInState>(signInState);

  useEffect(() => {
    signInListeners.add(setCurrent);
    setCurrent(signInState);
    // Reopening after a finished attempt starts a fresh code.
    if (!signInFlow && (signInState.status === "done" || signInState.status === "error"))
      publishSignIn({ status: "starting" });
    void ensureSignIn();
    return () => {
      signInListeners.delete(setCurrent);
    };
  }, []);

  const url =
    current.status === "waiting"
      ? (current.authorization.verification_uri_complete ?? current.authorization.verification_uri)
      : undefined;

  return (
    <Detail
      isLoading={current.status === "starting" || current.status === "waiting"}
      markdown={signInMarkdown(current)}
      actions={
        <ActionPanel>
          {url && <Action.OpenInBrowser title="Open Sign-In Page" url={url} />}
          {url && <Action.CopyToClipboard title="Copy Sign-In Link" content={url} />}
          {current.status === "waiting" && (
            <Action.CopyToClipboard title="Copy Sign-In Code" content={current.authorization.user_code} />
          )}
          {current.status === "error" && (
            <Action
              title="Try Again"
              icon={Icon.ArrowClockwise}
              onAction={() => {
                publishSignIn({ status: "starting" });
                void ensureSignIn();
              }}
            />
          )}
          {current.status === "done" && <Action title="Close" icon={Icon.Check} onAction={() => closeMainWindow()} />}
        </ActionPanel>
      }
    />
  );
}

function ApiKey() {
  const { pop } = useNavigation();
  const [error, setError] = useState<string>();

  return (
    <Form
      navigationTitle="Use an API Key"
      actions={
        <ActionPanel>
          <Action.SubmitForm
            title="Save and Refresh"
            icon={Icon.Check}
            onSubmit={async (values: { apiKey: string }) => {
              const apiKey = values.apiKey?.trim();
              if (!apiKey) {
                setError("Paste an API key from console.x.ai.");
                return;
              }
              await saveApiKey(apiKey);
              try {
                await AI.refreshModels();
                await showToast({ style: Toast.Style.Success, title: "Refreshed Grok models" });
                pop();
                await closeMainWindow();
              } catch (submitError) {
                const message =
                  submitError instanceof GrokError ? submitError.message : "Could not refresh Grok models.";
                setError(message);
                await showToast({ style: Toast.Style.Failure, title: "Could not refresh Grok models", message });
              }
            }}
          />
          <Action.OpenInBrowser title="Create an API Key" url="https://console.x.ai" />
        </ActionPanel>
      }
    >
      <Form.PasswordField
        id="apiKey"
        title="API Key"
        placeholder="xai-..."
        error={error}
        info="Stored locally in Raycast. Create one at console.x.ai."
      />
    </Form>
  );
}

async function runRefresh() {
  const toast = await showToast({ style: Toast.Style.Animated, title: "Refreshing Grok models" });
  try {
    const credentials = await resolveCredentials();
    // Nothing stored yet: the picker decides the method, not this command.
    if (!credentials) {
      toast.hide();
      publishRefresh({
        status: "error",
        message: "No Grok account is connected yet. Choose how to connect.",
        needsAuth: true,
      });
      return;
    }
    await AI.refreshModels();
    const session = await loadSession();
    toast.style = Toast.Style.Success;
    toast.title = "Refreshed Grok models";
    publishRefresh({ status: "ready", email: session?.email, source: credentials.source });
  } catch (error) {
    if (!isAuthError(error)) {
      const message = error instanceof GrokError ? error.message : "Could not refresh Grok models.";
      toast.style = Toast.Style.Failure;
      toast.title = "Could not refresh Grok models";
      toast.message = message;
      publishRefresh({ status: "error", message });
      return;
    }
    toast.hide();
    publishRefresh({
      status: "error",
      message: "xAI rejected the stored credentials. Choose how to connect again.",
      needsAuth: true,
    });
  }
}

async function runSignIn() {
  const toast = await showToast({ style: Toast.Style.Animated, title: "Requesting a sign-in code" });
  try {
    const authorization = await startDeviceAuthorization();
    publishSignIn({ status: "waiting", authorization });
    toast.style = Toast.Style.Success;
    toast.title = "Sign-in link ready";
    toast.message = "Open the link and approve access";
    const session = await pollDeviceAuthorization(authorization);
    await AI.refreshModels();
    toast.style = Toast.Style.Success;
    toast.title = "Signed in to Grok";
    toast.message = session?.email;
    publishSignIn({ status: "done", email: session?.email });
    publishRefresh({ status: "ready", email: session?.email, source: "subscription" });
  } catch (error) {
    const message = error instanceof GrokError ? error.message : "Could not sign in to xAI.";
    toast.style = Toast.Style.Failure;
    toast.title = "Could not sign in";
    toast.message = message;
    publishSignIn({ status: "error", message });
  }
}

function refreshMarkdown(current: RefreshState) {
  if (current.status === "refreshing") return "# Grok\n\nRefreshing models…";
  if (current.status === "ready") {
    const account = current.email ? `${current.email} is connected. ` : "";
    const method = current.source === "apiKey" ? "Using an xAI API key. " : "";
    return `# Grok is ready\n\n${account}${method}Grok models are available in AI Chat, Quick AI, and AI Commands.`;
  }
  return `# Grok\n\n${current.message}`;
}

function signInMarkdown(current: SignInState) {
  if (current.status === "starting") return "# Sign in to Grok\n\nRequesting a sign-in code from xAI…";
  if (current.status === "waiting") {
    const url = current.authorization.verification_uri_complete ?? current.authorization.verification_uri;
    return [
      "# Sign in to Grok",
      "",
      "Open this link and approve access with the SuperGrok or X Premium+ account you want to use:",
      "",
      `[${url}](${url})`,
      "",
      `If the page asks for a code, enter **${current.authorization.user_code}**.`,
      "",
      "This screen updates on its own once you approve. xAI labels the consent screen Grok Build because that is the shared sign-in client, not a separate product.",
    ].join("\n");
  }
  if (current.status === "done") {
    return `# Signed in\n\n${current.email ? `${current.email} is connected. ` : ""}Grok models are available in AI Chat, Quick AI, and AI Commands.`;
  }
  return `# Could not sign in\n\n${current.message}`;
}
